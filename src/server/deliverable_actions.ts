import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { PolySwarmEngine } from "../core/engine.js";
import { getBusinessRun, listBusinessSeats, startBusinessRun, reassignBusinessStep, returnBusinessStep, prepareBusinessStepInputs } from "../core/business_workflow.js";
import { WORKER_INPUTS } from "../core/worker_inputs.js";
import { deliverableTaskDraftKey, readTeamWorkflowPreset, saveTeamWorkflowPreset, seedDeliverableTaskDraft, TEAM_WORKFLOW_PRESET_IDS, type SavedDeliverableTaskDraft, type TeamWorkflowPresetId } from "../core/deliverable_defaults.js";
import { createBuiltinWorkflowDraft, DELIVERABLE_STAFF_ID_PATTERN, instantiateProjectTemplate, parseDeliverableDraft, toProjectWorkflowTemplate, validateDeliverableWorkflowConfig } from "../shared/deliverable_workflows.js";
import { TeamActionError } from "./team_actions.js";
import type { WorkflowRouteSummary } from "../shared/workflow_route.js";
import { workflowRouteWaveKey } from "../shared/workflow_route.js";

export const DELIVERABLE_REQUEST = z.object({
  op: z.enum(["get", "save_draft", "save_template", "apply_template", "start", "reassign", "return"]),
  swarm_id: z.string().trim().min(1),
  conversation_id: z.string().trim().min(1).optional(),
  expected_revision: z.number().int().nonnegative().optional(),
  draft: z.unknown().optional(),
  name: z.string().trim().min(1).max(80).optional(),
  template_id: z.string().uuid().optional(),
  request_id: z.string().trim().min(1).max(120).optional(),
  step_inputs: z.record(z.string().trim().min(1).max(80), WORKER_INPUTS).optional(),
  run_id: z.string().trim().min(1).optional(),
  run_revision: z.number().int().nonnegative().optional(),
  step_id: z.string().trim().min(1).max(80).optional(),
  staff_id: z.string().regex(DELIVERABLE_STAFF_ID_PATTERN).nullable().optional(),
  reason: z.string().trim().min(1).max(2000).optional(),
});
type Draft = ReturnType<typeof parseDeliverableDraft>;
type SavedTemplate = { id: string; name: string; config: ReturnType<typeof toProjectWorkflowTemplate> };
type SavedDraft = SavedDeliverableTaskDraft;
type Request = z.infer<typeof DELIVERABLE_REQUEST>;

export const TEAM_WORKFLOW_DEFAULT_REQUEST = z.strictObject({
  op: z.enum(["get", "save"]),
  team_id: z.string().trim().min(1),
  workflow_id: z.enum(TEAM_WORKFLOW_PRESET_IDS).optional(),
  expected_revision: z.number().int().nonnegative().optional(),
  enabled: z.boolean().optional(),
  draft: z.unknown().optional(),
});
type TeamWorkflowDefaultRequest = z.infer<typeof TEAM_WORKFLOW_DEFAULT_REQUEST>;

export function teamWorkflowDefaultAction(engine: PolySwarmEngine, req: TeamWorkflowDefaultRequest) {
  const team = engine.db.getTeam(req.team_id);
  if (!team) throw new TeamActionError(404, `Team '${req.team_id}' not found.`);
  const workflowId: TeamWorkflowPresetId = req.workflow_id ?? "business_decision";
  let value = readTeamWorkflowPreset(engine.db, team.id, workflowId);
  if (req.op === "save") {
    if (req.expected_revision === undefined) {
      throw new TeamActionError(400, "expected_revision is required when saving team workflow defaults.");
    }
    if (workflowId === "reviewed_change" && req.draft !== undefined) {
      throw new TeamActionError(400, "The reviewed_change preset has no deliverable-workflow draft; save only its enabled flag.");
    }
    try {
      value = engine.db.transaction(() => {
        const current = readTeamWorkflowPreset(engine.db, team.id, workflowId);
        if (current.revision !== req.expected_revision) {
          throw new TeamActionError(409, "Team workflow preset changed; reload before saving.");
        }
        return saveTeamWorkflowPreset(engine.db, team.id, workflowId, {
          expected_revision: req.expected_revision!,
          ...(req.enabled !== undefined ? { enabled: req.enabled } : {}),
          ...(req.draft !== undefined ? { draft: req.draft } : {}),
        });
      });
    } catch (error) {
      if (error instanceof TeamActionError) throw error;
      if (error instanceof TypeError) throw new TeamActionError(400, error.message);
      if (error instanceof Error && error.message.includes("preset changed")) {
        throw new TeamActionError(409, error.message);
      }
      throw error;
    }
  }

  const active = team.active_swarm_id ? engine.db.getSwarm(team.active_swarm_id) : null;
  const seats = active?.team_id === team.id ? listBusinessSeats(engine, active.id) : [];
  return {
    team_id: team.id,
    workflow_id: workflowId,
    draft: value.draft,
    revision: value.revision,
    enabled: value.enabled,
    seats,
  };
}

