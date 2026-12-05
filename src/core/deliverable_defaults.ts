import type { PolySwarmDB } from "./db.js";
import type { SwarmRecord } from "../shared/types.js";
import {
  createBuiltinWorkflowDraft,
  instantiateProjectTemplate,
  toProjectWorkflowTemplate,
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

export const teamWorkflowDefaultKey = (teamId: string): string =>
  `team_workflow_default:${teamId}`;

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
  return db.getAppKv<TeamDeliverableWorkflowDefault>(teamWorkflowDefaultKey(teamId)) ??
    defaultTeamWorkflowDefault();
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

  const teamDefault = readTeamWorkflowDefault(db, swarm.team_id);
  const seeded: SavedDeliverableTaskDraft = {
    draft: instantiateProjectTemplate(teamDefault.template, swarm.title.slice(0, 500)),
    revision: 0,
    inherited_team_default_revision: teamDefault.revision,
  };
  db.setAppKv(key, seeded);
  return seeded;
}
