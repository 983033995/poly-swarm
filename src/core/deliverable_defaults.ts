import type { PolySwarmDB } from "./db.js";
import type { SwarmRecord } from "../shared/types.js";
import {
  createBuiltinWorkflowDraft,
  instantiateProjectTemplate,
  toProjectWorkflowTemplate,
  type DeliverableWorkflowId,
  type DeliverableWorkflowConfig,
  type ProjectDeliverableWorkflowTemplate,
} from "../shared/deliverable_workflows.js";

export interface SavedDeliverableTaskDraft {
  draft: DeliverableWorkflowConfig;
  revision: number;
  inherited_team_default_revision?: number | null;
}

export interface TeamDeliverableWorkflowDefault {
  template: ProjectDeliverableWorkflowTemplate;
  revision: number;
}

export const TEAM_WORKFLOW_PRESET_IDS = [
  "business_decision",
  "article_writing",
  "short_video_plan",
  "analysis_research",
  "reviewed_change",
] as const;

export type TeamWorkflowPresetId = (typeof TEAM_WORKFLOW_PRESET_IDS)[number];

interface SavedTeamWorkflowPreset {
  template: ProjectDeliverableWorkflowTemplate | null;
  revision: number;
  enabled: boolean;
}

export interface ReadTeamWorkflowPreset {
  draft: DeliverableWorkflowConfig | null;
  revision: number;
  enabled: boolean;
}

export const teamWorkflowDefaultKey = (teamId: string): string =>
  `team_workflow_default:${teamId}`;

export const teamWorkflowPresetKey = (teamId: string, workflowId: TeamWorkflowPresetId): string =>
  `team_workflow_preset:${teamId}:${workflowId}`;

export const deliverableTaskDraftKey = (swarmId: string): string =>
  `deliverable_draft:${swarmId}`;

export function defaultTeamWorkflowDefault(): TeamDeliverableWorkflowDefault {
  return {
    template: toProjectWorkflowTemplate(
      createBuiltinWorkflowDraft("business_decision"),
      "团队默认工作流",
    ),
    revision: 0,
  };
}

export function readTeamWorkflowDefault(
  db: PolySwarmDB,
  teamId: string,
): TeamDeliverableWorkflowDefault {
  const preset = readTeamWorkflowPreset(db, teamId, "business_decision");
  return preset.draft
    ? { template: toProjectWorkflowTemplate(preset.draft, "团队默认工作流"), revision: preset.revision }
    : defaultTeamWorkflowDefault();
}

function emptyPreset(workflowId: TeamWorkflowPresetId): SavedTeamWorkflowPreset {
  if (workflowId === "reviewed_change") return { template: null, revision: 0, enabled: true };
  return {
    template: toProjectWorkflowTemplate(
      createBuiltinWorkflowDraft(workflowId as DeliverableWorkflowId),
      `团队默认流程 · ${workflowId}`,
    ),
    revision: 0,
    enabled: true,
  };
}

/**
 * Read a single team's workflow preset. Old one-template settings migrate
 * lazily and only to their matching workflow ID; other IDs start independent.
 * Reads are pure so routing previews cannot change persistent state; a save
 * materializes a matching legacy value into its new per-workflow key.
 */
export function readTeamWorkflowPreset(
  db: PolySwarmDB,
  teamId: string,
  workflowId: TeamWorkflowPresetId,
): ReadTeamWorkflowPreset {
  const key = teamWorkflowPresetKey(teamId, workflowId);
  let saved = db.getAppKv<SavedTeamWorkflowPreset>(key);
  if (!saved) {
    const legacy = workflowId === "reviewed_change"
      ? null
      : db.getAppKv<TeamDeliverableWorkflowDefault>(teamWorkflowDefaultKey(teamId));
    if (legacy?.template.template_id === workflowId) {
      saved = {
        template: legacy.template,
        revision: legacy.revision,
        enabled: true,
      };
    } else {
      saved = emptyPreset(workflowId);
    }
  }
  return {
    draft: saved.template ? instantiateProjectTemplate(saved.template) : null,
    revision: saved.revision,
    enabled: saved.enabled,
  };
}

export function saveTeamWorkflowPreset(
  db: PolySwarmDB,
  teamId: string,
  workflowId: TeamWorkflowPresetId,
  input: { expected_revision: number; enabled?: boolean; draft?: unknown },
): ReadTeamWorkflowPreset {
  const key = teamWorkflowPresetKey(teamId, workflowId);
  const prior = readTeamWorkflowPreset(db, teamId, workflowId);
  if (prior.revision !== input.expected_revision) {
    throw new Error("Team workflow preset changed; reload before saving.");
  }
  const template = workflowId === "reviewed_change"
    ? null
    : input.draft !== undefined
      ? toProjectWorkflowTemplate(
          input.draft,
          `团队默认流程 · ${workflowId}`,
        )
      : prior.draft
        ? toProjectWorkflowTemplate(prior.draft, `团队默认流程 · ${workflowId}`)
        : emptyPreset(workflowId).template;
  if (template && template.template_id !== workflowId) {
    throw new TypeError("The draft workflow ID must match workflow_id.");
  }
  const saved: SavedTeamWorkflowPreset = {
    template,
    revision: prior.revision + 1,
    enabled: input.enabled ?? prior.enabled,
  };
  db.setAppKv(key, saved);
  return {
    draft: saved.template ? instantiateProjectTemplate(saved.template) : null,
    revision: saved.revision,
    enabled: saved.enabled,
  };
}

/**
 * Seed a task's revision-zero workflow snapshot from its team default.
 * The caller may already be inside the task-creation transaction; do not open
 * another transaction here. Task-specific text and materials start empty.
 */
export function seedDeliverableTaskDraft(
  db: PolySwarmDB,
  swarm: SwarmRecord,
): SavedDeliverableTaskDraft | null {
  if (!swarm.team_id || swarm.auto_created_by_workflow === 1) return null;
  const key = deliverableTaskDraftKey(swarm.id);
  const existing = db.getAppKv<SavedDeliverableTaskDraft>(key);
  if (existing) return existing;

  // Only the pre-multi-preset singleton proves that this team historically
  // wanted one default written into every wave. New teams must go through
  // workflow routing; merely reading a task must not seed business_decision.
  const legacy = db.getAppKv<TeamDeliverableWorkflowDefault>(teamWorkflowDefaultKey(swarm.team_id));
  if (!legacy) return null;
  const workflowId = legacy.template.template_id as TeamWorkflowPresetId;
  const teamPreset = readTeamWorkflowPreset(db, swarm.team_id, workflowId);
  if (!teamPreset.draft) return null;
  const seeded: SavedDeliverableTaskDraft = {
    draft: { ...teamPreset.draft, title: swarm.title.slice(0, 500) },
    revision: 0,
    inherited_team_default_revision: teamPreset.revision,
  };
  db.setAppKv(key, seeded);
  return seeded;
}
