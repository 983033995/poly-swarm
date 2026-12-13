import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getBusinessRun, hasLiveDeliverableRun, planDeliverableSeats, prepareBusinessStepInputs, startBusinessRun } from "../core/business_workflow.js";
import { deliverableTaskDraftKey, readTeamWorkflowPreset } from "../core/deliverable_defaults.js";
import { hasInFlightDevelopmentPlan } from "../core/development_plan.js";
import { INLINE_PATCH_LIMIT, singleReviewUsesInlinePatch } from "../core/formal_review_evidence.js";
import type { PolySwarmEngine } from "../core/engine.js";
import { WORKER_INPUTS, type WorkerInputs } from "../core/worker_inputs.js";
import { STAFF_SCHEDULE_SCHEMA, type StaffSchedulePlan } from "../core/staff_scheduler.js";
import { decideWorkflowRoute } from "../core/workflow_intent.js";
import type { SwarmRecord } from "../shared/types.js";
import { describeWorkerAccess } from "../shared/worker_access.js";
import { workflowRouteWaveKey, type WorkflowRouteSummary } from "../shared/workflow_route.js";
import { TeamActionError } from "./team_actions.js";

const id = z.string().trim().min(1).max(160);
const requestId = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const contextFields = {
  conversation_id: id.optional(),
  repo_root: z.string().trim().min(1).max(4096).optional(),
  team_id: id.optional(),
};
const taskFields = {
  ...contextFields,
  title: z.string().trim().min(1).max(200),
  request: z.string().trim().min(1).max(8000).describe("The user's request; include the actual approval if it grants writing."),
  intent: z.strictObject({
    kind: z.enum(["software_change", "research", "business_decision", "article", "short_video", "unclear"]),
    scope: z.enum(["read_only", "repository_edit", "after_decision", "unclear"]),
    confidence: z.enum(["high", "low"]),
    reason: z.string().trim().min(1).max(500),
    deliverable: z.string().trim().min(1).max(500),
    risk: z.enum(["normal", "high"]),
    write_evidence: z.strictObject({
      quote: z.string().trim().min(1).max(1000),
      source: z.enum(["direct_request", "confirmation"]),
    }).optional(),
  }),
  acceptance: z.array(z.string().trim().min(1).max(240)).max(3).optional(),
  staff: z.strictObject({ author: id.optional(), reviewer: id.optional() }).optional(),
  worker_inputs: z.strictObject({
    author: WORKER_INPUTS.optional(),
    reviewer: WORKER_INPUTS.optional(),
    steps: z.record(id, WORKER_INPUTS).optional(),
  }).optional(),
  step_staff: z.record(id, id).optional(),
};
const routeRequest = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("preview"), ...taskFields }),
  z.strictObject({ op: z.literal("start"), ...taskFields, request_id: requestId, preview_id: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ op: z.literal("status"), ...contextFields, request_id: requestId }),
]);
// Keep a plain object schema for hosts that project MCP fields directly.
export const WORKFLOW_ROUTE_REQUEST = z.strictObject({
  op: z.enum(["preview", "start", "status"]),
  ...contextFields,
  title: taskFields.title.optional(),
  request: taskFields.request.optional(),
  intent: taskFields.intent.optional(),
  acceptance: taskFields.acceptance,
  staff: taskFields.staff,
  worker_inputs: taskFields.worker_inputs,
  step_staff: taskFields.step_staff,
  request_id: requestId.optional(),
  preview_id: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).transform((raw, ctx) => {
  const parsed = routeRequest.safeParse(raw);
  if (parsed.success) return parsed.data;
  ctx.addIssue({ code: "custom", message: z.prettifyError(parsed.error) });
  return z.NEVER;
});

type RouteRequest = z.infer<typeof WORKFLOW_ROUTE_REQUEST>;
type PlannedRequest = Exclude<RouteRequest, {op: "status"}>;
type Scope = { repoRoot: string; teamId?: string; activeSwarmId?: string };
type Receipt = WorkflowRouteSummary & {
  swarm_id: string | null;
  run_id?: string;
  request_id: string;
  fingerprint: string;
  owner: string;
  private_inputs?: {
    worker_inputs?: { author?: WorkerInputs; reviewer?: WorkerInputs; steps?: Record<string, WorkerInputs> };
  };
  preset_revision: number;
  workflow_version: number;
  rule_version: number;
};

const RULE_VERSION = 1;
const WORKFLOW_VERSION = 1;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const receiptKey = (chat: string, request: string) => `workflow_route_request:${hash([chat, request])}`;
const launchKey = (scope: Scope, chat: string) => `workflow_route_launch:${hash(scope.teamId ?? chat)}`;

function currentHead(repoRoot: string): string | null {
  try {
    const value = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
      cwd: repoRoot, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
    }).trim().toLowerCase();
    return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) ? value : null;
  } catch { return null; }
}

