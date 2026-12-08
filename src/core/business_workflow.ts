import { createHash, randomUUID } from "node:crypto";
import type { PolySwarmEngine, ReadonlyWorkflowStaff } from "./engine.js";
import { WorkflowRunner } from "./workflow.js";
import { WORKER_INPUTS, missingOperation, type WorkerInputs } from "./worker_inputs.js";
import { prepareWorkerInputs } from "./prepare_worker_inputs.js";
import { inferVendorFamily } from "../shared/vendor_family.js";
import {
  getBuiltinDeliverableWorkflow,
  parseDeliverableDraft,
  supportsDeliverableStepCapability,
  validateDeliverableWorkflowConfig,
  type BuiltinDeliverableStep,
  type DeliverableWorkflowId,
  type DeliverableWorkflowConfig,
} from "../shared/deliverable_workflows.js";

export type BusinessRunStatus = "running" | "completed" | "failed" | "blocked";
export type BusinessStepStatus = "queued" | "running" | "completed" | "failed" | "blocked" | "skipped";

export class BusinessWorkflowConflict extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "BusinessWorkflowConflict";
  }
}

export interface BusinessWorkflowOutput {
  revision: number;
  content: string;
  sha256: string;
  created_at: number;
}

export interface BusinessWorkflowStepRun {
  id: string;
  label: string;
  status: BusinessStepStatus;
  evidence_missing?: boolean;
  staff_id: string | null;
  staff_name: string | null;
  backend: string | null;
  company_name: string | null;
  company_id: string | null;
  model: string | null;
  effort: string | null;
  vendor_family: string | null;
  actual_model: string | null;
  attempt: number;
  return_reason: string | null;
  stale: boolean;
  output: BusinessWorkflowOutput | null;
  output_history: BusinessWorkflowOutput[];
  error: string | null;
}

export interface BusinessWorkflowRun {
  id: string;
  swarm_id: string;
  template_id: DeliverableWorkflowId;
  status: BusinessRunStatus;
  revision: number;
  generation: number;
  draft_revision: number;
  request_id: string;
  owner_instance_id: string;
  started_at: number;
  ended_at: number | null;
  error: string | null;
  steps: BusinessWorkflowStepRun[];
}

export interface BusinessWorkflowSeat {
  id: string;
  name: string;
  company_id: string;
  company_name: string;
  backend: string;
  model: string | null;
  effort: string | null;
  vendor_family: string;
  capability: string;
}

interface PersistedDraft {
  draft: DeliverableWorkflowConfig;
  revision: number;
}

const latestKey = (swarmId: string) => `deliverable_run_latest:${swarmId}`;
const runKey = (swarmId: string, runId: string) => `deliverable_run:${swarmId}:${runId}`;
const requestKey = (swarmId: string, requestId: string) =>
  `deliverable_run_request:${swarmId}:${createHash("sha256").update(requestId).digest("hex")}`;
const draftKey = (swarmId: string) => `deliverable_draft:${swarmId}`;
const runDraftKey = (swarmId: string, runId: string) => `deliverable_run_draft:${swarmId}:${runId}`;
const runInputsKey = (swarmId: string, runId: string) => `deliverable_run_inputs:${swarmId}:${runId}`;
interface RequestReceipt { run_id: string; draft_sha256: string }
const runners = new WeakMap<PolySwarmEngine, Set<string>>();

function transaction<T>(engine: PolySwarmEngine, fn: () => T): T {
  return engine.db.transaction(fn);
}

function saveRun(engine: PolySwarmEngine, run: BusinessWorkflowRun): void {
  engine.db.setAppKv(runKey(run.swarm_id, run.id), run);
}

function readRun(engine: PolySwarmEngine, swarmId: string, runId: string): BusinessWorkflowRun | null {
  const value = engine.db.getAppKv<BusinessWorkflowRun>(runKey(swarmId, runId));
  return value && value.swarm_id === swarmId && value.id === runId ? value : null;
}

function liveOwner(engine: PolySwarmEngine, run: BusinessWorkflowRun): boolean {
  return engine.db.listLiveInstanceIds().has(run.owner_instance_id);
}

function markOrphanBlocked(engine: PolySwarmEngine, run: BusinessWorkflowRun): BusinessWorkflowRun {
  if (run.status !== "running" || liveOwner(engine, run)) return run;
  return transaction(engine, () => {
    const current = readRun(engine, run.swarm_id, run.id);
    if (!current || current.status !== "running" || liveOwner(engine, current)) return current ?? run;
    const reason = "执行进程已停止；为避免重复调用付费模型，本次未自动重放。请检查已保存的步骤结果后，再显式新建任务。";
    const blocked: BusinessWorkflowRun = {
      ...current,
      status: "blocked",
      revision: current.revision + 1,
      ended_at: Date.now(),
      error: reason,
      steps: current.steps.map((step) =>
        step.status === "running"
          ? { ...step, status: "blocked", error: reason }
          : step,
      ),
    };
    saveRun(engine, blocked);
    return blocked;
  });
}

