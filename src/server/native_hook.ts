import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { NativeHost, NativeObservation, NativeUsageInput } from "../shared/native.js";
import { ingestNativeHook, safeNativeText } from "../core/native_store.js";

type JsonObject = Record<string, unknown>;

const object = (value: unknown): JsonObject | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;

function safeId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return id.length > 0 && id.length <= 180 && !/[\x00-\x1f\x7f]/.test(id) && safeNativeText(id) ? id : null;
}

function safeLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const label = value.trim();
  return /^[\p{L}\p{N}_./:@ -]{1,80}$/u.test(label) && safeNativeText(label) ? label : undefined;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function codexUsage(value: unknown): NativeUsageInput | undefined {
  const usage = object(value);
  if (!usage) return undefined;
  const total = tokenCount(usage.total_tokens);
  if (total === undefined) return undefined;
  return {
    scope: "request",
    total_tokens: total,
    ...(tokenCount(usage.input_tokens) !== undefined ? { input_tokens: tokenCount(usage.input_tokens) } : {}),
    ...(tokenCount(usage.output_tokens) !== undefined ? { output_tokens: tokenCount(usage.output_tokens) } : {}),
    ...(tokenCount(usage.cached_input_tokens) !== undefined ? { cache_read_tokens: tokenCount(usage.cached_input_tokens) } : {}),
    ...(tokenCount(usage.reasoning_output_tokens) !== undefined ? { reasoning_tokens: tokenCount(usage.reasoning_output_tokens) } : {}),
  };
}

function eventId(parts: Array<string | null>): string | null {
  const joined = parts.filter((part): part is string => Boolean(part)).join(":");
  if (joined && joined.length <= 180) return joined;
  return null;
}

function codexObservation(payload: JsonObject): NativeObservation | null {
  const event = safeId(payload.hook_event_name);
  // session_id also identifies the parent of subagents. Missing child identity
  // does not prove that a model/tool event belongs to the main thread.
  const agent = safeId(payload.agent_id);
  if (!event || !agent || agent === "__main__") return null;
  const turn = safeId(payload.turn_id) ?? undefined;
  const model = safeLabel(payload.model);
  const agentType = safeLabel(payload.agent_type);
  if (event === "SubagentStart") {
    const id = eventId([event, agent, turn ?? null]);
    return id ? { agent_id: agent, event_id: id, kind: "started", ...(turn ? { turn_id: turn } : {}), ...(agentType ? { name: agentType } : {}), ...(model ? { model } : {}) } : null;
  }
  if (event === "SubagentStop") {
    const id = eventId([event, agent, turn ?? null]);
    return id ? { agent_id: agent, event_id: id, kind: "stopped", status: "stopped", ...(turn ? { turn_id: turn } : {}), ...(agentType ? { name: agentType } : {}), ...(model ? { model } : {}) } : null;
  }
  if (event === "PreToolUse" || event === "PostToolUse") {
    const toolCall = safeId(payload.tool_use_id);
    const tool = safeLabel(payload.tool_name);
    if (!toolCall || !tool) return null;
    const id = eventId(["tool", toolCall, event === "PreToolUse" ? "start" : "complete"]);
    return id ? { agent_id: agent, event_id: id, kind: event === "PreToolUse" ? "tool_started" : "tool_completed", tool, ...(turn ? { turn_id: turn } : {}), ...(model ? { model } : {}) } : null;
  }
  if (event === "PreModelRequest" || event === "PostModelRequest") {
    const request = safeId(payload.request_id);
    const attempt = tokenCount(payload.attempt_number);
    const response = safeId(payload.response_id);
    const status = safeLabel(payload.status);
    const phase = event === "PreModelRequest" ? "start" : "complete";
    const stableId = (request && attempt !== undefined ? eventId(["model", request, String(attempt), phase]) : null)
      ?? (response ? eventId(["response", response, phase]) : null);
    const id = stableId ?? randomUUID();
    const usage = event === "PostModelRequest" ? codexUsage(payload.token_usage) : undefined;
    if (usage && !stableId) usage.scope = "unknown";
    const kind = event === "PreModelRequest" ? "model_request" : "model_result";
    return {
      agent_id: agent,
      event_id: id,
      kind,
      ...(turn ? { turn_id: turn } : {}),
      ...(status ? { status } : {}),
      ...(model ? { model } : {}),
      ...(usage ? { usage } : {}),
    };
  }
  return null;
}