const canonicalDirectory = (value: string) => {
  if (!path.isAbsolute(value) || !fs.statSync(value, { throwIfNoEntry: false })?.isDirectory()) {
    throw new TeamActionError(400, "Provide an existing absolute workspace directory.");
  }
  return fs.realpathSync(value);
};

async function resolveScope(engine: PolySwarmEngine, req: PlannedRequest, chat: string): Promise<Scope> {
  const binding = engine.db.getSessionBinding(chat);
  if (req.team_id && req.team_id !== binding?.team_id) {
    throw new TeamActionError(409, "The selected team is not bound to this conversation.");
  }
  const team = binding ? engine.db.getTeam(binding.team_id) : null;
  if (binding && (!team || team.status === "archived" || team.active_swarm_id !== binding.active_swarm_id)) {
    throw new TeamActionError(409, "This conversation does not own the team's active task. Open the current task first.");
  }
  const workdir = req.repo_root ?? team?.repo_root;
  if (!workdir) throw new TeamActionError(400, "Provide the workspace for this request.");
  const dir = canonicalDirectory(workdir);
  const repoRoot = canonicalDirectory((await engine.workspace.getRepoRoot(dir)) ?? dir);
  if (team && canonicalDirectory(team.repo_root) !== repoRoot) {
    throw new TeamActionError(409, "The requested workspace differs from the conversation's team workspace.");
  }
  return { repoRoot, teamId: team?.id, activeSwarmId: team?.active_swarm_id ?? undefined };
}

function scopeStillCurrent(engine: PolySwarmEngine, scope: Scope, chat: string) {
  const binding = engine.db.getSessionBinding(chat);
  const team = scope.teamId ? engine.db.getTeam(scope.teamId) : null;
  return binding?.team_id === scope.teamId &&
    (binding?.active_swarm_id ?? undefined) === scope.activeSwarmId &&
    (!scope.teamId || (team && team.status !== "archived" && (team.active_swarm_id ?? undefined) === scope.activeSwarmId &&
      canonicalDirectory(team.repo_root) === scope.repoRoot));
}

function hasInFlightWork(engine: PolySwarmEngine, swarmId: string | undefined) {
  if (!swarmId) return false;
  return hasLiveDeliverableRun(engine, swarmId) || hasInFlightDevelopmentPlan(engine, swarmId) ||
    engine.db.listWorkers(swarmId).some((worker) => worker.state === "working") ||
    engine.db.listPendingDispatches(undefined, swarmId).length > 0 ||
    engine.db.listWorkflows(swarmId, 50).some((workflow) => workflow.status === "running");
}

function techPlanFingerprint(plan: StaffSchedulePlan) {
  return [plan.primary, plan.reviewer].map((seat) => seat && [
    seat.staff_id, seat.company_id, seat.backend, seat.role, seat.model, seat.effort, seat.identity, seat.workspace_mode,
  ]);
}