export async function deliverableAction(engine: PolySwarmEngine, req: Request) {
  if (req.step_inputs && req.op !== "start") throw new TeamActionError(400, "Private step inputs apply to one run at start, not to templates or a different assignee.");
  const db = engine.db;
  const swarm = db.getSwarm(req.swarm_id);
  if (!swarm) throw new TeamActionError(404, "Task not found");
  const route = db.getAppKv<WorkflowRouteSummary>(workflowRouteWaveKey(swarm.id));
  const projectKey = "deliverable_templates:" + path.resolve(swarm.repo_root);
  const draftKey = "deliverable_draft:" + swarm.id;
  const readDraft = (): SavedDraft => {
    const saved = db.getAppKv<SavedDraft>(draftKey);
    if (saved) return saved;
    if (!route) {
      const seeded = seedDeliverableTaskDraft(db, swarm);
      if (seeded) return seeded;
    } else if (route.workflow_id !== "reviewed_change" && swarm.team_id) {
      const preset = readTeamWorkflowPreset(db, swarm.team_id, route.workflow_id);
      if (preset.draft) {
        return {
          draft: { ...preset.draft, title: swarm.title.slice(0, 500), objective: "", audience: "", materials: [] },
          revision: 0,
          inherited_team_default_revision: preset.revision,
        };
      }
    }
    return {
      draft: createBuiltinWorkflowDraft("business_decision", swarm.title.slice(0, 500)),
      revision: 0,
    };
  };
  const templates = (): SavedTemplate[] => db.getAppKv<SavedTemplate[]>(projectKey) ?? [];
  const ensureWritable = () => {
    try { engine.assertSwarmWritable(swarm.id); }
    catch (err) { throw new TeamActionError(409, err instanceof Error ? err.message : "Task is read-only"); }
    if (swarm.team_id && db.getTeam(swarm.team_id)?.active_swarm_id !== swarm.id) throw new TeamActionError(409, "Historical task is read-only");
    if (req.conversation_id && db.getSessionBinding(req.conversation_id)?.active_swarm_id !== swarm.id) throw new TeamActionError(409, "Not the active task of this chat");
  };
  const current = () => {
    ensureWritable();
    if (route?.workflow_id === "reviewed_change") {
      throw new TeamActionError(409, "This task is routed to reviewed_change; use its code-change workflow instead of deliverable operations.");
    }
    if (route && route.status !== "started") {
      throw new TeamActionError(409, "The workflow route is not ready; inspect its route receipt before editing.");
    }
    const value = readDraft();
    if (route && value.draft.template_id !== route.workflow_id) {
      throw new TeamActionError(409, "The task draft does not match its routed workflow. Reload the task route before editing.");
    }
    if (req.expected_revision !== value.revision) throw new TeamActionError(409, "Draft changed; reload before editing");
    return value;
  };
  let startedRunId: string | undefined;
  if (req.op === "save_draft" || req.op === "save_template" || req.op === "apply_template") {
    db.transaction(() => {
      const { draft, revision } = current();
      if (req.op === "save_draft") {
        try {
          const parsed = parseDeliverableDraft(req.draft);
          db.setAppKv(draftKey, { draft: parsed, revision: revision + 1, inherited_team_default_revision: null });
        } catch (err) {
          if (!(err instanceof TypeError)) throw err;
          throw new TeamActionError(400, err.message);
        }
      } else if (req.op === "apply_template") {
        const selected = templates().find(t => t.id === req.template_id);
        if (!selected) throw new TeamActionError(404, "Project template not found");
        db.setAppKv(draftKey, { draft: instantiateProjectTemplate(selected.config), revision: revision + 1 });
      } else {
        if (!req.name) throw new TeamActionError(400, "Template name is required");
        const saved = templates();
        if (saved.some(t => t.name === req.name)) throw new TeamActionError(409, "A project template already has this name");
        if (saved.length >= 50) throw new TeamActionError(409, "Project template limit reached (50)");
        const config = toProjectWorkflowTemplate(draft, req.name);
        db.setAppKv(projectKey, [...saved, { id: randomUUID(), name: req.name, config }]);
      }
    });
  } else if (req.op !== "get") {
    const { draft, revision } = current();
    if (req.op === "start") {
      if (!req.request_id) throw new TeamActionError(400, "request_id is required to start");
      const blockers = validateDeliverableWorkflowConfig(draft);
      if (blockers.length) throw new TeamActionError(400, blockers.join(" "));
      if (req.step_inputs && req.expected_revision !== revision) throw new TeamActionError(409, "Draft changed; reload before attaching private evidence.");
      const stepInputs = await prepareBusinessStepInputs(swarm.repo_root, draft, req.step_inputs);
      startedRunId = startBusinessRun(engine, swarm.id, draft, req.request_id, revision, stepInputs).id;
    } else {
      if (!req.run_id || !req.step_id || req.run_revision === undefined) throw new TeamActionError(400, "Run, step and run revision are required");
      const run = getBusinessRun(engine, swarm.id);
      if (!run || run.id !== req.run_id || run.revision !== req.run_revision)
        throw new TeamActionError(409, "Workflow run changed; reload before editing");
      if (req.op === "return") {
        if (!req.reason) throw new TeamActionError(400, "A return reason is required");
        returnBusinessStep(engine, swarm.id, req.run_id, req.step_id, req.reason, req.run_revision);
      } else {
        if (req.staff_id === undefined) throw new TeamActionError(400, "Select a seat or automatic matching");
        reassignBusinessStep(engine, swarm.id, req.run_id, req.step_id, req.staff_id, req.run_revision);
      }
    }
  }
  return {
    ...readDraft(), templates: templates(),
    ...(route ? { route } : {}),
    ...(startedRunId ? { started_run_id: startedRunId } : {}),
    run: getBusinessRun(engine, swarm.id),
    seats: listBusinessSeats(engine, swarm.id),
  };
}