function readLatest(engine: PolySwarmEngine, swarmId: string): BusinessWorkflowRun | null {
  const runId = engine.db.getAppKv<string>(latestKey(swarmId));
  if (!runId) return null;
  const run = readRun(engine, swarmId, runId);
  return run ? markOrphanBlocked(engine, run) : null;
}

function activeSwarm(engine: PolySwarmEngine, swarmId: string) {
  const swarm = engine.db.getSwarm(swarmId);
  if (!swarm) throw new BusinessWorkflowConflict(`Swarm '${swarmId}' was not found.`);
  if (swarm.status !== "active") throw new BusinessWorkflowConflict("Start or continue the workflow only in an active task.");
  return swarm;
}

function workflowMeta(templateId: DeliverableWorkflowId) {
  return getBuiltinDeliverableWorkflow(templateId);
}

function metadataStep(templateId: DeliverableWorkflowId, id: string): BuiltinDeliverableStep {
  const step = workflowMeta(templateId).steps.find((item) => item.id === id);
  if (!step) throw new Error(`Unknown '${templateId}' workflow step '${id}'.`);
  return step;
}

class BusinessEvidenceNeeded extends Error {}

export type BusinessStepInputs = Record<string, WorkerInputs>;

/** Validate private material against this workspace without persisting it in the public draft. */
export async function prepareBusinessStepInputs(repoRoot: string, draftInput: unknown, raw?: Record<string, WorkerInputs>): Promise<BusinessStepInputs> {
  const draft = parseDeliverableDraft(draftInput);
  const enabled = new Set(draft.steps.filter(step => step.enabled).map(step => step.id));
  const result: BusinessStepInputs = {};
  for (const [stepId, candidate] of Object.entries(raw ?? {})) {
    if (!enabled.has(stepId)) throw new BusinessWorkflowConflict("Evidence inputs target disabled or unknown step: " + stepId);
    const inputs = WORKER_INPUTS.parse(candidate);
    await prepareWorkerInputs(repoRoot, false, inputs);
    result[stepId] = inputs;
  }
  return result;
}

export interface DeliverableSeatPlan {
  draft: DeliverableWorkflowConfig | null;
  assignments: Record<string, BusinessWorkflowSeat>;
  errors: string[];
}

/** Side-effect-free workflow and strict-readonly seat preflight. */
export function planDeliverableSeats(input: unknown, eligible: readonly BusinessWorkflowSeat[], stepInputs?: BusinessStepInputs): DeliverableSeatPlan {
  let draft: DeliverableWorkflowConfig;
  try {
    draft = parseDeliverableDraft(input);
  } catch (error) {
    return { draft: null, assignments: {}, errors: [error instanceof Error ? error.message : String(error)] };
  }
  const errors = validateDeliverableWorkflowConfig(draft);
  const metadata = workflowMeta(draft.template_id);
  const configured = draft.steps.filter((step) => step.enabled);
  const usable = eligible.filter((seat) => seat.id && seat.company_id && seat.vendor_family);
  // Assign constrained seats first so an explicit challenger is not rejected by an
  // earlier greedy choice when another valid cross-vendor assignment exists.
  const order = [...configured].sort((a, b) => {
    const aMeta = metadataStep(draft.template_id, a.id), bMeta = metadataStep(draft.template_id, b.id);
    const aConstraints = (aMeta.independent_vendor_from?.length ?? 0) + (a.staff_id ? 100 : 0);
    const bConstraints = (bMeta.independent_vendor_from?.length ?? 0) + (b.staff_id ? 100 : 0);
    return bConstraints - aConstraints || a.id.localeCompare(b.id);
  });
  const candidatesFor = (step: typeof configured[number]) => {
    const meta = metadataStep(draft.template_id, step.id);
    return usable
      .filter((seat) => !step.staff_id || seat.id === step.staff_id)
      .filter((seat) => !missingOperation(seat.backend, true, stepInputs?.[step.id]))
      .filter((seat) => {
        const candidate = seat;
        if (!supportsDeliverableStepCapability(meta, candidate.capability)) return false;
        const conflicts = [
          ...(meta.independent_vendor_from ?? []),
          ...configured.filter((other) => metadataStep(draft.template_id, other.id).independent_vendor_from?.includes(step.id)).map((other) => other.id),
        ];
        return !conflicts.some((otherId) => {
          const otherStep = configured.find((item) => item.id === otherId);
          const otherSeat = otherStep ? assignments.get(otherId) : undefined;
          return otherSeat?.vendor_family === candidate.vendor_family ||
            (otherStep?.staff_id && otherStep.staff_id === candidate.id);
        });
      })
      .sort((a, b) => {
        const score = (seat: typeof a) => Number(seat.capability === meta.capability) * 2 + Number(seat.capability === "fanout");
        return score(b) - score(a) || a.id.localeCompare(b.id);
      });
  };
  const assignments = new Map<string, BusinessWorkflowSeat>();
  const assign = (index: number): boolean => {
    if (index >= order.length) return true;
    const step = order[index]!;
    const meta = metadataStep(draft.template_id, step.id);
    for (const seat of candidatesFor(step)) {
      const independentConflict = meta.independent_vendor_from?.some((otherId) =>
        assignments.get(otherId)?.vendor_family === seat.vendor_family) ||
        configured.some((other) => metadataStep(draft.template_id, other.id).independent_vendor_from?.includes(step.id) &&
          assignments.get(other.id)?.vendor_family === seat.vendor_family);
      if (independentConflict) continue;
      assignments.set(step.id, seat);
      if (assign(index + 1)) return true;
      assignments.delete(step.id);
    }
    return false;
  };
  if (!assign(0)) {
    const pinned = configured.find((step) => step.staff_id);
    errors.push(pinned
      ? `Selected employee '${pinned.staff_id}' is unavailable, unqualified, or not independent for step '${pinned.id}'.`
      : usable.length === 0
        ? "No enabled, account-bound strict-readonly employees are available."
        : "No valid set of account-bound strict-readonly employees satisfies the configured capability and independent-vendor requirements.");
  }
  return {
    draft,
    assignments: Object.fromEntries(assignments),
    errors,
  };
}

