import { NATIVE_ACTION, NATIVE_EVENTS_REQUEST, nativeAction, nativeEvents, nativeMessages } from "./native_actions.js";
import { DELIVERABLE_REQUEST, deliverableAction, TEAM_WORKFLOW_DEFAULT_REQUEST, teamWorkflowDefaultAction } from "./deliverable_actions.js";
import { developmentPlanAction } from "../core/development_plan.js";
import { BusinessWorkflowConflict } from "../core/business_workflow.js";
import fs from "node:fs";
import http from "node:http";
import { z } from "zod";
import { isValidBackendId } from "../core/config.js";
import { REPAIR_RECOVERY_INPUT_SCHEMA } from "../core/task_brief.js";
import { STAFF_AVATAR_IDS } from "../shared/avatars.js";
import type { PolySwarmEngine } from "../core/engine.js";
import {
  AGY_COMPANY_ID,
  AGY_COMPANY_REQUEST,
  COMPANY_ID,
  COMPANY_REQUEST,
  CUSTOM_AGENT_REQUEST,
  FINISH_ACTION_OPTIONS,
  FinishBlockedError,
  SwarmMediaError,
  TEAM_FLOW_REQUEST,
  TeamFlowRevisionConflictError,
  UI_PREFERENCES_PATCH,
} from "../core/engine.js";
import type {
  BackendId,
  CapabilityTag,
  DashboardSnapshot,
  DispatchPolicyLayerConfig,
  RealBackendId,
  StaffAvatarId,
  WorkbenchTab,
  WorkerRole,
} from "../shared/types.js";
import { resolveDashboardHtmlPath, resolveInlineHtmlPath } from "./mcp.js";
import { runTeamAction, SURFACE, TEAM_ACTION_SCHEMA, TeamActionError } from "./team_actions.js";

const MAX_BODY_BYTES = 256 * 1024;
const ALLOWED_LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const STAFF_BACKEND = z.string().refine((value) => value !== "mock" && isValidBackendId(value), {
  message: "Invalid backend id.",
});
const PREFERENCES_BODY = z.union([
  z.strictObject({ patch: UI_PREFERENCES_PATCH }).transform(({ patch }) => patch),
  UI_PREFERENCES_PATCH,
]);
const CANDIDATE_QUERY = z.object({
  swarm_id: z.string().optional(),
  repo_root: z.string().optional(),
  capability: z.enum(["architect", "author", "verifier", "research", "enterprise", "fanout"]),
  role: z.enum(["author", "verifier", "researcher", "worker"]).optional(),
  identity_id: z.string().optional(),
  review_of: z.string().optional(),
});
const APPROVAL_RESPOND_BODY = z.object({
  swarm_id: z.string().min(1),
  approval_id: z.string().min(1),
  decision: z.enum(["allow_once", "reject_once"]),
});

function originMatchesBoundPort(originHeader: string, boundPort: number): boolean {
  let origin: URL;
  try {
    origin = new URL(originHeader);
  } catch {
    return false;
  }
  const host = origin.hostname.toLowerCase();
  return originHeader === origin.origin && origin.protocol === "http:" && ALLOWED_LOCAL_HOSTS.has(host) &&
    Number(origin.port || 80) === boundPort;
}

function assertUiOrigin(req: http.IncomingMessage, server: http.Server): void {
  const address = server.address();
  const boundPort = address && typeof address === "object" ? address.port : null;
  const originHeader = String(req.headers.origin || "").trim();
  if (!originHeader || boundPort === null || !originMatchesBoundPort(originHeader, boundPort)) {
    throw new HttpError(403, "Forbidden origin header");
  }
}

function assertUiActionToken(engine: PolySwarmEngine, provided: unknown): void {
  if (!engine.matchesUiActionToken(provided)) {
    throw new HttpError(403, "Forbidden action token");
  }
}

function isReadOnlyPost(pathname: string, op: unknown): boolean {
  // Deliverable-workflow "get" is not exempt: legacy drafts can be persisted on read.
  return pathname === "/api/native-messages" || (pathname === "/api/team-workflow-default" && op === "get") ||
    (pathname === "/api/development-plan" && (op === "suggest" || op === "preview" || op === "status"));
}

