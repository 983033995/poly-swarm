import { z } from "zod";
import type { RepairRecoveryInput } from "../shared/types.js";

export function truncateUtf8Bytes(text: string, maxBytes: number, suffix = ""): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = Math.max(0, maxBytes - suffixBytes);
  if (budget === 0 && suffixBytes > maxBytes) {
    return truncateUtf8Bytes(suffix, maxBytes, "");
  }
  let used = 0;
  let acc = "";
  for (const ch of text) {
    const cb = Buffer.byteLength(ch, "utf8");
    if (used + cb > budget) break;
    used += cb;
    acc += ch;
  }
  return `${acc}${suffix}`;
}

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

type RepairLabeledFieldKey =
  | "target_sha"
  | "verdict_seq"
  | "finding_id"
  | "violated_rule"
  | "blocked_counterexample"
  | "preserved_positive_case"
  | "reverification"
  | "constraints"
  | "_section";

interface ExtractedRepairFieldOccurrence {
  key: RepairLabeledFieldKey;
  sameLineValue: string;
  blockValue: string;
}

const REPAIR_HEADER_PATTERNS: Array<{ key: RepairLabeledFieldKey; pattern: string }> = [
  { key: "target_sha", pattern: "(?:目标提交|target_sha|target[\\s_-]+sha)" },
  { key: "verdict_seq", pattern: "(?:生效裁决|verdict_seq|verdict[\\s_-]+seq)" },
  { key: "finding_id", pattern: "(?:Finding-ID|finding_id|finding[\\s_-]+id)" },
  { key: "violated_rule", pattern: "(?:失守规则(?:\\s*\\/\\s*契约)?|violated_rule|violated[\\s_-]+rule)" },
  {
    key: "blocked_counterexample",
    pattern: "(?:应拦反例|blocked_counterexample|blocked[\\s_-]+counterexample)",
  },
  {
    key: "preserved_positive_case",
    pattern: "(?:应保正例|preserved_positive_case|preserved[\\s_-]+positive[\\s_-]+case)",
  },
  {
    key: "reverification",
    pattern: "(?:复验方式(?:与通过条件)?|reverification|re-?verification)",
  },
  {
    key: "constraints",
    pattern: "(?:范围与权限|范围边界(?:\\s*\\/\\s*补充约束)?|constraints)",
  },
  { key: "_section", pattern: "(?:依据|交付与验收)" },
];

const COMBINED_REPAIR_HEADER_RE = new RegExp(
  `(^|[\\s·•\\-*、，,;；。>\\]])(?:\\*\\*)?(${REPAIR_HEADER_PATTERNS.map((p) => p.pattern).join("|")})(?:\\*\\*)?\\s*[:：=]\\s*(?:\\*\\*)?`,
  "gi",
);

function classifyRepairHeaderLabel(rawLabel: string): RepairLabeledFieldKey {
  for (const entry of REPAIR_HEADER_PATTERNS) {
    if (new RegExp(`^(?:${entry.pattern})$`, "i").test(rawLabel.trim())) {
      return entry.key;
    }
  }
  return "_section";
}

function stripFencesAndBlockquotes(text: string): string {
  const outLines: string[] = [];
  let fenced = false;
  let fenceMarker = "";
  let fenceLength = 0;
  for (const line of text.split(/\r?\n/)) {
    const fenceOpen = /^\s*(`{3,}|~{3,})(?:[^`~].*)?$/.exec(line);
    if (!fenced && fenceOpen) {
      fenced = true;
      fenceMarker = fenceOpen[1]![0]!;
      fenceLength = fenceOpen[1]!.length;
      outLines.push("");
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
      outLines.push("");
      continue;
    }
    if (line.trimStart().startsWith(">")) {
      outLines.push("");
      continue;
    }
    outLines.push(line);
  }
  return outLines.join("\n");
}

