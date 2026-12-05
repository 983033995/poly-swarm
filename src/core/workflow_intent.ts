import type { WorkflowRouteId } from "../shared/workflow_route.js";

export interface WorkflowIntent {
  kind: "software_change" | "research" | "business_decision" | "article" | "short_video" | "unclear";
  scope: "read_only" | "repository_edit" | "after_decision" | "unclear";
  reason: string;
  deliverable: string;
  risk: "normal" | "high";
  write_evidence?: { quote: string; source: "direct_request" | "confirmation" };
}

export function decideWorkflowRoute(request: string, intent: WorkflowIntent): {
  workflow_id: WorkflowRouteId | null;
  blocker?: "clarify" | "confirm_write";
  next_workflow_id?: "reviewed_change";
} {
  if (intent.kind === "unclear" || intent.scope === "unclear") {
    return { workflow_id: null, blocker: "clarify" };
  }
  if (intent.scope === "after_decision") {
    if (intent.kind === "article" || intent.kind === "short_video") return { workflow_id: null, blocker: "clarify" };
    return {
      workflow_id: intent.kind === "business_decision" ? "business_decision" : "analysis_research",
      next_workflow_id: "reviewed_change",
    };
  }
  if (intent.kind === "software_change") {
    if (intent.scope !== "repository_edit") return { workflow_id: null, blocker: "clarify" };
    const evidence = intent.write_evidence;
    if (!evidence || !evidence.quote.trim() || !request.includes(evidence.quote) ||
        (intent.risk === "high" && evidence.source !== "confirmation")) {
      return { workflow_id: "reviewed_change", blocker: "confirm_write" };
    }
    return { workflow_id: "reviewed_change" };
  }
  if (intent.scope !== "read_only") return { workflow_id: null, blocker: "clarify" };
  const workflow_id = {
    research: "analysis_research", business_decision: "business_decision", article: "article_writing", short_video: "short_video_plan",
  } as const;
  return { workflow_id: workflow_id[intent.kind] };
}
