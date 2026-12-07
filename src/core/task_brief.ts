import { z } from "zod";
import type { RepairRecoveryInput } from "../shared/types.js";

const part = z.string().trim().min(1).max(8000);
const optionalRepairPart = z.string().max(8000).optional();

export const ASSIGNMENT_BRIEF = z.strictObject({
  objective: part.describe("One observable outcome this worker owns; start with the problem, not the worker identity."),
  evidence: part.optional().describe("Observed symptom, board reference or concrete input. On rework, distinguish verified closures from open findings; omit if unknown."),
  deliverable: part.describe("Observable result and how to check it. For a fix, identify the rule that must hold, not an estimated line count or a promised pass."),
  constraints: part.optional().describe("Scope, permitted tools and exclusions specific to this seat."),
});

export const REPAIR_RECOVERY_INPUT_SCHEMA = z.strictObject({
  recipient: z.string().trim().min(1).max(64).optional(),
  target_sha: z.string().max(128).optional(),
  verdict_seq: z.number().optional(),
  finding_id: z.string().max(128).optional(),
  violated_rule: optionalRepairPart,
  blocked_counterexample: optionalRepairPart,
  preserved_positive_case: optionalRepairPart,
  reverification: optionalRepairPart,
  objective: optionalRepairPart,
  constraints: optionalRepairPart,
  request_id: z.string().max(160).optional(),
});

const REPAIR_MARKER_KEYS = [
  "target_sha",
  "verdict_seq",
  "finding_id",
  "violated_rule",
  "blocked_counterexample",
  "preserved_positive_case",
  "reverification",
] as const;

export function hasRepairRecoverySignal(input: Record<string, unknown>): boolean {
  return REPAIR_MARKER_KEYS.some((key) => input[key] !== undefined);
}

export const REPAIR_RECOVERY_BRIEF_TEXT_SCHEMA = z
  .strictObject({
    recipient: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,23}$/),
    target_sha: z.string().max(128).optional(),
    verdict_seq: z.number().optional(),
    finding_id: z.string().max(128).optional(),
    violated_rule: optionalRepairPart,
    blocked_counterexample: optionalRepairPart,
    preserved_positive_case: optionalRepairPart,
    reverification: optionalRepairPart,
    objective: optionalRepairPart,
    evidence: optionalRepairPart,
    deliverable: optionalRepairPart,
    constraints: optionalRepairPart,
    request_id: z.string().max(160).optional(),
  })
  .refine((value) => hasRepairRecoverySignal(value), {
    message: "Repair recovery brief requires repair binding fields.",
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

export function renderRepairRecoveryBrief(brief: RepairRecoveryInput & {
  evidence?: string;
  deliverable?: string;
}): string {
  const lines: string[] = [];
  if (brief.objective?.trim()) lines.push(brief.objective.trim());
  else lines.push("[定向返修恢复]");
  if (brief.target_sha?.trim()) lines.push(`目标提交：commit: ${brief.target_sha.trim()}`);
  const verdictParts = [
    brief.verdict_seq !== undefined ? `#${brief.verdict_seq}` : null,
    brief.finding_id?.trim() ? `Finding-ID: ${brief.finding_id.trim().toUpperCase()}` : null,
  ].filter(Boolean);
  if (verdictParts.length) lines.push(`生效裁决：${verdictParts.join(" · ")}`);
  if (brief.evidence?.trim()) lines.push(`依据：${brief.evidence.trim()}`);
  if (brief.violated_rule?.trim()) lines.push(`失守规则：${brief.violated_rule.trim()}`);
  if (brief.blocked_counterexample?.trim()) lines.push(`应拦反例：${brief.blocked_counterexample.trim()}`);
  if (brief.preserved_positive_case?.trim()) lines.push(`应保正例：${brief.preserved_positive_case.trim()}`);
  if (brief.reverification?.trim()) lines.push(`复验方式：${brief.reverification.trim()}`);
  if (brief.deliverable?.trim()) lines.push(`交付与验收：${brief.deliverable.trim()}`);
  if (brief.constraints?.trim()) lines.push(`范围与权限：${brief.constraints.trim()}`);
  return lines.join("\n\n");
}

export function formatBoardPostWithRepairRecovery(
  text: string,
  repairRecovery?: RepairRecoveryInput | null,
): string {
  if (!repairRecovery) return text;
  const trimmed = text.trim();
  const recipient = repairRecovery.recipient?.trim().toLowerCase().replace(/^@/, "");
  if (!trimmed) {
    const rendered = renderRepairRecoveryBrief(repairRecovery);
    return recipient ? `@${recipient} ${rendered}` : rendered;
  }
  if (recipient && !/@[a-z0-9#_-]+/i.test(trimmed)) {
    return `@${recipient} ${trimmed}`;
  }
  return text;
}