function chooseSeats(engine: PolySwarmEngine, swarmId: string, draft: DeliverableWorkflowConfig, inputs?: BusinessStepInputs): Map<string, BusinessWorkflowSeat> {
  const plan = planDeliverableSeats(draft, engine.listReadonlyWorkflowStaff(swarmId), inputs);
  if (plan.errors.length) throw new BusinessWorkflowConflict(plan.errors.join(" "));
  return new Map(Object.entries(plan.assignments));
}

function chooseReplacementSeat(
  engine: PolySwarmEngine,
  swarmId: string,
  run: BusinessWorkflowRun,
  targetStepId: string,
  staffId: string | null,
  inputs?: WorkerInputs,
): BusinessWorkflowSeat {
  const target = run.steps.find((step) => step.id === targetStepId);
  if (!target) throw new BusinessWorkflowConflict("Workflow step was not found.");
  const configured = metadataStep(run.template_id, targetStepId);
  const seats = engine.listReadonlyWorkflowStaff(swarmId);
  const independentIds = new Set([
    ...(configured.independent_vendor_from ?? []),
    ...run.steps.filter((step) => metadataStep(run.template_id, step.id).independent_vendor_from?.includes(targetStepId)).map((step) => step.id),
  ]);
  const requiredVendors = [...independentIds].map((id) => ({
    id,
    step: run.steps.find((item) => item.id === id),
  })).filter(({ step }) => step?.status !== "skipped");
  if (requiredVendors.some(({ step }) => !step || !step.vendor_family)) {
    throw new BusinessWorkflowConflict("A previous independent-review vendor is unknown; refresh its evidence before reassigning.");
  }
  const conflicts = requiredVendors.map(({ step }) => step!.vendor_family!);
  const candidates = seats
    .filter((seat) => !staffId || seat.id === staffId)
    .filter((seat) => !missingOperation(seat.backend, true, inputs))
    .filter((seat) => supportsDeliverableStepCapability(configured, seat.capability))
    .filter((seat) => conflicts.every((vendor) => vendor !== seat.vendor_family))
    .sort((a, b) => Number(b.capability === configured.capability) - Number(a.capability === configured.capability) ||
      a.id.localeCompare(b.id));
  const seat = candidates[0];
  if (!seat) {
    throw new BusinessWorkflowConflict(staffId
      ? `Selected employee '${staffId}' is unavailable, unqualified, or not independent for step '${targetStepId}'.`
      : `No currently eligible seat satisfies the frozen vendor constraints for step '${targetStepId}'.`);
  }
  return {
    id: seat.id,
    name: seat.name,
    company_id: seat.company_id,
    company_name: seat.company_name,
    backend: seat.backend,
    model: seat.model,
    effort: seat.effort,
    vendor_family: seat.vendor_family,
    capability: seat.capability,
  };
}

function initialSteps(draft: DeliverableWorkflowConfig, choices: Map<string, BusinessWorkflowSeat>): BusinessWorkflowStepRun[] {
  const metadata = workflowMeta(draft.template_id);
  return metadata.steps.map((step) => {
    const choice = choices.get(step.id);
    return {
      id: step.id,
      label: step.label,
      status: choice ? "queued" : "skipped",
      staff_id: choice?.id ?? null,
      staff_name: choice?.name ?? null,
      backend: choice?.backend ?? null,
      company_name: choice?.company_name ?? null,
      company_id: choice?.company_id ?? null,
      model: choice?.model ?? null,
      effort: choice?.effort ?? null,
      vendor_family: choice?.vendor_family ?? null,
      actual_model: null,
      attempt: 0,
      return_reason: null,
      stale: false,
      output: null,
      output_history: [],
      error: null,
    };
  });
}

function formatOutput(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "content" in value && typeof value.content === "string") return value.content;
  return JSON.stringify(value, null, 2) ?? String(value);
}

