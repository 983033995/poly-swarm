import { z } from "zod";

const part = z.string().trim().min(1).max(8000);
export const ASSIGNMENT_BRIEF = z.strictObject({
  objective: part.describe("One observable outcome this worker owns; start with the problem, not the worker identity."),
  evidence: part.optional().describe("Observed symptom, board reference or concrete input. On rework, distinguish verified closures from open findings; omit if unknown."),
  deliverable: part.describe("Observable result and how to check it. For a fix, identify the rule that must hold, not an estimated line count or a promised pass."),
  constraints: part.optional().describe("Scope, permitted tools and exclusions specific to this seat."),
});

export const TASK_BRIEF_SCHEMA = z.union([ASSIGNMENT_BRIEF, z.string()]).describe(
  "Prefer {objective, evidence?, deliverable, constraints?} for new assignments. Use a concise string for simple tasks or legacy calls.",
);

export function renderTaskBrief(brief: z.infer<typeof TASK_BRIEF_SCHEMA>): string {
  if (typeof brief === "string") return brief;
  return [
    brief.objective,
    brief.evidence && `依据：${brief.evidence}`,
    `交付与验收：${brief.deliverable}`,
    brief.constraints && `范围与权限：${brief.constraints}`,
  ].filter(Boolean).join("\n\n");
}