function normalizeProseSpaces(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function extractPlainTextRepairFieldOccurrences(text: string): ExtractedRepairFieldOccurrence[] {
  const topText = stripFencesAndBlockquotes(text);
  if (!topText.trim()) return [];
  const matches: Array<{ key: RepairLabeledFieldKey; labelStart: number; valueStart: number }> = [];
  COMBINED_REPAIR_HEADER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = COMBINED_REPAIR_HEADER_RE.exec(topText)) !== null) {
    const leadLen = match[1]?.length ?? 0;
    matches.push({
      key: classifyRepairHeaderLabel(match[2] ?? ""),
      labelStart: match.index + leadLen,
      valueStart: match.index + match[0].length,
    });
  }
  if (matches.length === 0) return [];

  const occurrences: ExtractedRepairFieldOccurrence[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const current = matches[i]!;
    if (current.key === "_section") continue;
    const next = matches[i + 1];
    let slice = topText.slice(current.valueStart, next ? next.labelStart : topText.length);
    const blankIdx = slice.search(/\r?\n[ \t]*\r?\n/);
    if (blankIdx >= 0) {
      slice = slice.slice(0, blankIdx);
    } else if (next && !slice.includes("\n")) {
      slice = slice.replace(/[;；·\s]+$/g, "");
    }
    const lineEndIdx = slice.search(/\r?\n/);
    const firstLineRaw = lineEndIdx >= 0 ? slice.slice(0, lineEndIdx) : slice;
    const blockValue = normalizeProseSpaces(slice);
    const sameLineValue = normalizeProseSpaces(firstLineRaw);
    occurrences.push({
      key: current.key,
      sameLineValue,
      blockValue,
    });
  }
  return occurrences;
}

const PROSE_CONFLICT_KEYS: ReadonlyArray<
  "violated_rule" | "blocked_counterexample" | "preserved_positive_case" | "reverification" | "constraints"
> = [
  "violated_rule",
  "blocked_counterexample",
  "preserved_positive_case",
  "reverification",
  "constraints",
];

function checkLabeledProseMatchesExpected(
  occ: ExtractedRepairFieldOccurrence,
  expectedRaw: string,
): boolean {
  const expectedNorm = normalizeProseSpaces(expectedRaw);
  const effectiveLine = occ.sameLineValue || occ.blockValue;
  if (!effectiveLine) return false;
  if (/\r?\n/.test(expectedRaw.trim())) {
    return occ.blockValue === expectedNorm;
  }
  return occ.sameLineValue === expectedNorm || occ.blockValue === expectedNorm;
}

export function detectPlainTextRepairConflict(
  text: string,
  repairRecovery?: RepairRecoveryInput | null,
): string | null {
  if (!repairRecovery || !text.trim()) return null;
  const occurrences = extractPlainTextRepairFieldOccurrences(text);

  const expectedFinding = normalizeRepairField("finding_id", repairRecovery.finding_id);
  if (typeof expectedFinding === "string") {
    for (const id of extractTopLevelFindingIds(text)) {
      if (id !== expectedFinding) {
        return "conflicting_finding_id";
      }
    }
    for (const occ of occurrences) {
      if (occ.key !== "finding_id") continue;
      const m = /^([A-Za-z][A-Za-z0-9._/-]{2,63}|\S+)/.exec(occ.sameLineValue);
      if (!m || m[1]!.toUpperCase() !== expectedFinding) {
        return "conflicting_finding_id";
      }
    }
  }

  const expectedSha = normalizeRepairField("target_sha", repairRecovery.target_sha);
  if (typeof expectedSha === "string") {
    for (const occ of occurrences) {
      if (occ.key !== "target_sha") continue;
      const stripped = occ.sameLineValue.replace(/^commit\s*[:：=]?\s*/i, "");
      const m = /^([^\s·,，;；]+)/.exec(stripped);
      const token = m?.[1]?.replace(/[.。]+$/g, "").toLowerCase() ?? "";
      if (!token || token !== expectedSha) {
        return "conflicting_target_sha";
      }
    }
  }

  const expectedVerdict = normalizeRepairField("verdict_seq", repairRecovery.verdict_seq);
  if (typeof expectedVerdict === "number") {
    for (const occ of occurrences) {
      if (occ.key !== "verdict_seq") continue;
      const m = /^#?([0-9]+)\b/.exec(occ.sameLineValue);
      if (!m || Number(m[1]) !== expectedVerdict) {
        return "conflicting_verdict_seq";
      }
    }
  }

  for (const key of PROSE_CONFLICT_KEYS) {
    const expectedRaw = repairRecovery[key];
    if (typeof expectedRaw !== "string" || !expectedRaw.trim()) continue;
    for (const occ of occurrences) {
      if (occ.key !== key) continue;
      if (!checkLabeledProseMatchesExpected(occ, expectedRaw)) {
        return `conflicting_${key}`;
      }
    }
  }
  return null;
}