async function planRoute(engine: PolySwarmEngine, req: PlannedRequest, chat: string) {
  const decision = req.intent.confidence === "low"
    ? { workflow_id: null, blocker: "clarify" as const }
    : decideWorkflowRoute(req.request, req.intent);
  const receipt = { ...decision, reason: req.intent.reason, deliverable: req.intent.deliverable,
    workflow_version: WORKFLOW_VERSION, rule_version: RULE_VERSION };
  if (decision.blocker === "clarify" || !decision.workflow_id) {
    return { receipt: { ...receipt, status: "needs_clarification", question: "这次只需要结论或方案，还是要实际修改仓库？" } };
  }
  if (decision.blocker === "confirm_write") {
    return { receipt: { ...receipt, status: "needs_confirmation", question: "是否授权本次在隔离工作树中修改仓库？" } };
  }
  const workflowId = decision.workflow_id;
  const scope = await resolveScope(engine, req, chat);
  const preset = readTeamWorkflowPreset(engine.db, scope.teamId ?? "", workflowId);
  const publicPlan = { ...receipt, workflow_id: workflowId, team_id: scope.teamId ?? null,
    preset_revision: preset.revision, write_mode: workflowId === "reviewed_change" ? "isolated_write" : "readonly" };
  const block = (message: string) => ({ receipt: { ...publicPlan, status: "blocked", gaps: [message] } });
  if (!preset.enabled) return block("This workflow is disabled in Team Architecture.");
  if (workflowId === "article_writing" || workflowId === "short_video_plan") {
    if (req.staff || req.worker_inputs || req.step_staff) {
      return block("This workflow is preview-only and cannot accept employee assignments or private worker inputs.");
    }
    return { receipt: { ...publicPlan, status: "preview_only", write_mode: "none" } };
  }
  if (hasInFlightWork(engine, scope.activeSwarmId)) return block("The team's current wave is still running. Finish it before starting another.");
  const input = {
    title: req.title, request: req.request, intent: req.intent, acceptance: req.acceptance ?? [],
    staff: req.staff ?? null, worker_inputs: req.worker_inputs ?? null, step_staff: req.step_staff ?? null,
  };
  if (workflowId === "reviewed_change") {
    if (Object.keys(req.worker_inputs?.steps ?? {}).length || req.step_staff) {
      return block("Use author/reviewer worker_inputs and staff assignments for reviewed_change, not research-step inputs.");
    }
    const workspace = await engine.workspace.getWorkspaceStatus(scope.repoRoot);
    const branch = workspace?.branch_verified ? workspace.branch : null;
    const headOid = workspace?.head_oid ?? null;
    if (!branch || !headOid) return block("An isolated software change needs an existing verified Git branch and full commit SHA.");
    if (!req.acceptance?.length) return block("At least one checkable acceptance criterion is required.");
    const schedule = STAFF_SCHEDULE_SCHEMA.parse({
      task: "write", template: "reviewed_change", preview: true,
      brief: req.request, acceptance: req.acceptance, risk: req.intent.risk,
      staff: req.staff,
      worker_inputs: { author: req.worker_inputs?.author, reviewer: req.worker_inputs?.reviewer },

    });
    const plan = await engine.planStaffSchedule(schedule, { ...scope, cachedOnly: true });
    if (!plan.primary || !plan.reviewer) return block(plan.reasons.join(" ") || "An isolated writer and independent reviewer are required.");
    const seats = techPlanFingerprint(plan);
    return {
      receipt: { ...publicPlan, status: "ready", preview_id: hash([input, scope, preset.revision, branch, headOid, seats, RULE_VERSION]),
        workspace_sha: headOid,
        ...(singleReviewUsesInlinePatch(plan.reviewer.backend) ? { inline_patch_limit_bytes: INLINE_PATCH_LIMIT } : {}),
        seats: [plan.primary, plan.reviewer].map((seat) => ({
          name: seat.name, backend: seat.backend, role: seat.role,
          slot: seat.role === "verifier" ? "reviewer" : "author",
          ...(seat.role === "verifier" && req.worker_inputs?.reviewer ? { work_access: describeWorkerAccess(req.worker_inputs.reviewer) } : {}),
          ...(seat.role !== "verifier" && req.worker_inputs?.author ? { work_access: describeWorkerAccess(req.worker_inputs.author) } : {}),
        })) },
      scope, schedule, seats, branch, headOid, draft: null, researchSeats: null,
      privateInputs: { worker_inputs: schedule.worker_inputs },
    };
  }
  if (!preset.draft) return block("The selected workflow has no deliverable configuration.");
  const acceptance = [...new Set([...preset.draft.acceptance, ...(req.acceptance ?? [])])];
  const draft = {
    ...preset.draft, title: req.title, objective: req.request,
    acceptance: acceptance.length ? acceptance : ["Separate facts from assumptions, cite the evidence, and state what remains uncertain."],
  };
  if (req.staff || req.worker_inputs?.author || req.worker_inputs?.reviewer) {
    return block("Author/reviewer assignments and inputs are only supported by reviewed_change.");
  }
  if (req.step_staff) {
    const steps = new Map(draft.steps.map((step) => [step.id, step]));
    for (const [stepId, staffId] of Object.entries(req.step_staff)) {
      const step = steps.get(stepId);
      if (!step?.enabled) return block(`Named employee targets disabled or unknown step '${stepId}'.`);
      step.staff_id = staffId;
    }
  }
  let stepInputs;
  try {
    stepInputs = await prepareBusinessStepInputs(scope.repoRoot, draft, req.worker_inputs?.steps);
  } catch (error) {
    return block(error instanceof Error ? error.message : String(error));
  }
  const plan = planDeliverableSeats(draft, engine.listReadonlyWorkflowStaffForWorkspace(scope.repoRoot, undefined, scope.teamId), stepInputs);
  if (!plan.draft || plan.errors.length) return { receipt: { ...publicPlan, status: "blocked", gaps: plan.errors } };
  return {
    receipt: { ...publicPlan, status: "ready", preview_id: hash([input, scope, preset.revision, plan.draft, plan.assignments, stepInputs, RULE_VERSION]),
      seats: Object.entries(plan.assignments).map(([step, seat]) => ({
        step, name: seat.name, backend: seat.backend,
        ...(stepInputs[step] ? { work_access: describeWorkerAccess(stepInputs[step]!) } : {}),
      })) },
    scope, schedule: null, seats: null, branch: null, headOid: null, draft: plan.draft, researchSeats: hash(plan.assignments),
    privateInputs: { worker_inputs: { steps: stepInputs } },
  };
}

