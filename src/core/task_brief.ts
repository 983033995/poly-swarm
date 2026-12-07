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

export function extractTopLevelFindingIds(text: string): Set<string> {
  const ids = new Set<string>();
  let fenced = false;
  let fenceMarker = "";
  let fenceLength = 0;
  for (const line of text.split(/\r?\n/)) {
    const fenceOpen = /^\s*(`{3,}|~{3,})(?:[^`~].*)?$/.exec(line);
    if (!fenced && fenceOpen) {
      fenced = true;
      fenceMarker = fenceOpen[1]![0]!;
      fenceLength = fenceOpen[1]!.length;
      continue;
    }
    if (fenced) {
      const fenceClose = /^\s*(`+|~+)\s*$/.exec(line);
      if (
        fenceClose &&
        fenceClose[1]![0] === fenceMarker &&
        fenceClose[1]!.length >= fenceLength
      ) {
        fenced = false;
        fenceMarker = "";
        fenceLength = 0;
      }
      continue;
    }
    if (line.startsWith(">") || line.trim() !== line) continue;
    const match = /^Finding-ID:\s*([A-Za-z][A-Za-z0-9._/-]{2,63})\s*$/i.exec(line);
    if (match) ids.add(match[1]!.toUpperCase());
  }
  return ids;
}

const REPAIR_MERGE_KEYS = [
  "recipient",
  "target_sha",
  "verdict_seq",
  "finding_id",
  "violated_rule",
  "blocked_counterexample",
  "preserved_positive_case",
  "reverification",
  "objective",
  "constraints",
  "request_id",
] as const;

function normalizeRepairField(key: (typeof REPAIR_MERGE_KEYS)[number], value: unknown): string | number | undefined {
  if (key === "verdict_seq") {
    return typeof value === "number" ? value : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (key === "recipient") return trimmed.toLowerCase().replace(/^@/, "");
  if (key === "target_sha") return trimmed.toLowerCase();
  if (key === "finding_id") return trimmed.toUpperCase();
  return trimmed;
}

export function mergeRepairRecoveryInputs(
  primary: RepairRecoveryInput,
  secondary?: RepairRecoveryInput | null,
): { ok: true; merged: RepairRecoveryInput } | { ok: false; conflictField: string } {
  const merged: RepairRecoveryInput = { ...primary };
  if (merged.recipient !== undefined) {
    const norm = normalizeRepairField("recipient", merged.recipient);
    if (typeof norm === "string") merged.recipient = norm;
  }
  if (!secondary) return { ok: true, merged };
  for (const key of REPAIR_MERGE_KEYS) {
    const leftRaw = primary[key];
    const rightRaw = secondary[key];
    const leftNorm = normalizeRepairField(key, leftRaw);
    const rightNorm = normalizeRepairField(key, rightRaw);
    if (leftNorm !== undefined && rightNorm !== undefined && leftNorm !== rightNorm) {
      return { ok: false, conflictField: key };
    }
    if (leftRaw === undefined && rightRaw !== undefined) {
      (merged as Record<string, unknown>)[key] =
        key === "recipient" && typeof rightNorm === "string" ? rightNorm : rightRaw;
    } else if (key === "recipient" && typeof leftNorm === "string") {
      merged.recipient = leftNorm;
    }
  }
  return { ok: true, merged };
}

export function detectPlainTextRepairConflict(
  text: string,
  repairRecovery?: RepairRecoveryInput | null,
): string | null {
  if (!repairRecovery || !text.trim()) return null;
  const expectedFinding = normalizeRepairField("finding_id", repairRecovery.finding_id);
  if (typeof expectedFinding === "string") {
    for (const id of extractTopLevelFindingIds(text)) {
      if (id !== expectedFinding) {
        return "conflicting_finding_id";
      }
    }
  }
  const expectedSha = normalizeRepairField("target_sha", repairRecovery.target_sha);
  if (typeof expectedSha === "string") {
    const shaRe = /(?:目标提交\s*[:：]\s*commit|target_sha)\s*[:=]\s*([a-f0-9]{40}|[a-f0-9]{64})\b/gi;
    let m: RegExpExecArray | null;
    while ((m = shaRe.exec(text)) !== null) {
      if (m[1]!.toLowerCase() !== expectedSha) {
        return "conflicting_target_sha";
      }
    }
  }
  const expectedVerdict = normalizeRepairField("verdict_seq", repairRecovery.verdict_seq);
  if (typeof expectedVerdict === "number") {
    const verdictRe = /(?:生效裁决\s*[:：]|verdict_seq\s*[:=])\s*#?([0-9]+)\b/gi;
    let m: RegExpExecArray | null;
    while ((m = verdictRe.exec(text)) !== null) {
      if (Number(m[1]) !== expectedVerdict) {
        return "conflicting_verdict_seq";
      }
    }
  }
  return null;
}

function renderRepairRecoveryDetailLines(
  brief: RepairRecoveryInput,
  options?: { includeObjective?: boolean },
): string[] {
  const lines: string[] = [];
  if (options?.includeObjective && brief.objective?.trim()) {
    lines.push(brief.objective.trim());
  }
  if (brief.target_sha?.trim()) lines.push(`目标提交：commit: ${brief.target_sha.trim()}`);
  const verdictParts = [
    brief.verdict_seq !== undefined ? `#${brief.verdict_seq}` : null,
    brief.finding_id?.trim() ? `Finding-ID: ${brief.finding_id.trim().toUpperCase()}` : null,
  ].filter(Boolean);
  if (verdictParts.length) lines.push(`生效裁决：${verdictParts.join(" · ")}`);
  if (brief.violated_rule?.trim()) lines.push(`失守规则：${brief.violated_rule.trim()}`);
  if (brief.blocked_counterexample?.trim()) lines.push(`应拦反例：${brief.blocked_counterexample.trim()}`);
  if (brief.preserved_positive_case?.trim()) lines.push(`应保正例：${brief.preserved_positive_case.trim()}`);
  if (brief.reverification?.trim()) lines.push(`复验方式：${brief.reverification.trim()}`);
  if (brief.constraints?.trim()) lines.push(`范围与权限：${brief.constraints.trim()}`);
  return lines;
}

export function renderRepairRecoveryBrief(brief: RepairRecoveryInput & {
  evidence?: string;
  deliverable?: string;
}): string {
  const lines: string[] = [];
  if (brief.objective?.trim()) lines.push(brief.objective.trim());
  else lines.push("[定向返修恢复]");
  if (brief.evidence?.trim()) lines.push(`依据：${brief.evidence.trim()}`);
  if (brief.deliverable?.trim()) lines.push(`交付与验收：${brief.deliverable.trim()}`);
  lines.push(...renderRepairRecoveryDetailLines(brief, { includeObjective: false }));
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
  const stripped = trimmed.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]+`/g, " ");
  const hasMention = /(?:^|[^a-zA-Z0-9._-])@(?:all|#[a-z0-9][a-z0-9_-]{0,31}|[a-z0-9][a-z0-9_-]{0,31})\b/i.test(stripped);
  const baseText = recipient && !hasMention ? `@${recipient} ${trimmed}` : text;
  const detailLines = renderRepairRecoveryDetailLines(repairRecovery, {
    includeObjective: Boolean(repairRecovery.objective?.trim() && !trimmed.includes(repairRecovery.objective.trim())),
  });
  const missingLines = detailLines.filter((line) => !baseText.includes(line));
  if (missingLines.length === 0) {
    return baseText;
  }
  const header = baseText.includes("[定向返修恢复]") ? [] : ["[定向返修恢复]"];
  return `${baseText}\n\n${[...header, ...missingLines].join("\n\n")}`;
}
