import type { DeliverableWorkflowId } from "./deliverable_workflows.js";

export type WorkflowRouteId = DeliverableWorkflowId | "reviewed_change";
export type WorkflowRouteSummary = {
  workflow_id: WorkflowRouteId;
  reason: string;
  deliverable: string;
  status: "starting" | "started" | "failed";
  next_workflow_id?: "reviewed_change";
  error?: string;
};

export const workflowRouteWaveKey = (swarmId: string) => `workflow_route_wave:${swarmId}`;
