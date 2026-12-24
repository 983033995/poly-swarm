import { z } from "zod";
import { isAbsolute } from "node:path";
import type { PolySwarmEngine } from "../core/engine.js";
import { developmentRunKey } from "../core/development_plan.js";
import {
  acknowledgeNative, isNativeHost, MAX_NATIVE_TEXT, nativeEventPage, nativeMessagePage, nativeSnapshot, reportNative, requestNativeControl, safeNativeText,
  requireNativeBinding, reserveNative,
} from "../core/native_store.js";

const id = z.string().trim().min(1).max(180).regex(/^[^\x00-\x1f\x7f]+$/).refine(safeNativeText, "Unsafe native identifier.");
const count = z.number().int().nonnegative();
const note = z.string().trim().min(1).max(4000).refine(safeNativeText, "Do not send credentials or private context.");
const event = z.strictObject({
  agent_id: id, event_id: id,
  kind: z.enum(["started", "stopped", "completed", "cancelled", "failed", "progress", "tool_started", "tool_completed",
    "model_request", "model_result", "disconnected"]),
  name: id.optional(), parent_agent_id: id.optional(), model: id.optional(), tool: id.optional(),
  turn_id: id.optional(), status: id.optional(), summary: note.optional(),
  message: z.strictObject({
    kind: z.enum(["task", "follow_up", "reply", "final"]),
    text: z.string().min(1).max(MAX_NATIVE_TEXT).refine(safeNativeText, "Only safe, user-visible text is allowed."),
    trigger_seq: z.number().int().positive().optional(),
  }).optional(),
  usage: z.strictObject({
    scope: z.enum(["request", "agent_exclusive", "agent_inclusive", "session_cumulative", "unknown"]),
    total_tokens: count.nullable(), input_tokens: count.optional(), output_tokens: count.optional(),
    cache_read_tokens: count.optional(), cache_write_tokens: count.optional(), reasoning_tokens: count.optional(),
    cost_usd: z.number().nonnegative().optional(), credits: z.number().nonnegative().optional(),
  }).optional(),
});
export const NATIVE_REQUEST = z.strictObject({
  op: z.enum(["reserve", "report", "status", "ack"]), swarm_id: id, conversation_id: id.optional(),
  repo_root: z.string().trim().max(4096).refine(isAbsolute, "Expected an absolute project directory.").optional(),
  request_id: id.optional(), name: id.optional(), staff_id: id.optional(), model: id.optional(),
  mode: z.enum(["auto", "native", "external"]).optional(), native_available: z.boolean().optional(),
  purpose: z.enum(["research", "draft", "formal"]).optional(), event: event.optional(),
  control_id: id.optional(), outcome: z.enum(["acknowledged", "rejected"]).optional(), turn_id: id.optional(),
});
export const NATIVE_ACTION = z.strictObject({
  swarm_id: id, action: z.enum(["observe", "capture_replies", "stop", "message"]), enabled: z.boolean().optional(),
  execution_id: id.optional(), message: note.optional(), request_id: id.optional(), record_in_chat: z.boolean().optional(),
}).refine((a) => a.action === "observe" || a.action === "capture_replies"
  ? typeof a.enabled === "boolean" && !a.execution_id && !a.message && !a.request_id && a.record_in_chat === undefined
  : a.enabled === undefined && !!a.execution_id && !!a.request_id && (a.action === "message" ? !!a.message : !a.message && a.record_in_chat === undefined),
"Observation settings require enabled only. Stop/message require execution_id and request_id; message also requires text.");

export const NATIVE_EVENTS_REQUEST = z.strictObject({
  swarm_id: id,
  execution_id: id,
  before: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});

type Context = { conversationId?: string; repoRoot?: string; clientName?: string };
function nativeHost(engine: PolySwarmEngine, context: Context) {
  const { host } = engine.resolveHostContext({ clientName: context.clientName, transport: "mcp" });
  if (!isNativeHost(host)) throw new Error("No supported native host is bound to this instance.");
  return host;
}

export function nativeAction(engine: PolySwarmEngine, raw: unknown, context: Context = {}) {
  const action = NATIVE_ACTION.parse(raw);
  const host = nativeHost(engine, context), db = engine.db.db;
  return engine.db.atomic(() => {
    const binding = requireNativeBinding(db, host, action.swarm_id, context.conversationId, context.repoRoot);
    requestNativeControl(db, binding, action);
    return { native: nativeSnapshot(db, host, action.swarm_id, "dashboard", binding.conversation_id) };
  });
}