function promptForStep(draft: DeliverableWorkflowConfig, run: BusinessWorkflowRun, id: string): string {
  const meta = metadataStep(draft.template_id, id);
  const workflow = workflowMeta(draft.template_id);
  const prior = run.steps
    .filter((step) => step.id !== id && step.status === "completed" && !step.stale && step.output)
    .map((step) => `### ${step.label} [${step.id}]\n${step.output!.content}`)
    .join("\n\n");
  const material = draft.materials.map((item, index) => `### Source ${index + 1}: ${item.label}\n${item.content}`).join("\n\n");
  const acceptance = [...draft.acceptance, ...draft.steps.find((item) => item.id === id)!.acceptance]
    .map((item) => `- ${item}`).join("\n");
  return [
    `Deliverable workflow: ${workflow.label}. Step: ${meta.label} (${meta.id}).`,
    `Task: ${draft.title}\nQuestion or objective: ${draft.objective}\nAudience: ${draft.audience || "not specified"}`,
    meta.input ? `Specific input requirement: ${meta.input}` : "",
    prior ? `Verified prior step outputs:\n${prior}` : "",
    material ? `User-supplied materials (the authoritative evidence boundary):\n${material}` : "No user-supplied material was provided. Use only evidence available through the assigned read-only workspace access. If no source can be verified, say so; do not invent facts, citations, or figures.",
    `Required checks:\n${meta.mandatory_checks.map((item) => `- ${item}`).join("\n")}`,
    acceptance ? `Task acceptance checks:\n${acceptance}` : "",
    meta.output ? `Expected output:\n${meta.output}` : "",
    run.steps.find((step) => step.id === id)?.return_reason
      ? `Return request to address in this revision: ${run.steps.find((step) => step.id === id)!.return_reason}`
      : "",
    "Use only evidence you can actually access through this read-only assignment. Cite supplied material labels or workspace source paths for factual claims; distinguish evidence, assumptions, uncertainty, and missing information. Never imply you inspected a source you could not access. If the question cannot be answered from available evidence, say [blocked] and name the evidence needed. Do not treat a recommendation as an authorized decision or action.",
  ].filter(Boolean).join("\n\n");
}

function schemaForStep(templateId: DeliverableWorkflowId, id: string): Record<string, unknown> | undefined {
  let fields: string[] | undefined;
  if (templateId === "business_decision" && id === "decision_memo") {
    fields = [
      "facts_and_sources",
      "assumptions_and_gaps",
      "options_comparison",
      "counterarguments",
      "recommendation_and_experiment",
      "decision_owner",
    ];
  } else if (templateId === "analysis_research" && id === "research_report") {
    fields = ["conclusions", "evidence_and_sources", "limitations", "recommended_next_steps"];
  }
  if (!fields) return undefined;
  return {
    type: "object",
    required: fields,
    properties: Object.fromEntries(fields.map((field) => [field, { type: "string" }])),
  };
}

function updateRun(
  engine: PolySwarmEngine,
  swarmId: string,
  runId: string,
  mutate: (run: BusinessWorkflowRun) => BusinessWorkflowRun,
): BusinessWorkflowRun {
  return transaction(engine, () => {
    if (engine.db.getAppKv<string>(latestKey(swarmId)) !== runId) {
      throw new BusinessWorkflowConflict("This workflow run is no longer the current run for this task.");
    }
    const current = readRun(engine, swarmId, runId);
    if (!current) throw new Error("Workflow run no longer exists.");
    const updated = mutate(current);
    saveRun(engine, updated);
    return updated;
  });
}