function publicDashboardSnapshot(snapshot: DashboardSnapshot): Omit<DashboardSnapshot, "ui_action_token"> {
  const { ui_action_token: _actionToken, ...rest } = snapshot;
  return rest;
}

const STAFF_ROSTER_BODY = z.object({
  op: z.enum(["list", "upsert", "delete", "reset"]),
  id: z.string().optional(),
  member: z
    .object({
      id: z.string().optional(),
      name: z.string().min(1),
      title: z.string().optional(),
      avatar: z.enum(STAFF_AVATAR_IDS).optional(),
      backend: STAFF_BACKEND,
      model: z.string().optional(),
      effort: z.string().nullable().optional(),
      role: z.enum(["author", "verifier", "researcher", "worker"]),
      capability: z.enum(["architect", "author", "verifier", "research", "enterprise", "fanout"]).optional(),
      identity_id: z.string().nullable().optional(),
      company_id: COMPANY_ID.nullable().optional(),
      bio: z.string().nullable().optional(),
      enabled: z.boolean().optional(),
    })
    .optional(),
});

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      req.destroy();
      throw new HttpError(413, `Request body exceeds ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(400, "JSON body must be an object");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "Invalid JSON request body");
  }
}

export function startDashboardHttpServer(engine: PolySwarmEngine, port: number): http.Server {
  const server = http.createServer(async (req, res) => {
    try {
      const hostHeader = String(req.headers.host || "").trim().toLowerCase();
      const hostName = hostHeader.startsWith("[")
        ? hostHeader.slice(0, hostHeader.indexOf("]") + 1)
        : hostHeader.split(":")[0] ?? "";
      if (hostHeader && !ALLOWED_LOCAL_HOSTS.has(hostName)) {
        sendJson(res, 403, { error: "Forbidden host header" });
        return;
      }
      const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      let postBody: Record<string, unknown> = {};
      if (req.method === "POST") {
        const fetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
        if (fetchSite === "cross-site") {
          sendJson(res, 403, { error: "Forbidden cross-site request" });
          return;
        }
        const ct = String(req.headers["content-type"] || "").toLowerCase();
        if (!ct.includes("application/json")) {
          sendJson(res, 415, { error: "Unsupported Media Type: expected application/json" });
          return;
        }
        assertUiOrigin(req, server);
        const { action_token, ...body } = await readJsonBody(req);
        if (!isReadOnlyPost(url.pathname, body.op)) {
          assertUiActionToken(engine, req.headers["x-poly-swarm-action-token"] ?? action_token);
        }
        postBody = body;
      }

      if (req.method === "GET" && url.pathname === "/codex") {
        const swarmId = url.searchParams.get("swarm_id")?.trim();
        const conversationId = url.searchParams.get("conversation_id")?.trim();
        if (!swarmId && conversationId) {
          const { swarm } = engine.resolveSessionTarget({ conversationId, bind: false, autoSelect: false });
          if (!swarm) throw new HttpError(404, "No task is bound to this Codex chat");
          res.writeHead(302, {
            Location: `/codex?${new URLSearchParams({ swarm_id: swarm.id })}`,
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }
        if (!swarmId) throw new HttpError(400, "swarm_id is required");
        if (!engine.db.getSwarm(swarmId)) throw new HttpError(404, "Swarm not found");
      }

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/codex")) {
        const htmlPath = resolveDashboardHtmlPath();
        const html = fs.existsSync(htmlPath)
          ? fs.readFileSync(htmlPath, "utf8")
          : "<html><body>dashboard.html not built</body></html>";
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          ...(url.pathname === "/codex" ? { "Cache-Control": "no-store" } : {}),
        });
        res.end(html);
        return;
      }

      if (req.method === "GET" && url.pathname === "/inline") {
        const htmlPath = resolveInlineHtmlPath();
        const html = fs.existsSync(htmlPath)
          ? fs.readFileSync(htmlPath, "utf8")
          : "<html><body>inline-nodes.html not built</body></html>";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/dashboard") {
        const swarmId = url.searchParams.get("swarm_id");
        const surface = SURFACE.safeParse(url.searchParams.get("surface")).data;
        const autoSelect = url.searchParams.get("auto_select");
        const snap = await engine.getDashboardSnapshot(swarmId, {
          teamId: url.searchParams.get("team_id"),
          conversationId: url.searchParams.get("conversation_id"),
          repoRoot: url.searchParams.get("repo_root"),
          surface,
          autoSelectLatest: autoSelect === "1",
          bind: false,
        });
        // A task URL carries just swarm_id. Never infer the host's active chat
        // from history, a matching repo, or the last wave in an archive.
        const wave = snap.swarm;
        if (surface === "workbench" && wave?.conversation_id && wave.id === swarmId &&
            !snap.active_conversation_id && !snap.read_only_reason && wave.status === "active" &&
            engine.db.getSessionBinding(wave.conversation_id)?.active_swarm_id === wave.id) {
          snap.development_conversation_id = wave.conversation_id;
        }
        sendJson(res, 200, publicDashboardSnapshot(snap));
        return;
      }

      // Same-origin JSON only. Archived/read-only workbenches need no write credential to inspect a conversation.
      if (req.method === "POST" && url.pathname === "/api/native-messages") {
        const query = NATIVE_EVENTS_REQUEST.safeParse(postBody);
        if (!query.success) throw new HttpError(400, "Invalid native message query");
        try {
          sendJson(res, 200, nativeMessages(engine, query.data));
        } catch (err) {
          if (err instanceof Error && /cursor/i.test(err.message)) throw new HttpError(400, err.message);
          throw new HttpError(404, "Native conversation not found for this host and wave");
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/native-events") {
        const keys = [...url.searchParams.keys()];
        if (keys.some((key) => !["swarm_id", "execution_id", "before"].includes(key)) ||
            new Set(keys).size !== keys.length) {
          throw new HttpError(400, "Invalid native event query parameters");
        }
        const query = NATIVE_EVENTS_REQUEST.safeParse({
          swarm_id: url.searchParams.get("swarm_id"),
          execution_id: url.searchParams.get("execution_id"),
          ...(url.searchParams.has("before") ? { before: Number(url.searchParams.get("before")) } : {}),
        });
        if (!query.success) throw new HttpError(400, z.prettifyError(query.error));
        try {
          sendJson(res, 200, nativeEvents(engine, query.data));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (/cursor/i.test(message)) throw new HttpError(400, message);
          throw new HttpError(404, "Native execution not found for this host and wave");
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/teams") {
        sendJson(res, 200, await runTeamAction(engine, {
          action: "list",
          conversation_id: url.searchParams.get("conversation_id") ?? undefined,
        }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team-workflow-default") {
        const parsed = TEAM_WORKFLOW_DEFAULT_REQUEST.safeParse(postBody);
        if (!parsed.success) throw new HttpError(400, z.prettifyError(parsed.error));
        sendJson(res, 200, await teamWorkflowDefaultAction(engine, parsed.data));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/deliverable-workflow") {
        const parsed = DELIVERABLE_REQUEST.safeParse(postBody);
        if (!parsed.success) throw new HttpError(400, z.prettifyError(parsed.error));
        sendJson(res, 200, await deliverableAction(engine, parsed.data));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/development-plan") {
        sendJson(res, 200, await developmentPlanAction(engine, postBody));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/native") {
        const body = NATIVE_ACTION.safeParse(postBody);
        if (!body.success) throw new HttpError(400, z.prettifyError(body.error));
        try {
          sendJson(res, 200, nativeAction(engine, body.data));
        } catch (err) {
          throw new HttpError(409, err instanceof Error ? err.message : String(err));
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team-action") {
        const body = TEAM_ACTION_SCHEMA.safeParse(postBody);
        if (!body.success) throw new HttpError(400, z.prettifyError(body.error));
        const result = await runTeamAction(engine, body.data);
        sendJson(res, 200, "snapshot" in result && result.snapshot
          ? { ...result, snapshot: publicDashboardSnapshot(result.snapshot) }
          : result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/preferences") {
        sendJson(res, 200, { ui_preferences: engine.getUiPreferences() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/preferences") {
        const body = PREFERENCES_BODY.safeParse(postBody);
        if (!body.success) throw new HttpError(400, z.prettifyError(body.error));
        sendJson(res, 200, { ui_preferences: engine.setUiPreferences(body.data) });
        return;
      }

      if (url.pathname === "/api/agy-companies" && (req.method === "GET" || req.method === "POST")) {
        const parsed = AGY_COMPANY_REQUEST.safeParse(
          req.method === "GET" ? { op: "list" } : postBody,
        );
        if (!parsed.success) throw new HttpError(400, z.prettifyError(parsed.error));
        sendJson(res, 200, engine.handleAgyCompanies(parsed.data));
        return;
      }

      if (url.pathname === "/api/companies" && (req.method === "GET" || req.method === "POST")) {
        if (req.method === "GET") {
          const backend = url.searchParams.get("backend")?.trim() || undefined;
          if (backend && !isValidBackendId(backend)) throw new HttpError(400, "Invalid backend id");
          const request = COMPANY_REQUEST.parse({ op: "list", backend });
          sendJson(res, 200, engine.handleCompaniesRequest(request));
          return;
        }
        const parsed = COMPANY_REQUEST.safeParse(postBody);
        if (!parsed.success) throw new HttpError(400, z.prettifyError(parsed.error));
        sendJson(res, 200, engine.handleCompaniesRequest(parsed.data));
        return;
      }

      if (url.pathname === "/api/custom-agents" && (req.method === "GET" || req.method === "POST")) {
        if (req.method === "GET") {
          sendJson(res, 200, engine.handleCustomAgentsRequest({ op: "list" }));
          return;
        }
        const parsed = CUSTOM_AGENT_REQUEST.safeParse(postBody);
        if (!parsed.success) throw new HttpError(400, z.prettifyError(parsed.error));
        sendJson(res, 200, engine.handleCustomAgentsRequest(parsed.data));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/team-flow") {
        const previewMode = url.searchParams.get("mode");
        const mode =
          previewMode === "economy" || previewMode === "balanced" || previewMode === "rigorous"
            ? previewMode
            : undefined;
        const swarmId = url.searchParams.get("swarm_id")?.trim() || null;
        const repoRoot = url.searchParams.get("repo_root")?.trim() || null;
        sendJson(res, 200, engine.previewTeamFlow(mode, { transport: "http", swarmId, repoRoot }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/team-flow") {
        const parsed = TEAM_FLOW_REQUEST.safeParse(postBody);
        if (!parsed.success) throw new HttpError(400, z.prettifyError(parsed.error));
        const { op, mode, enabled, active_mode, modes, expected_revision, swarm_id, repo_root } = parsed.data;
        const target = {
          swarmId: swarm_id ?? null,
          repoRoot: repo_root ?? null,
        };
        try {
          if (op === "get" || op === "preview") {
            sendJson(res, 200, engine.previewTeamFlow(mode, { transport: "http", ...target }));
            return;
          }
          if (op === "reset") {
            engine.resetTeamFlowProfile(expected_revision, target);
            sendJson(res, 200, engine.previewTeamFlow(undefined, { transport: "http", ...target }));
            return;
          }
          engine.saveTeamFlowProfile({
            ...(enabled !== undefined ? { enabled } : {}),
            ...(active_mode !== undefined ? { active_mode } : {}),
            ...(modes ? { modes } : {}),
            ...(expected_revision !== undefined ? { expected_revision } : {}),
          }, target);
          sendJson(res, 200, engine.previewTeamFlow(undefined, { transport: "http", ...target }));
        } catch (err) {
          if (err instanceof TeamFlowRevisionConflictError) {
            throw new HttpError(409, err.message);
          }
          throw err;
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/staff-roster") {
        sendJson(res, 200, { staff_roster: engine.getStaffRoster() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/staff-roster") {
        const parsed = STAFF_ROSTER_BODY.safeParse(postBody);
        if (!parsed.success) throw new HttpError(400, z.prettifyError(parsed.error));
        const { op, id, member } = parsed.data;
        if (op === "list") {
          sendJson(res, 200, { staff_roster: engine.getStaffRoster() });
          return;
        }
        if (op === "reset") {
          sendJson(res, 200, { staff_roster: engine.resetStaffRoster() });
          return;
        }
        if (op === "delete") {
          if (!id?.trim()) throw new HttpError(400, "id is required for delete");
          sendJson(res, 200, { staff_roster: engine.deleteStaffMember(id) });
          return;
        }
        if (!member) throw new HttpError(400, "member is required for upsert");
        sendJson(res, 200, {
          staff_roster: engine.upsertStaffMember({
            ...member,
            avatar: member.avatar as StaffAvatarId | undefined,
            backend: member.backend as RealBackendId,
            role: member.role as WorkerRole,
            capability: member.capability as CapabilityTag | undefined,
          }),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/focus") {
        const body = postBody;
        const tab = body.tab;
        const focus = engine.setUiFocus({
          ...(typeof body.swarm_id === "string" || body.swarm_id === null
            ? { swarm_id: body.swarm_id }
            : {}),
          ...(typeof body.worker_name === "string" || body.worker_name === null
            ? { worker_name: body.worker_name }
            : {}),
          ...(typeof tab === "string" &&
          ["overview", "board", "members", "settings", "detail", "usage", "graph"].includes(tab)
            ? { tab: tab as WorkbenchTab }
            : {}),
        });
        sendJson(res, 200, focus);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/backend-models") {
        const refresh = url.searchParams.get("refresh") === "1";
        const company = url.searchParams.get("company_id");
        if (company !== null) {
          const id = AGY_COMPANY_ID.safeParse(company);
          if (!id.success) throw new HttpError(400, "Invalid AGY company ID.");
          try {
            const models = await engine.listAgyCompanyModels(id.data, refresh);
            sendJson(res, 200, { company_id: id.data, models });
          } catch (err) {
            throw new HttpError(422, err instanceof Error ? err.message : "Unable to load AGY company models.");
          }
          return;
        }
        const models = await engine.listAllBackendModels(refresh);
        sendJson(res, 200, { models });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/backend-config") {
        const body = postBody;
        const rawUpdates = Array.isArray(body.updates) ? body.updates : [];
        const updates = rawUpdates
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .map((item) => {
            const backend = String(item.backend || "");
            if (!isValidBackendId(backend) || backend === "mock") {
              throw new HttpError(400, `Unsupported backend '${backend}'`);
            }
            return {
              backend: backend as RealBackendId,
              ...(typeof item.enabled === "boolean" ? { enabled: item.enabled } : {}),
              ...(item.defaultModel !== undefined
                ? { defaultModel: item.defaultModel === null ? null : String(item.defaultModel) }
                : {}),
              ...(item.defaultEffort !== undefined
                ? { defaultEffort: item.defaultEffort === null ? null : String(item.defaultEffort) }
                : {}),
            };
          });
        const backendConfigs = await engine.updateBackendConfigs(updates);
        const swarmId = typeof body.swarm_id === "string" ? body.swarm_id : null;
        const snapshot = await engine.getDashboardSnapshot(swarmId);
        sendJson(res, 200, { backend_configs: backendConfigs, snapshot: publicDashboardSnapshot(snapshot) });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/graph") {
        const swarmId = url.searchParams.get("swarm_id") || "";
        if (!swarmId) {
          throw new HttpError(400, "swarm_id is required");
        }
        const graph = engine.getDispatchGraph(swarmId);
        sendJson(res, 200, { graph });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/policy") {
        const swarmId = url.searchParams.get("swarm_id");
        const repoRoot = url.searchParams.get("repo_root");
        const policy = engine.resolvePolicy({
          swarmId: swarmId || null,
          repoRoot: repoRoot || null,
        });
        sendJson(res, 200, { policy });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/policy") {
        const body = postBody;
        const scope = String(body.scope || "");
        if (!["global_ui", "project", "session"].includes(scope)) {
          throw new HttpError(400, `Unsupported policy scope '${scope}'`);
        }
        const swarmId = typeof body.swarm_id === "string" ? body.swarm_id : null;
        const repoRoot = typeof body.repo_root === "string" ? body.repo_root : null;
        const surface =
          body.surface === "workbench" || body.surface === "inline" || body.surface === "global"
            ? body.surface
            : undefined;
        const patch =
          body.patch && typeof body.patch === "object" && !Array.isArray(body.patch)
            ? (body.patch as DispatchPolicyLayerConfig)
            : null;
        const dispatchPolicy = await engine.updateDispatchPolicy({
          scope: scope as "global_ui" | "project" | "session",
          swarm_id: swarmId,
          repo_root: repoRoot,
          patch,
          reset: Boolean(body.reset),
        });
        const snapshot = await engine.getDashboardSnapshot(swarmId, { surface, repoRoot });
        sendJson(res, 200, { dispatch_policy: dispatchPolicy, snapshot: publicDashboardSnapshot(snapshot) });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/worker") {
        const swarmId = url.searchParams.get("swarm_id") || "";
        const name = url.searchParams.get("name") || "";
        const detail = await engine.getWorkerDetail(swarmId, name);
        sendJson(res, 200, detail);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/candidates") {
        const query = CANDIDATE_QUERY.safeParse(Object.fromEntries(url.searchParams));
        if (!query.success) throw new HttpError(400, "Invalid candidate capability or role");
        const args = query.data;
        const candidates = await engine.evaluateCandidates({
          swarmId: args.swarm_id,
          repoRoot: args.repo_root,
          capability: args.capability,
          role: args.role,
          identityId: args.identity_id,
          reviewOf: args.review_of,
        });
        sendJson(res, 200, { candidates });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/turn-events") {
        const turnId = url.searchParams.get("turn_id") || "";
        const after = Number(url.searchParams.get("after_event_id") || "0");
        const data = engine.getTurnEvents(turnId, Number.isFinite(after) ? after : 0);
        sendJson(res, 200, data);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/swarm-media") {
        const swarmId = url.searchParams.get("swarm_id")?.trim() || "";
        const rawPath = url.searchParams.get("path")?.trim() || "";
        if (!swarmId || !rawPath) {
          throw new HttpError(400, "swarm_id and path query parameters are required");
        }
        const media = engine.resolveContainedSwarmMedia(swarmId, rawPath, 10 * 1024 * 1024);
        const buf = fs.readFileSync(media.absPath);
        res.writeHead(200, {
          "Content-Type": media.mime,
          "Content-Length": buf.byteLength,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, max-age=60",
        });
        res.end(buf);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/board") {
        const body = postBody;
        const swarmId = String(body.swarm_id || "");
        const suppressWake = Boolean(body.suppress_wake);
        let repairRecovery: z.infer<typeof REPAIR_RECOVERY_INPUT_SCHEMA> | null = null;
        if (body.repair_recovery !== undefined && body.repair_recovery !== null) {
          const parsedRepair = REPAIR_RECOVERY_INPUT_SCHEMA.safeParse(body.repair_recovery);
          if (!parsedRepair.success) {
            throw new HttpError(400, z.prettifyError(parsedRepair.error));
          }
          repairRecovery = parsedRepair.data;
        }
        const result = await engine.postMessage({
          swarm_id: swarmId,
          sender: "user",
          channel: typeof body.channel === "string" ? body.channel : "main",
          tag: repairRecovery ? "brief" : "update",
          text: String(body.text || ""),
          suppressWake,
          repair_recovery: repairRecovery,
        });
        const interrupted =
          Boolean(body.interrupt_running) && !suppressWake
            ? engine.interruptMentionedRunningWorkers(swarmId, result.message)
            : [];
        sendJson(res, 200, { ...result, interrupted });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/approvals/respond") {
        const parsed = APPROVAL_RESPOND_BODY.safeParse(postBody);
        if (!parsed.success) throw new HttpError(400, z.prettifyError(parsed.error));
        try {
          const record = engine.respondApproval({
            swarm_id: parsed.data.swarm_id,
            approval_id: parsed.data.approval_id,
            decision: parsed.data.decision,
          });
          sendJson(res, 200, { ok: true, approval: engine.approvals.toSummary(record) });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          throw new HttpError(409, message);
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/worker-action") {
        const body = postBody;
        const action = String(body.action || "");
        try {
          if (action === "refresh_backends") {
            const backends = await engine.refreshBackends();
            sendJson(res, 200, { backends });
            return;
          }
          const swarmId = typeof body.swarm_id === "string" ? body.swarm_id : "";
          const name = typeof body.name === "string" ? body.name : "";
          if (["finish", "gc", "retire", "supersede", "discard"].includes(action) && !swarmId) {
            throw new HttpError(400, "swarm_id is required");
          }
          if (["retire", "supersede", "discard"].includes(action) && !name) {
            throw new HttpError(400, `name is required for ${action}`);
          }
          if (action === "finish") {
            const parsed = FINISH_ACTION_OPTIONS.safeParse(body);
            if (!parsed.success) throw new HttpError(400, parsed.error.message);
            await engine.finishSwarm(swarmId, parsed.data.summary, {
              discardUnmerged: parsed.data.discard_unmerged,
              skipGc: parsed.data.skip_gc,
            });
            sendJson(res, 200, { ok: true, gc_status: parsed.data.skip_gc ? "skipped" : engine.db.getSwarm(swarmId)?.gc_status });
            return;
          }
          if (action === "gc") {
            const result = await engine.gcSwarm(swarmId, name || undefined);
            sendJson(res, 200, result);
            return;
          }
          if (action === "retire") {
            const seat = await engine.retireWorker(
              swarmId,
              name,
              typeof body.reason === "string" ? body.reason : undefined,
            );
            sendJson(res, 200, { seat });
            return;
          }
          if (action === "supersede") {
            const replacedBy = typeof body.replaced_by === "string" ? body.replaced_by : "";
            if (!replacedBy) throw new HttpError(400, "replaced_by is required for supersede");
            const seat = await engine.supersedeWorker(
              swarmId,
              name,
              replacedBy,
              typeof body.reason === "string" ? body.reason : undefined,
            );
            sendJson(res, 200, { seat });
            return;
          }
          if (action === "discard") {
            if (typeof body.reason !== "string" || !body.reason.trim()) {
              throw new HttpError(400, "A non-empty reason is required for discard");
            }
            if (body.expected_sha !== undefined && typeof body.expected_sha !== "string") {
              throw new HttpError(400, "expected_sha must be a string");
            }
            const deliverable = await engine.discardWorker(
              swarmId,
              name,
              body.reason,
              body.expected_sha,
            );
            sendJson(res, 200, { deliverable });
            return;
          }
          if (action === "cancel") {
            sendJson(res, 200, { cancelled: engine.cancelWorkerTurn(swarmId, name) });
            return;
          }
          if (action === "interrupt_and_redirect") {
            if (!swarmId || !name) {
              throw new HttpError(400, "swarm_id and name are required for interrupt_and_redirect");
            }
            const rawSeq = body.trigger_seq;
            if (rawSeq !== undefined && (!Number.isInteger(rawSeq) || Number(rawSeq) <= 0)) {
              throw new HttpError(400, "trigger_seq must be a positive integer");
            }
            const triggerSeq = rawSeq !== undefined ? Number(rawSeq) : undefined;
            sendJson(res, 200, engine.interruptAndRedirectWorker(swarmId, name, triggerSeq));
            return;
          }
          if (action === "switch") {
            const nextBackend = String(body.backend || "");
            if (!isValidBackendId(nextBackend)) {
              throw new HttpError(400, `Invalid backend '${nextBackend}'`);
            }
            const w = await engine.switchWorkerBackend({
              swarm_id: swarmId,
              name,
              backend: nextBackend as BackendId,
              model: typeof body.model === "string" ? body.model : null,
              effort: typeof body.effort === "string" ? body.effort : null,
              reason: typeof body.reason === "string" ? body.reason : "Switched from web UI",
              resume_prompt: typeof body.resume_prompt === "string" ? body.resume_prompt : undefined,
            });
            sendJson(res, 200, { worker: w });
            return;
          }
          if (action === "merge") {
            if (body.expected_sha !== undefined && typeof body.expected_sha !== "string") {
              throw new HttpError(400, "expected_sha must be a string");
            }
            sendJson(res, 200, await engine.mergeWorker(swarmId, name, { expectedSha: body.expected_sha }));
            return;
          }
          if (action === "kill") {
            sendJson(res, 200, {
              worker: await engine.killWorker(swarmId, name, Boolean(body.cleanup_workspace)),
            });
            return;
          }
          sendJson(res, 400, { error: `Unknown action: ${action}` });
          return;
        } catch (err) {
          if (err instanceof FinishBlockedError) {
            sendJson(res, 409, { ok: false, error: err.summary, finish_blocked: err.items });
            return;
          }
          throw err;
        }
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const status =
        err instanceof HttpError || err instanceof TeamActionError || err instanceof SwarmMediaError || err instanceof BusinessWorkflowConflict
          ? err.status
          : 500;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  server.on("error", (err) => {
    console.error(`[poly-swarm] HTTP dashboard error on port ${port}:`, err);
  });

  server.listen(port, "127.0.0.1");

  return server;
}