function publicReceipt(engine: PolySwarmEngine, receipt: Receipt) {
  const { fingerprint: _fingerprint, owner, private_inputs: _privateInputs, ...result } = receipt;
  const interrupted = receipt.status === "starting" && !engine.db.listLiveInstanceIds().has(owner);
  const run = receipt.swarm_id && receipt.run_id && receipt.status === "started"
    ? getBusinessRun(engine, receipt.swarm_id, receipt.run_id) : null;
  return {
    ...result,
    ...(interrupted ? { status: "failed", error: "Launch was interrupted. Inspect the wave; no action was replayed." } : {}),
    ...(run ? { run_id: run.id, run_status: run.status, run_error: run.error,
      steps: run.steps.map((step) => ({ id: step.id, status: step.status, staff_name: step.staff_name })),
      ...(run.status === "completed" ? { output: run.steps.filter((s) => s.output && !s.stale).at(-1)?.output?.content.slice(0, 10000) } : {}),
    } : {}),
  };
}

export async function workflowRouteAction(engine: PolySwarmEngine, req: RouteRequest) {
  const chat = req.conversation_id;
  if (!chat) throw new TeamActionError(400, "Pass the current conversation_id.");
  if (req.op === "preview") return (await planRoute(engine, req, chat)).receipt;
  const key = receiptKey(chat, req.request_id);
  const existing = engine.db.getAppKv<Receipt>(key);
  if (req.op === "status") {
    if (!existing) throw new TeamActionError(404, "Workflow request not found in this conversation.");
    return publicReceipt(engine, existing);
  }
  const fingerprint = hash(req);
  const matchExisting = (prior: Receipt) => {
    if (prior.fingerprint !== fingerprint) throw new TeamActionError(409, "The request ID already belongs to a different launch.");
    return publicReceipt(engine, prior);
  };
  if (existing) return matchExisting(existing);

  const plan = await planRoute(engine, req, chat);
  const afterPlanning = engine.db.getAppKv<Receipt>(key);
  if (afterPlanning) return matchExisting(afterPlanning);
  if (!("scope" in plan) || !plan.scope) return plan.receipt;
  if (plan.receipt.preview_id !== req.preview_id) throw new TeamActionError(409, "The workflow, team, or eligible seats changed. Preview the request again.");
  const scope = plan.scope;
  const workflowId = plan.receipt.workflow_id;
  const presetRevision = plan.receipt.preset_revision;
  const lock = launchKey(scope, chat);
  const assertReady = () => {
    if (!scopeStillCurrent(engine, scope, chat) || hasInFlightWork(engine, scope.activeSwarmId)) {
      throw new TeamActionError(409, "The current wave changed or is running. Preview again.");
    }
    if (plan.headOid && currentHead(scope.repoRoot) !== plan.headOid) {
      throw new TeamActionError(409, "The workspace commit changed after preview. Preview again.");
    }
    const current = readTeamWorkflowPreset(engine.db, scope.teamId ?? "", workflowId);
    if (!current.enabled || current.revision !== presetRevision) throw new TeamActionError(409, "The workflow preset changed. Preview again.");
    if (plan.draft) {
      const candidate = planDeliverableSeats(plan.draft, engine.listReadonlyWorkflowStaffForWorkspace(scope.repoRoot, undefined, scope.teamId), plan.privateInputs?.worker_inputs?.steps);
      if (candidate.errors.length || hash(candidate.assignments) !== plan.researchSeats) {
        throw new TeamActionError(409, "A planned research seat changed. Preview again.");
      }
    }
  };
  const next = decideWorkflowRoute(req.request, req.intent).next_workflow_id;
  const saved: Receipt = {
    fingerprint, owner: engine.instanceId, request_id: req.request_id, swarm_id: null,
    preset_revision: presetRevision, workflow_version: WORKFLOW_VERSION, rule_version: RULE_VERSION,
    workflow_id: workflowId, reason: req.intent.reason, deliverable: req.intent.deliverable, status: "starting",
    ...(plan.privateInputs ? { private_inputs: plan.privateInputs } : {}),
    ...(next ? { next_workflow_id: next } : {}),
  };
  const raced = engine.db.transaction(() => {
    const previous = engine.db.getAppKv<Receipt>(key);
    if (previous) return previous;
    assertReady();
    const active = engine.db.getAppKv<{ key: string; owner: string }>(lock);
    if (active && engine.db.listLiveInstanceIds().has(active.owner)) {
      throw new TeamActionError(409, "Another workflow is being started for this team.");
    }
    engine.db.setAppKv(lock, { key, owner: engine.instanceId });
    engine.db.setAppKv(key, saved);
    return null;
  });
  if (raced) return matchExisting(raced);
  const record = (value: Receipt) => {
    engine.db.setAppKv(key, value);
    if (value.swarm_id) {
      const { workflow_id, status, reason, deliverable, error, next_workflow_id } = value;
      engine.db.setAppKv(workflowRouteWaveKey(value.swarm_id), { workflow_id, status, reason, deliverable, error, next_workflow_id } satisfies WorkflowRouteSummary);
    }
  };
  const onCreated = (swarm: SwarmRecord) => {
    if (plan.branch && swarm.base_branch !== plan.branch) throw new TeamActionError(409, "The Git branch changed. Preview again.");
    if (plan.headOid) {
      if (currentHead(scope.repoRoot) !== plan.headOid) throw new TeamActionError(409, "The workspace commit changed after preview. Preview again.");
    }
    record({ ...saved, swarm_id: swarm.id });
  };
  try {
    const internalId = `route-${hash([chat, req.request_id]).slice(0, 64)}`;
    let runId: string | undefined;
    if (plan.schedule) {
      const scheduled = await engine.dispatchStaffSchedule({ ...plan.schedule, request_id: internalId, preview: false },
        { repoRoot: scope.repoRoot, teamId: scope.teamId, conversationId: chat, title: req.title }, {
          beforeCreateInTx: assertReady, onCreatedInTx: onCreated, assertPlan(candidate) {
            if (hash(techPlanFingerprint(candidate)) !== hash(plan.seats)) throw new TeamActionError(409, "The writer or reviewer changed. Preview again.");
          },
        });
      if (scheduled.status !== "dispatched") throw new Error(scheduled.error ?? "The software workflow did not start.");
    } else if (plan.draft) {
      const draft = plan.draft;
      const swarm = await engine.createSwarm({
        title: req.title, repo_root: scope.repoRoot, team_id: scope.teamId, conversation_id: chat,
        skip_deliverable_seed: true, beforeCreateInTx: assertReady,
        onCreatedInTx: (created) => {
          onCreated(created);
          engine.db.setAppKv(deliverableTaskDraftKey(created.id), {
            draft, revision: 0, inherited_team_default_revision: presetRevision,
          });
        },
      });
      runId = startBusinessRun(engine, swarm.id, draft, internalId, 0, plan.privateInputs?.worker_inputs?.steps).id;
    }
    engine.db.transaction(() => record({ ...engine.db.getAppKv<Receipt>(key)!, status: "started", ...(runId ? { run_id: runId } : {}) }));
  } catch (error) {
    engine.db.transaction(() => record({ ...engine.db.getAppKv<Receipt>(key)!, status: "failed",
      error: error instanceof Error ? error.message : String(error) }));
  } finally {
    engine.db.transaction(() => {
      if (engine.db.getAppKv<{ key: string }>(lock)?.key === key) engine.db.deleteAppKv(lock);
    });
  }
  return publicReceipt(engine, engine.db.getAppKv<Receipt>(key)!);
}