/** App-only read path; history lookup is scoped to the resolved host and exact wave/execution pair. */
export function nativeEvents(engine: PolySwarmEngine, raw: unknown, context: Context = {}) {
  const request = NATIVE_EVENTS_REQUEST.parse(raw);
  const host = nativeHost(engine, context);
  return nativeEventPage(engine.db.db, host, request.swarm_id, request.execution_id, request.before);
}

export function nativeMessages(engine: PolySwarmEngine, raw: unknown, context: Context = {}) {
  const request = NATIVE_EVENTS_REQUEST.parse(raw);
  return nativeMessagePage(engine.db.db, nativeHost(engine, context), request.swarm_id, request.execution_id, request.before, context);
}

export function nativeRequest(engine: PolySwarmEngine, raw: unknown, context: Context = {}) {
  const req = NATIVE_REQUEST.parse(raw);
  if (req.turn_id && req.op !== "ack") throw new Error("Only ack accepts a top-level turn_id; report uses event.turn_id.");
  const host = nativeHost(engine, context), db = engine.db.db;
  // Gemini App's local connector can omit _meta. In that case a self-report
  // must name both the parent chat and its project, never just a wave or ID.
  if (host === "gemini-app" && !context.conversationId && (!req.conversation_id || !req.repo_root)) {
    throw new Error("Missing host conversation metadata. Pass the current Gemini App conversation_id and its absolute repo_root. No worker was launched.");
  }
  const conversation = context.conversationId ?? req.conversation_id;
  if (!conversation || (req.conversation_id && conversation !== req.conversation_id)) {
    throw new Error("Pass the current host conversation_id; never use another chat's binding.");
  }
  return engine.db.atomic(() => {
    const b = requireNativeBinding(db, host, req.swarm_id, conversation, context.repoRoot ?? req.repo_root);
    if (context.repoRoot && req.repo_root) requireNativeBinding(db, host, req.swarm_id, conversation, req.repo_root);
    switch (req.op) {
      case "status": return { native: nativeSnapshot(db, host, b.swarm_id, "status", conversation) };
      case "ack": {
        if (!req.control_id || !req.outcome) throw new Error("ack requires control_id and outcome.");
        return acknowledgeNative(db, b, req.control_id, req.outcome, req.turn_id);
      }
      case "report": {
        if (!req.request_id || !req.event) throw new Error("report requires the original request_id and a stable event.");
        if (req.event.agent_id === req.event.parent_agent_id) throw new Error("A child cannot be its own parent.");
        const msg = req.event.message;
        if (msg && (!req.event.turn_id || req.event.agent_id === conversation ||
          !(msg.kind === "task" ? req.event.kind === "started" : msg.kind === "final"
            ? ["completed", "failed", "cancelled", "stopped", "progress"].includes(req.event.kind)
            : req.event.kind === "progress"))) {
          throw new Error("Visible messages require a child turn_id: task on started, follow_up/reply on progress, final on progress or termination.");
        }
        return reportNative(db, b, req.request_id, req.event);
      }
      case "reserve": {
        if (!req.request_id || !req.name) throw new Error("reserve requires request_id and name.");
        const mode = req.mode ?? "auto", purpose = req.purpose ?? "research";
        const name = req.name.replace(/^@+/, "").trim();
        if (!name) throw new Error("A native agent name is required.");
        const staff = engine.resolveStaffForDispatch(req.staff_id, name.toLowerCase());
        if (staff && req.model && req.model !== staff.model) throw new Error("Model differs from the selected employee.");
        // Neither WorkBuddy nor Gemini App implies a CodeBuddy or Antigravity CLI identity.
        const backend = host === "antigravity" ? "agy" : host === "codex" ? "codex" : null;
        const externalReason = mode === "external" ? "external_requested"
          : purpose === "formal" || engine.db.getAppKv(developmentRunKey(b.swarm_id)) ? "formal_workflow_required"
          : staff?.company_id ? "pinned_company_requires_external"
          : staff && staff.backend !== backend ? "different_backend"
          : !req.native_available ? "native_capability_unconfirmed" : undefined;
        if (mode === "native" && externalReason) throw new Error(`Native dispatch unavailable: ${externalReason}. No worker was launched.`);
        const fingerprint = JSON.stringify([name, req.staff_id, req.model, mode, purpose, !!req.native_available]);
        return reserveNative(db, b, { request_id: req.request_id, name, model: req.model ?? staff?.model,
          staff_id: staff?.id, fingerprint, externalReason });
      }
    }
  });
}