function antigravityObservation(payload: JsonObject, childId: string | null): NativeObservation | null {
  // A separate child conversation can identify itself. The parent's tool call
  // ID alone, however, is never the ID or the terminal status of that child.
  if (childId && payload.hookEventName === "SessionStart") {
    return { agent_id: childId, event_id: "session:start", kind: "started" };
  }
  if (childId && payload.hookEventName === "PostInvocation") {
    const invocation = tokenCount(payload.invocationNum), step = tokenCount(payload.initialNumSteps);
    if (invocation === undefined || step === undefined) return null;
    return { agent_id: childId, event_id: `invocation:${step}:${invocation}`, kind: "model_result" };
  }
  if (childId && payload.hookEventName === "Stop") {
    const idle = payload.fullyIdle === true;
    const kind = !idle ? "progress" : payload.terminationReason === "ERROR" ? "failed"
      : payload.terminationReason === "USER_CANCELED" ? "cancelled" : "stopped";
    const iteration = tokenCount(payload.executionNum);
    if (!idle && iteration === undefined) return null;
    return { agent_id: childId, event_id: `session:${kind}:${iteration ?? "end"}`,
      kind, status: idle ? "idle" : "background_pending" };
  }
  if (payload.hookEventName !== "PostToolUse") return null;
  const toolCall = object(payload.toolCall);
  const tool = safeLabel(toolCall?.name);
  if (!tool || (!childId && tool !== "invoke_subagent")) return null;
  const callId = safeId(toolCall?.id);
  const id = callId ? eventId(["tool", callId]) : null;
  if (!id) return null;
  return {
    agent_id: childId ?? "__main__",
    event_id: id,
    kind: "tool_completed",
    tool,
    status: typeof payload.error === "string" && payload.error.trim() ? "failed" : "returned",
  };
}

export function mapNativeHookPayload(host: NativeHost, raw: unknown): { conversationId: string; cwd: string; event: NativeObservation } | null {
  if (host !== "codex" && host !== "antigravity") return null;
  const payload = object(raw);
  if (!payload) return null;
  if (host === "codex") {
    const conversationId = safeId(payload.session_id);
    const cwd = typeof payload.cwd === "string" && path.isAbsolute(payload.cwd) ? payload.cwd : "";
    const event = codexObservation(payload);
    return conversationId && cwd && event ? { conversationId, cwd, event } : null;
  }
  const current = safeId(payload.conversationId);
  const root = payload.rootConversationId === undefined ? current : safeId(payload.rootConversationId);
  if (!current || !root || current === "__main__") return null;
  const cwd = typeof payload.cwd === "string" && path.isAbsolute(payload.cwd) ? payload.cwd : "";
  const event = antigravityObservation(payload, current === root ? null : current);
  const model = safeLabel(payload.modelName);
  if (event && current !== root && model) event.model = model;
  return cwd && event ? { conversationId: root, cwd, event } : null;
}

function nativeDbPath(host: NativeHost): string | null {
  if (host === "antigravity") {
    const pluginData = process.env.PLUGIN_DATA?.trim();
    return pluginData ? path.join(pluginData, "poly-swarm.db") : null;
  }
  if (host !== "codex") return null;
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  return path.join(codexHome, "poly-swarm", "data", "poly-swarm.db");
}

export function observeNativePayload(host: NativeHost, payload: unknown): void {
  const mapped = mapNativeHookPayload(host, payload);
  const dbPath = nativeDbPath(host);
  if (!mapped || !dbPath || !fs.existsSync(dbPath)) return;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 250");
    // Do not open either transcript path or persist arbitrary tool input / output.
    const raw = object(payload);
    const reply = host === "codex" && raw?.hook_event_name === "SubagentStop" && typeof raw.last_assistant_message === "string"
      ? raw.last_assistant_message : undefined;
    ingestNativeHook(db, host, mapped.conversationId, mapped.cwd, mapped.event, reply);
  } finally {
    db.close();
  }
}

export async function runNativeHookCli(host: NativeHost): Promise<void> {
  let output = "{}";
  try {
    // Leave room for long Codex stop replies even when the body itself must be
    // discarded. Drain larger envelopes without unbounded buffering.
    const maxBytes = host === "codex" ? 1024 * 1024 : 65_536;
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes <= maxBytes) chunks.push(chunk);
    }
    if (bytes <= maxBytes) {
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      if (host === "antigravity" && object(payload)?.hookEventName === "Stop") output = '{"decision":"stop"}';
      if (bytes <= 65_536 || (host === "codex" && object(payload)?.hook_event_name === "SubagentStop")) {
        observeNativePayload(host, payload);
      }
    }
  } catch (err) {
    const category = err instanceof SyntaxError ? "invalid_payload"
      : err instanceof Error ? "observation_error" : "unknown_error";
    console.error("[poly-swarm-native-hook] observation failed:", category);
  }
  // Only the hook protocol goes to stdout. Never ask the host to continue.
  process.stdout.write(`${output}\n`);
}