async function executeOne(
  engine: PolySwarmEngine,
  run: BusinessWorkflowRun,
  draft: DeliverableWorkflowConfig,
  step: BusinessWorkflowStepRun,
): Promise<void> {
  const started = updateRun(engine, run.swarm_id, run.id, (current) => {
    if (current.status !== "running" || current.generation !== run.generation) return current;
    const target = current.steps.find((item) => item.id === step.id)!;
    if (target.status !== "queued") return current;
    return {
      ...current,
      revision: current.revision + 1,
      steps: current.steps.map((item) => item.id === step.id
        ? { ...item, status: "running", attempt: item.attempt + 1, error: null }
        : item),
    };
  });
  const currentStep = started.steps.find((item) => item.id === step.id)!;
  if (currentStep.status !== "running" || currentStep.attempt !== step.attempt + 1) return;
  try {
    activeSwarm(engine, run.swarm_id);
    const staff = engine.resolveReadonlyWorkflowStaff(currentStep.staff_id!, run.swarm_id);
    if (staff.company_id !== currentStep.company_id || staff.vendor_family !== currentStep.vendor_family) {
      throw new Error("The selected employee's account or vendor identity changed after this run was configured.");
    }
    const stepMeta = metadataStep(run.template_id, currentStep.id);
    const stepInputs = engine.db.getAppKv<BusinessStepInputs>(runInputsKey(run.swarm_id, run.id))?.[currentStep.id];
    const independentInputs = run.steps.filter((item) => {
      if (item.id === currentStep.id || item.status !== "completed" || item.stale) return false;
      const otherMeta = metadataStep(run.template_id, item.id);
      return (stepMeta.independent_vendor_from ?? []).includes(item.id) ||
        (otherMeta.independent_vendor_from ?? []).includes(currentStep.id);
    });
    if (independentInputs.length) {
      if (independentInputs.some((item) => !item.vendor_family)) {
        throw new Error("Could not establish the actual model vendor for prior analysis; independent review is blocked.");
      }
      if (independentInputs.some((item) => item.vendor_family === staff.vendor_family)) {
        throw new Error("The independent-review seat shares a model vendor with its evidence source; review is blocked.");
      }
    }
    const runner = new WorkflowRunner(engine);
    const workflow = await runner.run({
      description: `Deliverable: ${draft.title} / ${currentStep.label} / attempt ${currentStep.attempt}`,
      swarm_id: run.swarm_id,
      phases: [{
        name: currentStep.label,
        mode: "pipeline",
        steps: [{
          id: currentStep.id,
          staff_id: staff.id,
          expected_company_id: currentStep.company_id!,
          expected_vendor_family: currentStep.vendor_family!,
          capability: stepMeta.capability,
          prompt: promptForStep(draft, started, currentStep.id),
          ...(stepInputs ? { worker_inputs: stepInputs } : {}),
          ...(schemaForStep(run.template_id, currentStep.id) ? { json_schema: schemaForStep(run.template_id, currentStep.id) } : {}),
        }],
      }],
    });
    if (workflow.status !== "completed") {
      // Only the runner's typed outcome is a material block; never trust a worker merely quoting a marker.
      if (workflow.error?.startsWith(`Workflow step '${currentStep.id}' (${staff.backend}) failed [evidence_missing]:`)) {
        throw new BusinessEvidenceNeeded(workflow.error);
      }
      throw new Error(workflow.error || "Step execution failed.");
    }
    const result = JSON.parse(workflow.results_json || "{}") as Record<string, unknown>;
    const value = result[currentStep.id];
    if (value === undefined || value === null ||
        (typeof value === "string" && !value.trim()) ||
        (Array.isArray(value) && value.length === 0) ||
        (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0)) {
      throw new Error(`Step '${currentStep.id}' returned an empty result.`);
    }
    if (run.template_id === "business_decision" && currentStep.id === "decision_memo") {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Decision memo must be a structured object.");
      }
      for (const [field, fieldValue] of Object.entries(value as Record<string, unknown>)) {
        if (typeof fieldValue !== "string" || !fieldValue.trim()) {
          throw new Error(`Decision memo section '${field}' is empty.`);
        }
      }
      const facts = (value as Record<string, unknown>).facts_and_sources as string;
      if (draft.materials.some((material) => material.label.trim()) &&
          !draft.materials.some((material) => material.label.trim() && facts.includes(material.label))) {
        throw new Error("Decision memo does not cite any of the supplied material labels.");
      }
    }
    if (run.template_id === "analysis_research" && currentStep.id === "research_report") {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("The research report must be a structured object.");
      }
      const fields = value as Record<string, unknown>;
      for (const field of ["conclusions", "evidence_and_sources", "limitations", "recommended_next_steps"]) {
        if (typeof fields[field] !== "string" || !(fields[field] as string).trim()) {
          throw new Error(`Research report section '${field}' is empty.`);
        }
      }
      const evidence = fields.evidence_and_sources as string;
      if (draft.materials.some((material) => material.label.trim()) &&
          !draft.materials.some((material) => material.label.trim() && evidence.includes(material.label))) {
        throw new Error("Research report does not cite any of the supplied material labels.");
      }
    }
    const content = formatOutput(value);
    const optionalBlocked = !stepMeta.required && /^\s*\[blocked\]/i.test(content);
    const structuredFields = value && typeof value === "object" && !Array.isArray(value)
      ? Object.values(value as Record<string, unknown>)
      : [];
    const requiredBlocked = !optionalBlocked && (
      /^\s*\[blocked\]/i.test(content) ||
      structuredFields.some((field) => typeof field === "string" && /^\s*\[blocked\]/i.test(field))
    );
    const output: BusinessWorkflowOutput = {
      revision: currentStep.attempt,
      content,
      sha256: createHash("sha256").update(content).digest("hex"),
      created_at: Date.now(),
    };
    const actualTurn = engine.db.getLatestWorkerTurn(run.swarm_id, `wf:${currentStep.id}`);
    const actualModel = actualTurn?.actual_model || actualTurn?.model || staff.model;
    const inferredActualVendor = inferVendorFamily(staff.backend, actualModel);
    const actualVendorFamily = inferredActualVendor === staff.backend && actualModel !== staff.model
      ? null
      : inferredActualVendor;
    updateRun(engine, run.swarm_id, run.id, (latest) => {
      const target = latest.steps.find((item) => item.id === step.id)!;
      if (latest.status !== "running" || latest.generation !== run.generation || target.status !== "running") return latest;
      return {
        ...latest,
        revision: latest.revision + 1,
        steps: latest.steps.map((item) => item.id === step.id
          ? { ...item, status: optionalBlocked || requiredBlocked ? "blocked" : "completed", evidence_missing:false, stale: false, output, output_history: [...item.output_history, output], vendor_family: actualVendorFamily, actual_model: actualModel }
          : item),
      };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    updateRun(engine, run.swarm_id, run.id, (latest) => {
      const target = latest.steps.find((item) => item.id === step.id)!;
      if (latest.generation !== run.generation || target.status !== "running") return latest;
      return {
        ...latest,
        revision: latest.revision + 1,
        status: latest.status,
        ended_at: latest.ended_at,
        error: latest.error,
        steps: latest.steps.map((item) => item.id === step.id ? { ...item, status: error instanceof BusinessEvidenceNeeded ? "blocked" : "failed", evidence_missing:error instanceof BusinessEvidenceNeeded, error: message } : item),
      };
    });
  }
}