function renderRepairRecoveryDetailLines(
  brief: RepairRecoveryInput,
  options?: { includeObjective?: boolean; presentKeys?: ReadonlySet<RepairLabeledFieldKey> },
): string[] {
  const present = options?.presentKeys;
  const lines: string[] = [];
  if (options?.includeObjective && brief.objective?.trim()) {
    lines.push(brief.objective.trim());
  }
  if (brief.target_sha?.trim() && !present?.has("target_sha")) {
    lines.push(`目标提交：commit: ${brief.target_sha.trim()}`);
  }
  const verdictParts = [
    brief.verdict_seq !== undefined ? `#${brief.verdict_seq}` : null,
    brief.finding_id?.trim() ? `Finding-ID: ${brief.finding_id.trim().toUpperCase()}` : null,
  ].filter(Boolean);
  const verdictAlreadyPresent = Boolean(
    present &&
      (brief.verdict_seq === undefined || present.has("verdict_seq")) &&
      (!brief.finding_id?.trim() || present.has("finding_id")),
  );
  if (verdictParts.length && !verdictAlreadyPresent) {
    lines.push(`生效裁决：${verdictParts.join(" · ")}`);
  }
  if (brief.violated_rule?.trim() && !present?.has("violated_rule")) {
    lines.push(`失守规则：${brief.violated_rule.trim()}`);
  }
  if (brief.blocked_counterexample?.trim() && !present?.has("blocked_counterexample")) {
    lines.push(`应拦反例：${brief.blocked_counterexample.trim()}`);
  }
  if (brief.preserved_positive_case?.trim() && !present?.has("preserved_positive_case")) {
    lines.push(`应保正例：${brief.preserved_positive_case.trim()}`);
  }
  if (brief.reverification?.trim() && !present?.has("reverification")) {
    lines.push(`复验方式：${brief.reverification.trim()}`);
  }
  if (brief.constraints?.trim() && !present?.has("constraints")) {
    lines.push(`范围与权限：${brief.constraints.trim()}`);
  }
  return lines;
}

function collectPresentRepairKeys(text: string, repairRecovery: RepairRecoveryInput): Set<RepairLabeledFieldKey> {
  const present = new Set<RepairLabeledFieldKey>();
  const occurrences = extractPlainTextRepairFieldOccurrences(text);
  const expectedSha = normalizeRepairField("target_sha", repairRecovery.target_sha);
  const expectedVerdict = normalizeRepairField("verdict_seq", repairRecovery.verdict_seq);
  const expectedFinding = normalizeRepairField("finding_id", repairRecovery.finding_id);
  for (const occ of occurrences) {
    if (occ.key === "target_sha" && typeof expectedSha === "string") {
      const stripped = occ.sameLineValue.replace(/^commit\s*[:：=]?\s*/i, "");
      const token = /^([^\s·,，;；]+)/.exec(stripped)?.[1]?.replace(/[.。]+$/g, "").toLowerCase();
      if (token === expectedSha) present.add("target_sha");
    } else if (occ.key === "verdict_seq" && typeof expectedVerdict === "number") {
      const num = /^#?([0-9]+)\b/.exec(occ.sameLineValue)?.[1];
      if (num && Number(num) === expectedVerdict) present.add("verdict_seq");
    } else if (occ.key === "finding_id" && typeof expectedFinding === "string") {
      const token = /^([A-Za-z][A-Za-z0-9._/-]{2,63})/.exec(occ.sameLineValue)?.[1]?.toUpperCase();
      if (token === expectedFinding) present.add("finding_id");
    } else if (
      occ.key === "violated_rule" ||
      occ.key === "blocked_counterexample" ||
      occ.key === "preserved_positive_case" ||
      occ.key === "reverification" ||
      occ.key === "constraints"
    ) {
      const expectedRaw = repairRecovery[occ.key];
      if (typeof expectedRaw === "string" && expectedRaw.trim() && checkLabeledProseMatchesExpected(occ, expectedRaw)) {
        present.add(occ.key);
      }
    }
  }
  return present;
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
  const presentKeys = collectPresentRepairKeys(baseText, repairRecovery);
  const detailLines = renderRepairRecoveryDetailLines(repairRecovery, {
    includeObjective: Boolean(repairRecovery.objective?.trim() && !trimmed.includes(repairRecovery.objective.trim())),
    presentKeys,
  });
  const missingLines = detailLines.filter((line) => !baseText.includes(line));
  if (missingLines.length === 0) {
    return baseText;
  }
  const header = baseText.includes("[定向返修恢复]") ? [] : ["[定向返修恢复]"];
  return `${baseText}\n\n${[...header, ...missingLines].join("\n\n")}`;
}