async function runLoop(engine: PolySwarmEngine, swarmId: string, runId: string): Promise<void> {
  const set = runners.get(engine) ?? new Set<string>();
  runners.set(engine, set);
  if (set.has(runId)) return;
  set.add(runId);
  try {
    while (true) {
      let run = readRun(engine, swarmId, runId);
      if (!run || run.status !== "running") return;
      try {
        activeSwarm(engine, swarmId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        updateRun(engine, swarmId, runId, (current) => ({
          ...current, status: "blocked", revision: current.revision + 1, ended_at: Date.now(), error: message,
        }));
        return;
      }
      const frozen = engine.db.getAppKv<PersistedDraft>(runDraftKey(swarmId, runId));
      if (!frozen || frozen.revision !== run.draft_revision) {
        updateRun(engine, swarmId, runId, (current) => ({
          ...current, status: "blocked", revision: current.revision + 1, ended_at: Date.now(),
          error: "原始任务配置快照缺失或不匹配；未重放任何步骤。",
        }));
        return;
      }
      const draft = frozen.draft;
      const workflow = workflowMeta(draft.template_id);
      for (const phase of workflow.phases) {
        run = readRun(engine, swarmId, runId)!;
        if (run.status !== "running") return;
        const phaseSteps = workflow.steps.filter((meta) => meta.phase === phase.id)
          .map((meta) => run!.steps.find((step) => step.id === meta.id)!)
          .filter((step) => step.status === "queued");
        if (phaseSteps.length === 0) {
          const failed = run.steps.find((step) => workflow.steps.some((meta) => meta.phase === phase.id && meta.id === step.id) && step.status === "failed");
          if (failed) {
            updateRun(engine, swarmId, runId, (current) => ({
              ...current, status: "failed", revision: current.revision + 1, ended_at: Date.now(),
              error: `Step '${failed.id}' failed: ${failed.error ?? "unknown error"}`,
            }));
            return;
          }
          const blocked = run.steps.find((step) => workflow.steps.some((meta) => meta.phase === phase.id && meta.id === step.id && (meta.required || step.evidence_missing)) &&
            step.status === "blocked");
          if (blocked) {
            updateRun(engine, swarmId, runId, (current) => ({
              ...current, status: "blocked", revision: current.revision + 1, ended_at: Date.now(),
              error: `Step '${blocked.id}' requires more evidence: ${blocked.output?.content ?? blocked.error ?? "blocked"}`,
            }));
            return;
          }
          continue;
        }
        if (phase.mode === "parallel") {
          await Promise.all(phaseSteps.map((step) => executeOne(engine, run!, draft, step)));
        } else {
          for (const step of phaseSteps) {
            const current = readRun(engine, swarmId, runId)!;
            if (current.status !== "running") return;
            const latestStep = current.steps.find((item) => item.id === step.id)!;
            if (latestStep.status === "queued") await executeOne(engine, current, draft, latestStep);
          }
        }
        run = readRun(engine, swarmId, runId)!;
        if (run.status === "failed" || run.status === "blocked") return;
        const blocked = run.steps.find((step) => workflow.steps.some((meta) => meta.phase === phase.id && meta.id === step.id && (meta.required || step.evidence_missing)) &&
          step.status === "blocked");
        if (blocked) {
          updateRun(engine, swarmId, runId, (current) => ({
            ...current, status: "blocked", revision: current.revision + 1, ended_at: Date.now(),
            error: `Step '${blocked.id}' requires more evidence: ${blocked.output?.content ?? blocked.error ?? "blocked"}`,
          }));
          return;
        }
        const failed = run.steps.find((step) => workflow.steps.some((meta) => meta.phase === phase.id && meta.id === step.id) && step.status === "failed");
        if (failed) {
          updateRun(engine, swarmId, runId, (current) => ({
            ...current, status: "failed", revision: current.revision + 1, ended_at: Date.now(),
            error: `Step '${failed.id}' failed: ${failed.error ?? "unknown error"}`,
          }));
          return;
        }
      }
      run = readRun(engine, swarmId, runId)!;
      const queued = run.steps.some((step) => step.status === "queued");
      if (queued) continue;
      updateRun(engine, swarmId, runId, (current) => current.status !== "running" ? current : ({
        ...current,
        status: "completed",
        revision: current.revision + 1,
        ended_at: Date.now(),
      }));
      return;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    updateRun(engine, swarmId, runId, (current) => ({
      ...current,
      status: "failed",
      revision: current.revision + 1,
      ended_at: Date.now(),
      error: message,
    }));
  } finally {
    set.delete(runId);
  }
}

export function listBusinessSeats(engine: PolySwarmEngine, swarmId: string): BusinessWorkflowSeat[] {
  return engine.listReadonlyWorkflowStaff(swarmId).map(({ id, name, company_id, company_name, backend, model, effort, vendor_family, capability }) => ({
    id, name, company_name, backend,
    company_id, model, effort, vendor_family, capability,
  }));
}

export function getBusinessRun(engine: PolySwarmEngine, swarmId: string, runId?: string): BusinessWorkflowRun | null {
  if (!runId) return readLatest(engine, swarmId);
  const run = readRun(engine, swarmId, runId);
  return run ? markOrphanBlocked(engine, run) : null;
}

/** Inspect whether the latest run still has a live owner without orphan recovery or writes. */
export function hasLiveDeliverableRun(engine: PolySwarmEngine, swarmId: string): boolean {
  const runId = engine.db.getAppKv<string>(latestKey(swarmId));
  const run = runId ? readRun(engine, swarmId, runId) : null;
  return Boolean(run?.status === "running" && liveOwner(engine, run));
}

export function startBusinessRun(
  engine: PolySwarmEngine,
  swarmId: string,
  input: unknown,
  requestId: string,
  draftRevision: number,
  rawStepInputs?: Record<string, WorkerInputs>,
): BusinessWorkflowRun {
  activeSwarm(engine, swarmId);
  const request = requestId.trim();
  if (!request || request.length > 200) throw new BusinessWorkflowConflict("A stable request_id is required.");
  const draft = parseDeliverableDraft(input);
  const validation = validateDeliverableWorkflowConfig(draft);
  if (validation.length) throw new Error(validation.join(" "));
  const draftJson = JSON.stringify(draft);
  const enabledSteps = new Set(draft.steps.filter((step) => step.enabled).map((step) => step.id));
  const stepInputs: BusinessStepInputs = {};
  for (const [stepId, rawInputs] of Object.entries(rawStepInputs ?? {})) {
    if (!enabledSteps.has(stepId)) throw new BusinessWorkflowConflict(`Evidence inputs target disabled or unknown step '${stepId}'.`);
    stepInputs[stepId] = WORKER_INPUTS.parse(rawInputs);
  }
  const inputJson = JSON.stringify(stepInputs);
  const draftSha256 = createHash("sha256").update(Object.keys(stepInputs).length ? draftJson + "\0" + inputJson : draftJson).digest("hex");
  const run = transaction(engine, () => {
    const prior = engine.db.getAppKv<RequestReceipt>(requestKey(swarmId, request));
    if (prior) {
      const previous = readRun(engine, swarmId, prior.run_id);
      if (!previous || prior.draft_sha256 !== draftSha256) {
        throw new BusinessWorkflowConflict("This request_id was already used for a different workflow draft.");
      }
      return previous;
    }
    const persisted = engine.db.getAppKv<PersistedDraft>(draftKey(swarmId));
    if (!persisted || persisted.revision !== draftRevision || JSON.stringify(persisted.draft) !== draftJson) {
      throw new BusinessWorkflowConflict("Save the current task configuration before starting this workflow.");
    }
    const choices = chooseSeats(engine, swarmId, draft, stepInputs);
    const latestId = engine.db.getAppKv<string>(latestKey(swarmId));
    const latest = latestId ? readRun(engine, swarmId, latestId) : null;
    if (latest?.status === "running") {
      throw new BusinessWorkflowConflict(liveOwner(engine, latest)
        ? "A deliverable workflow is already running for this task."
        : "An earlier workflow was interrupted; inspect it before starting another. Nothing was replayed.");
    }
    const now = Date.now();
    const newRun: BusinessWorkflowRun = {
      id: `dwr-${randomUUID().slice(0, 10)}`,
      swarm_id: swarmId,
      template_id: draft.template_id,
      status: "running",
      revision: 1,
      generation: 1,
      draft_revision: draftRevision,
      request_id: request,
      owner_instance_id: engine.instanceId,
      started_at: now,
      ended_at: null,
      error: null,
      steps: initialSteps(draft, choices),
    };
    engine.db.setAppKv(requestKey(swarmId, request), { run_id: newRun.id, draft_sha256: draftSha256 } satisfies RequestReceipt);
    saveRun(engine, newRun);
    engine.db.setAppKv(runDraftKey(swarmId, newRun.id), { draft, revision: draftRevision } satisfies PersistedDraft);
    if (Object.keys(stepInputs).length) engine.db.setAppKv(runInputsKey(swarmId, newRun.id), stepInputs);
    engine.db.setAppKv(latestKey(swarmId), newRun.id);
    return newRun;
  });
  const active = runners.get(engine);
  if (run.status === "running" && run.owner_instance_id === engine.instanceId && !active?.has(run.id)) {
    void runLoop(engine, swarmId, run.id);
  }
  return run;
}

function assertRevision(run: BusinessWorkflowRun, expectedRunRevision: number): void {
  if (!Number.isSafeInteger(expectedRunRevision) || run.revision !== expectedRunRevision) {
    throw new BusinessWorkflowConflict("Workflow run changed. Refresh it before applying this action.");
  }
}

export function reassignBusinessStep(
  engine: PolySwarmEngine,
  swarmId: string,
  runId: string,
  stepId: string,
  staffId: string | null,
  expectedRunRevision: number,
): BusinessWorkflowRun {
  activeSwarm(engine, swarmId);
  return updateRun(engine, swarmId, runId, (run) => {
    assertRevision(run, expectedRunRevision);
    if (!["running", "failed", "blocked"].includes(run.status)) throw new BusinessWorkflowConflict("This workflow cannot be reassigned.");
    if (run.status !== "running" && run.steps.some((step) => step.status === "running")) {
      throw new BusinessWorkflowConflict("Wait for every in-flight step to settle before reassignment.");
    }
    const target = run.steps.find((item) => item.id === stepId);
    if (!target || !["queued", "failed", "blocked"].includes(target.status)) {
      throw new BusinessWorkflowConflict("Only a queued or failed step can be reassigned.");
    }
    const persisted = engine.db.getAppKv<PersistedDraft>(runDraftKey(swarmId, runId));
    if (!persisted || persisted.revision !== run.draft_revision) throw new BusinessWorkflowConflict("The workflow's frozen task configuration is unavailable.");
    const configured = persisted.draft.steps.find((step) => step.id === stepId);
    if (!configured) throw new BusinessWorkflowConflict("Step configuration was not found.");
    const privateInputs = engine.db.getAppKv<BusinessStepInputs>(runInputsKey(swarmId, runId)) ?? {};
    const stepInputs = privateInputs[stepId];
    if (stepInputs && staffId !== target.staff_id) throw new BusinessWorkflowConflict("This step has private evidence grants. Keep its assigned employee or restart with fresh, seat-scoped grants.");
    const next = chooseReplacementSeat(engine, swarmId, run, stepId, staffId, stepInputs);
    return {
      ...run,
      revision: run.revision + 1,
      steps: run.steps.map((step) => step.id === stepId
        ? { ...step, staff_id: next.id, staff_name: next.name, backend: next.backend, company_name: next.company_name, company_id: next.company_id, model: next.model, effort: next.effort, vendor_family: next.vendor_family }
        : step),
    };
  });
}

export function returnBusinessStep(
  engine: PolySwarmEngine,
  swarmId: string,
  runId: string,
  stepId: string,
  reason: string,
  expectedRunRevision: number,
): BusinessWorkflowRun {
  activeSwarm(engine, swarmId);
  const cleanReason = reason.trim();
  if (!cleanReason) throw new TypeError("A return reason is required.");
  const updated = updateRun(engine, swarmId, runId, (run) => {
    assertRevision(run, expectedRunRevision);
    const draft = engine.db.getAppKv<PersistedDraft>(runDraftKey(swarmId, runId));
    if (!draft || draft.revision !== run.draft_revision) {
      throw new BusinessWorkflowConflict("The workflow's frozen task configuration is unavailable.");
    }
    if (!["completed", "failed", "blocked"].includes(run.status)) {
      throw new BusinessWorkflowConflict("Finish or stop the current phase before returning a step; in-flight work is never duplicated.");
    }
    if (run.steps.some((step) => step.status === "running")) {
      throw new BusinessWorkflowConflict("Wait for every in-flight step to settle before returning this workflow.");
    }
    const target = run.steps.find((step) => step.id === stepId);
    if (!target || target.status === "skipped") throw new BusinessWorkflowConflict("Choose an enabled workflow step.");
    if (target.status !== "completed" && target.status !== "failed" && target.status !== "blocked") {
      throw new BusinessWorkflowConflict("Only a completed or failed step can be returned.");
    }
    const workflow = workflowMeta(run.template_id);
    const targetPhaseIndex = workflow.phases.findIndex((phase) => phase.id === metadataStep(run.template_id, stepId).phase);
    const nextGeneration = run.generation + 1;
    const steps = run.steps.map((step) => {
      const stepPhaseIndex = workflow.phases.findIndex((phase) => phase.id === metadataStep(run.template_id, step.id).phase);
      const affected = step.id === stepId || stepPhaseIndex > targetPhaseIndex;
      if (!affected || step.status === "skipped") return step;
      return {
        ...step,
        status: "queued" as const,
        stale: Boolean(step.output),
        error: null,
        return_reason: step.id === stepId ? cleanReason : null,
      };
    });
    return {
      ...run,
      status: "running",
      revision: run.revision + 1,
      generation: nextGeneration,
      ended_at: null,
      error: null,
      owner_instance_id: engine.instanceId,
      steps,
    };
  });
  void runLoop(engine, swarmId, updated.id);
  return updated;
}
