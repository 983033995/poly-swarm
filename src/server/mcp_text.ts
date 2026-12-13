// Model-visible text summaries for MCP tools.
//
// Some MCP hosts (e.g. Antigravity) only surface `content[0].text` to the model
// and ignore `structuredContent`. These helpers append a per-operation,
// whitelisted plain-text summary so the model can continue the workflow from the
// first content block alone.
//
// Invariants:
// - Never mirror `structuredContent` wholesale; only explicit, non-sensitive
//   fields are projected (ids, names, roles, backends, models, statuses).
// - Never emit UI action tokens, secret values, profile/env paths, approvals,
//   takeovers, raw materials, or full snapshots.
// - The appended summary is bounded only by the serialized UTF-8 size of
//   `content[0].text` itself (MCP_TEXT_SUMMARY_MAX_BYTES = 16 KiB). It is NOT
//   coupled to `structuredContent` or the 28 KiB board-result budget: the
//   structured contract is returned unchanged and the text block never trades
//   a seat/id away to leave room for bytes the host already receives elsewhere.
// - Oversized output is truncated line-by-line in priority order with an
//   explicit omission marker; the leading compatibility prefix is preserved
//   verbatim unless it alone is too long, in which case it is shortened so the
//   key ids and marker still fit.

import type { DevelopmentAgentContract, DevelopmentAttention, DevelopmentPreviewSeat, InitialDispatch } from "../core/development_plan.js";
import type { developmentReviewPolicy } from "../core/formal_review_evidence.js";
import { safeTruncateUtf8 } from "./mcp_budget.js";

export const MCP_TEXT_SUMMARY_MAX_BYTES = 16 * 1024;

export interface TextSection {
  title?: string;
  /**
   * Marks every row in this section (title + lines) as critical: key ids,
   * statuses and seat/task blocks. Critical rows are packed first and are the
   * only rows that justify shortening an over-long compatibility prefix.
   * Detail / long-description sections must stay non-critical (default).
   */
  critical?: boolean;
  lines: string[];
}

const OPTION_COUNT = 3;

/** Serialized (JSON-escaped) UTF-8 byte size of a text block, as the host receives it. */
function serializedTextBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8");
}

const omissionMarker = (n: number): string =>
  `\n…[text summary omitted ${n} line${n === 1 ? "" : "s"}; narrow the request or open the workbench for the full view]`;

/** Truncate on code-point boundaries until the JSON-serialized size fits. */
function clampSerializedText(text: string, maxBytes: number, suffix = "\n…[truncated]"): string {
  if (serializedTextBytes(text) <= maxBytes) return text;
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  let best = "";
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = `${chars.slice(0, mid).join("")}${suffix}`;
    if (serializedTextBytes(candidate) <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best || safeTruncateUtf8(suffix, maxBytes, "");
}

/**
 * Append a whitelisted, byte-bounded text summary to an existing compatibility
 * prefix.
 *
 * Per the architecture ruling, the ONLY budget enforced here is the serialized
 * (JSON-escaped) UTF-8 size of `content[0].text` (default 16 KiB). This helper
 * intentionally does not inspect or budget against `structuredContent` or the
 * 28 KiB board-result cap, so a large structured payload can never cause an id
 * or seat to be dropped from the text block.
 *
 * `opts.structuredContent` is accepted only for call-site compatibility and is
 * deliberately ignored for budgeting.
 *
 * Ordering:
 * 1. Fast path: if the complete text (prefix + every row) fits, return it
 *    verbatim — no seat is ever dropped when there is room.
 * 2. Over budget: pack in two phases — every `critical` row first (ids,
 *    statuses, seat/task blocks; over-long single rows skipped, later rows kept),
 *    then non-critical detail/title rows into the remaining room. This prevents
 *    a long summary/reason from occupying space that seats need.
 * 3. Prefix-yield: try the full prefix, then a `<= maxBytes/3` prefix, then a
 *    `<= min(512, maxBytes/8)` prefix. Use the shortest prefix that preserves
 *    strictly more critical rows — a prefix that keeps only a status line while
 *    dropping main/review seat ids always yields. The final text still holds the
 *    exact omission marker and `serializedTextBytes(result) <= maxBytes`.
 */
export function buildModelText(
  baseText: string,
  sections: TextSection[],
  opts: { maxBytes?: number; structuredContent?: Record<string, unknown> } = {},
): string {
  const maxBytes = opts.maxBytes ?? MCP_TEXT_SUMMARY_MAX_BYTES;
  const base = baseText.trimEnd();
  const rows: Array<{ text: string; critical: boolean }> = [];
  for (const section of sections) {
    const critical = Boolean(section.critical);
    if (section.title) rows.push({ text: section.title, critical });
    for (const line of section.lines) rows.push({ text: line, critical });
  }

  const assemble = (prefix: string, texts: string[], omitted: number): string => {
    const body = texts.join("\n");
    const core = prefix && body ? `${prefix}\n${body}` : prefix || body;
    return omitted > 0 ? `${core}${omissionMarker(omitted)}` : core;
  };

  // 1) Fast path: complete text fits in original order — keep every row.
  const full = assemble(base, rows.map((row) => row.text), 0);
  if (serializedTextBytes(full) <= maxBytes) return full;
  if (rows.length === 0) return clampSerializedText(base, maxBytes);

  const markerReserve = omissionMarker(rows.length);
  const coreOf = (prefix: string, texts: string[]): string => {
    const body = texts.join("\n");
    return prefix && body ? `${prefix}\n${body}` : prefix || body;
  };
  const viable = (prefix: string): boolean =>
    serializedTextBytes(`${coreOf(prefix, [])}${markerReserve}`) <= maxBytes;

  // 2) Two-phase packing: all critical rows first (in order, skipping over-long
  //    single rows), then non-critical detail/title rows in the remaining room.
  const pack = (prefix: string): { ordered: string[]; keptCritical: number } => {
    const criticalTexts = rows.filter((row) => row.critical).map((row) => row.text);
    const otherTexts = rows.filter((row) => !row.critical).map((row) => row.text);
    const keptCritical: string[] = [];
    for (const text of criticalTexts) {
      const candidate = [...keptCritical, text];
      if (serializedTextBytes(`${coreOf(prefix, candidate)}${markerReserve}`) <= maxBytes) {
        keptCritical.push(text);
      }
    }
    const keptOther: string[] = [];
    for (const text of otherTexts) {
      const candidate = [...keptCritical, ...keptOther, text];
      if (serializedTextBytes(`${coreOf(prefix, candidate)}${markerReserve}`) <= maxBytes) {
        keptOther.push(text);
      }
    }
    return { ordered: [...keptCritical, ...keptOther], keptCritical: keptCritical.length };
  };

  // 3) Prefix-yield decision: shorten the prefix whenever doing so preserves
  //    strictly more critical rows (ids, status, main/review seats). A prefix
  //    that keeps only a status line while dropping seat ids must yield.
  const prefixCandidates = [
    base,
    clampSerializedText(base, Math.max(0, Math.floor(maxBytes / 3)), "\n…[prefix truncated to keep key ids]"),
    clampSerializedText(base, Math.max(0, Math.min(512, Math.floor(maxBytes / 8))), "\n…[prefix truncated to keep key ids]"),
  ];
  let best: { prefix: string; packed: ReturnType<typeof pack> } | null = null;
  let fallback: { prefix: string; packed: ReturnType<typeof pack> } | null = null;
  for (const prefix of prefixCandidates) {
    const packed = pack(prefix);
    const entry = { prefix, packed };
    if (!viable(prefix)) {
      if (!fallback) fallback = entry;
      continue;
    }
    if (!best) {
      best = entry;
    } else if (packed.keptCritical > best.packed.keptCritical) {
      best = entry;
    }
  }
  const chosen = best ?? fallback ?? { prefix: prefixCandidates[prefixCandidates.length - 1]!, packed: pack(prefixCandidates[prefixCandidates.length - 1]!) };
  const text = assemble(chosen.prefix, chosen.packed.ordered, rows.length - chosen.packed.ordered.length);
  return serializedTextBytes(text) <= maxBytes ? text : clampSerializedText(text, maxBytes);
}

const dash = (value: string | number | boolean | null | undefined, fallback = "none"): string =>
  value === null || value === undefined || value === "" ? fallback : String(value);

// --- poly_swarm(action="staff") -------------------------------------------

export interface StaffTextRow {
  id: string;
  name: string;
  backend: string;
  model: string | null;
  role: string;
  company_id: string | null;
  performance?: {
    completed_turns?: number;
    failed_turns?: number;
    cancelled_turns?: number;
    running_turns?: number;
  } | null;
}

function staffTurnCount(row: StaffTextRow): number {
  const p = row.performance;
  if (!p) return 0;
  return (p.completed_turns ?? 0) + (p.failed_turns ?? 0) + (p.cancelled_turns ?? 0) + (p.running_turns ?? 0);
}

export function formatStaffText(staff: ReadonlyArray<StaffTextRow>): TextSection[] {
  return [{
    title: `Staff roster (${staff.length} enabled):`,
    critical: true,
    lines: staff.map((s) =>
      `- staff_id=${s.id} · ${s.name} · role=${s.role} · backend=${s.backend} · model=${dash(s.model, "(default)")} · company_id=${dash(s.company_id)} · turns=${staffTurnCount(s)}`),
  }];
}

// --- poly_swarm(action="companies") ---------------------------------------

export interface CompanyTextRow {
  id: string;
  name: string;
  backend: string;
  status: string;
  default_model: string | null;
}

export function formatCompaniesText(companies: ReadonlyArray<CompanyTextRow>): TextSection[] {
  return [{
    title: `Companies (${companies.length}):`,
    critical: true,
    lines: companies.map((c) =>
      `- company_id=${c.id} · ${c.name} · backend=${c.backend} · status=${c.status} · default_model=${dash(c.default_model)}`),
  }];
}

// --- poly_swarm(action="preview_council") ---------------------------------

export interface CouncilSeatText {
  staff_id: string;
  name: string;
  backend: string;
  model: string | null;
  vendor_family?: string;
}

export interface CouncilPreviewTextInput {
  routing_enabled: boolean;
  mode: string;
  council: {
    enabled: boolean;
    mode?: string;
    host_participates?: boolean;
    host_context?: { host?: string; vendor_family?: string | null } | null;
    primary_external?: CouncilSeatText | null;
    secondary_external?: CouncilSeatText | null;
    skipped?: Array<{ staff_id: string; name: string; vendor_family: string; reason: string }>;
  };
}

function councilSeatLine(seat: CouncilSeatText): string {
  return `staff_id=${seat.staff_id} · ${seat.name} · backend=${seat.backend} · model=${dash(seat.model)} · vendor_family=${dash(seat.vendor_family)}`;
}

export function formatCouncilPreviewText(input: CouncilPreviewTextInput): TextSection[] {
  const council = input.council;
  const selected: string[] = [];
  if (council.primary_external) selected.push(`- primary_external: ${councilSeatLine(council.primary_external)}`);
  if (council.secondary_external) selected.push(`- secondary_external: ${councilSeatLine(council.secondary_external)}`);
  if (selected.length === 0) selected.push("- selected external seats: (none)");
  const skipped = (council.skipped ?? []).map((s) =>
    `- skipped: staff_id=${s.staff_id} · ${s.name} · vendor_family=${s.vendor_family} · reason=${s.reason}`);
  return [
    {
      title: "Council preview:",
      critical: true,
      lines: [
        `- routing_enabled=${input.routing_enabled}`,
        `- mode=${input.mode}`,
        `- council.enabled=${council.enabled}`,
        `- council_mode=${dash(council.mode)}`,
        `- host_participates=${dash(council.host_participates)} · host=${dash(council.host_context?.host)} · host_vendor_family=${dash(council.host_context?.vendor_family)}`,
      ],
    },
    { title: "Selected external seats:", critical: true, lines: selected },
    ...(skipped.length > 0 ? [{ title: "Skipped candidates:", critical: false, lines: skipped }] : []),
  ];
}

// --- poly_swarm(action="get_plan") ----------------------------------------

export interface CouncilPlanTextInput {
  plan_id: string;
  revision: number;
  summary: string;
  acceptance?: string[];
  council_workers?: string[];
  host_vendor_family?: string | null;
  swarm_id?: string;
}

export function formatCouncilPlanText(plan: CouncilPlanTextInput): TextSection[] {
  // Key ids/seats first; long free text (summary/acceptance) last so truncation
  // can never drop the council roster or swarm binding from the first block.
  const key = [`- plan_id=${plan.plan_id} · revision=${plan.revision}`];
  if (plan.swarm_id) key.push(`- swarm_id=${plan.swarm_id}`);
  key.push(`- council_workers=${(plan.council_workers ?? []).length > 0 ? plan.council_workers!.join(", ") : "none"}`);
  key.push(`- host_vendor_family=${dash(plan.host_vendor_family)}`);
  const free = [
    `- summary=${plan.summary}`,
    `- acceptance=${(plan.acceptance ?? []).length > 0 ? plan.acceptance!.join("；") : "none"}`,
  ];
  return [
    { title: "Council plan:", critical: true, lines: key },
    { title: "Plan details:", critical: false, lines: free },
  ];
}

// --- poly_swarm(action="teams" | "attach" | "reopen" | "new_wave") --------

export interface TeamListRow {
  team: { id: string; name: string; repo_root: string; status: string; active_swarm_id: string | null };
  wave_count?: number;
  bound_conversations?: number;
  is_bound_to_current?: boolean;
}

export function formatTeamsListText(teams: ReadonlyArray<TeamListRow>): TextSection[] {
  return [{
    title: `Teams (${teams.length}):`,
    critical: true,
    lines: teams.map((row) =>
      `- team_id=${row.team.id} · ${row.team.name} · repo_root=${row.team.repo_root} · status=${row.team.status} · active_swarm_id=${dash(row.team.active_swarm_id)} · waves=${row.wave_count ?? 0} · bound=${row.bound_conversations ?? 0}${row.is_bound_to_current ? " · bound_to_current" : ""}`),
  }];
}

export interface TeamBindingTextInput {
  team?: { id: string; name: string; repo_root: string; status?: string; active_swarm_id?: string | null } | null;
  swarm?: { id: string; status?: string; base_branch?: string | null } | null;
  binding?: { conversation_id?: string; team_id?: string } | null;
  // Deliberately does NOT consume handoff_context: it embeds raw blackboard
  // messages and acceptance text and may contain secrets/materials. The safe
  // digest below is reconstructed from structured snapshot fields only.
  snapshot?: {
    workers?: Array<{ state?: string }>;
    team_task?: { template?: string; stage?: string; next_actor?: string | null } | null;
  } | null;
}

export function formatTeamBindingText(input: TeamBindingTextInput): TextSection[] {
  const lines: string[] = [];
  if (input.team) {
    lines.push(`- team_id=${input.team.id} · ${input.team.name} · repo_root=${input.team.repo_root}`);
    lines.push(`- team_status=${dash(input.team.status)} · active_swarm_id=${dash(input.team.active_swarm_id)}`);
  }
  if (input.swarm) {
    lines.push(`- swarm_id=${input.swarm.id} · swarm_status=${dash(input.swarm.status)} · base_branch=${dash(input.swarm.base_branch)}`);
  }
  if (input.binding?.conversation_id) lines.push(`- bound_conversation_id=${input.binding.conversation_id}`);
  const workers = input.snapshot?.workers ?? [];
  if (input.snapshot) {
    const stateOf = (state: string) => workers.filter((w) => w.state === state).length;
    lines.push(
      `- member_count=${workers.length} · working=${stateOf("working")} · done=${stateOf("done")} · blocked=${stateOf("blocked")}`,
    );
  }
  const task = input.snapshot?.team_task;
  if (task) {
    lines.push(`- team_task=${dash(task.template)}/${dash(task.stage)} · next_actor=${dash(task.next_actor)}`);
  }
  if (lines.length === 0) lines.push("- (no team binding details)");
  return [{ title: "Team binding:", critical: true, lines }];
}

// --- poly_workflow_route ---------------------------------------------------

export interface WorkflowRouteSeatText {
  name: string;
  backend: string;
  role?: string;
  slot?: string;
  step?: string;
}

export interface WorkflowRouteTextInput {
  inline_patch_limit_bytes?: number;
  workflow_id?: string | null;
  status: string;
  reason?: string;
  preview_id?: string;
  swarm_id?: string | null;
  run_id?: string;
  team_id?: string | null;
  question?: string;
  next_step?: string;
  next_workflow_id?: string;
  gaps?: string[];
  error?: string;
  seats?: WorkflowRouteSeatText[];
}

export function formatWorkflowRouteText(result: WorkflowRouteTextInput): TextSection[] {
  // Key ids/status first; free text (reason/question/error/gaps) last.
  const key = [`- workflow_id=${dash(result.workflow_id)} · status=${result.status}`];
  if (result.preview_id) key.push(`- preview_id=${result.preview_id}`);
  if (result.swarm_id) key.push(`- swarm_id=${result.swarm_id}`);
  if (result.run_id) key.push(`- run_id=${result.run_id}`);
  if (result.team_id) key.push(`- team_id=${result.team_id}`);
  if (result.next_workflow_id) key.push(`- next_workflow_id=${result.next_workflow_id}`);
  if (result.inline_patch_limit_bytes) key.push(`- review=fixed_commit_diff · inline_patch_limit_bytes=${result.inline_patch_limit_bytes} (complete; measured after commit)`);
  const sections: TextSection[] = [{ title: "Workflow route:", critical: true, lines: key }];
  if (result.seats && result.seats.length > 0) {
    sections.push({
      title: "Planned seats:",
      critical: true,
      lines: result.seats.map((seat) => {
        const label = seat.slot ?? seat.step ?? seat.role ?? "seat";
        return `- ${label}: ${seat.name} · backend=${seat.backend}${seat.role ? ` · role=${seat.role}` : ""}`;
      }),
    });
  }
  const details: string[] = [];
  if (result.reason) details.push(`- reason=${result.reason}`);
  if (result.next_step) details.push(`- next_step=${result.next_step}`);
  if (result.question) details.push(`- question=${result.question}`);
  if (result.error) details.push(`- error=${result.error}`);
  for (const gap of result.gaps ?? []) details.push(`- gap=${gap}`);
  if (details.length > 0) sections.push({ title: "Route details:", critical: false, lines: details });
  return sections;
}

// --- poly_development_plan -------------------------------------------------

export interface DevelopmentReviewText {
  id?: string;
  scope?: string;
  patch_bytes?: number;
  block_reason?: string;
  attempt?: number;
  staff_id?: string;
  required?: boolean;
  state: string;
  sha?: string;
}

export interface DevelopmentTaskText {
  id: string;
  title?: string;
  author_staff_id?: string;
  workspace_mode?: string;
  depends_on?: string[];
  initial_dispatch?: InitialDispatch;
  state: string;
  sha?: string;
  reviews?: DevelopmentReviewText[];
}

export interface DevelopmentPlanTextInput {
  state: string;
  preview_id?: string;
  preview_seats?: DevelopmentPreviewSeat[];
  agent_contracts?: DevelopmentAgentContract[];
  review_policy?: typeof developmentReviewPolicy;
  pending_actions?: DevelopmentAttention[];
  run_id?: string;
  swarm_id?: string;
  title?: string;
  candidate_sha?: string;
  verified?: boolean;
  error?: string;
  tasks?: DevelopmentTaskText[];
  integration_reviews?: DevelopmentReviewText[];
}

function reviewDetail(r: DevelopmentReviewText, suggested: boolean): string {
  return `${r.id ? ` · review_id=${r.id}` : ""}${r.attempt != null ? ` · attempt=${r.attempt}` : ""}` +
    `${r.patch_bytes != null ? ` · patch_bytes=${r.patch_bytes}` : ""}${r.block_reason ? ` · block=${r.block_reason}` : ""}` +
    (suggested ? ` · required=${Boolean(r.required)} · scope=${JSON.stringify(r.scope ?? "")}` : "");
}

function reviewStateOf(reviews: DevelopmentReviewText[] | undefined, suggested: boolean): string {
  if (!reviews || reviews.length === 0) return "none";
  return reviews.map((r) => `${r.staff_id ?? "reviewer"}:${r.state}${r.sha ? `@${r.sha.slice(0, 12)}` : ""}${reviewDetail(r, suggested)}`).join(", ");
}

function initialDispatchText(task: DevelopmentTaskText): string {
  const hint = task.initial_dispatch;
  if (!hint) return "";
  const detail = hint.kind === "dependencies" ? task.depends_on?.join(",")
    : hint.kind === "author_busy" ? hint.task_id : hint.kind === "author_limit" ? hint.limit : null;
  return ` · author=${dash(task.author_staff_id)} · workspace=${dash(task.workspace_mode)} · initial=${hint.kind}${detail ? `:${detail}` : ""}`;
}

export function formatDevelopmentPlanText(input: DevelopmentPlanTextInput): TextSection[] {
  // Key ids/state first; long title/error are single-line truncated and emitted last.
  const key = [`- state=${input.state}`];
  if (input.preview_id) key.push(`- preview_id=${input.preview_id}`);
  if (input.run_id) key.push(`- run_id=${input.run_id}`);
  if (input.swarm_id) key.push(`- swarm_id=${input.swarm_id}`);
  if (input.candidate_sha) key.push(`- candidate_sha=${input.candidate_sha}`);
  const suggested = input.state === "suggested";
  if (suggested) key.push("- Draft only. Apply the seat IDs and reviews to the original tasks, retain private inputs, then preview. No workers started.");
  if (input.review_policy) key.push(`- review=fixed_commit_diff · commands_allowed=false · patch_limit_bytes=${input.review_policy.patch_limit_bytes} · trigger_limit_bytes=${input.review_policy.trigger_limit_bytes} · integration=base_to_candidate (measured after commit)`);
  key.push(`- verified=${Boolean(input.verified)}`);
  const sections: TextSection[] = [{ title: "Development plan:", critical: true, lines: key }];
  if (input.pending_actions?.length) sections.push({ title: "Pending actions:", critical: true,
    lines: input.pending_actions.map(a => `- next=${a.next} · owner=${a.owner}` +
      `${a.task_id ? ` · task_id=${a.task_id}` : ""}${a.review_id ? ` · review_id=${a.review_id}` : ""}` +
      `${a.staff_id ? ` · staff_id=${a.staff_id}` : ""}${a.required != null ? ` · required=${a.required}` : ""}` +
      `${a.attempt != null ? ` · attempt=${a.attempt}` : ""}${a.trigger ? ` · trigger=${a.trigger}` : ""}${a.sha ? ` · sha=${a.sha}` : ""}`) });
  if (input.tasks && input.tasks.length > 0) {
    sections.push({
      title: `Tasks (${input.tasks.length}):`,
      critical: true,
      lines: input.tasks.map((t) =>
        `- task_id=${t.id} · state=${t.state}${initialDispatchText(t)}${t.sha ? ` · candidate_sha=${t.sha}` : ""} · reviews=${reviewStateOf(t.reviews, suggested)}${t.title ? ` · title=${safeTruncateUtf8(t.title, 160)}` : ""}`),
    });
  }
  if (input.integration_reviews && input.integration_reviews.length > 0) {
    sections.push({
      title: "Integration reviews:",
      critical: true,
      lines: input.integration_reviews.map((r) =>
        `- ${r.staff_id ?? "reviewer"}${r.required ? " (required)" : ""} · state=${r.state}${r.sha ? ` · candidate_sha=${r.sha}` : ""}${reviewDetail(r, suggested)}`),
    });
  }
  if (input.preview_seats?.length) {
    const contracts = new Map(input.agent_contracts?.map(c => [c.staff_id, c]));
    sections.push({
      title: "Planned agents (first batch estimated; no workers started or capacity reserved):",
      lines: input.preview_seats.map(s => {
        const c = contracts.get(s.staff_id);
        return `- staff_id=${s.staff_id} · backend=${s.backend} · model=${dash(s.model, "(default)")} · effort=${dash(s.effort)}` +
          (c ? ` · protocol=${c.protocol} · supports_resume=${c.supports_resume} · approval_bridge=${c.approval_bridge}` + (c.commit_qualified
            ? ` · git_commit_new=${c.commit_qualified.new} · git_commit_resumed=${c.commit_qualified.resumed}`
            : ` · readonly=${dash(c.readonly_tier)}`) : "");
      }),
    });
  }
  const notes: string[] = [];
  if (input.title) notes.push(`- title=${safeTruncateUtf8(input.title, 200)}`);
  if (input.error) notes.push(`- error=${safeTruncateUtf8(input.error, 600)}`);
  if (notes.length > 0) sections.push({ title: "Notes:", critical: false, lines: notes });
  return sections;
}

// --- poly_team_workflow_default -------------------------------------------

export interface TeamWorkflowDefaultTextInput {
  team_id: string;
  workflow_id: string;
  enabled: boolean;
  revision: number;
  draft?: {
    template_id?: string;
    steps?: Array<{ id: string; enabled?: boolean; staff_id?: string | null }>;
  } | null;
  seats?: Array<{ id: string; name: string; backend?: string }>;
}

export function formatTeamWorkflowDefaultText(input: TeamWorkflowDefaultTextInput): TextSection[] {
  const header = [
    `- team_id=${input.team_id} · workflow_id=${input.workflow_id} · enabled=${input.enabled} · revision=${input.revision}`,
  ];
  if (input.draft?.template_id) header.push(`- template_id=${input.draft.template_id}`);
  const sections: TextSection[] = [{ title: "Team workflow default:", critical: true, lines: header }];
  const steps = input.draft?.steps ?? [];
  if (steps.length > 0) {
    sections.push({
      title: `Step assignments (${steps.length}):`,
      critical: true,
      lines: steps.map((step) =>
        `- step_id=${step.id} · enabled=${Boolean(step.enabled)} · staff_id=${dash(step.staff_id)}`),
    });
  }
  if (input.seats && input.seats.length > 0) {
    sections.push({
      title: "Eligible seats:",
      critical: true,
      lines: input.seats.map((seat) => `- staff_id=${seat.id} · ${seat.name}${seat.backend ? ` · backend=${seat.backend}` : ""}`),
    });
  }
  return sections;
}

// --- poly_deliverable_workflow --------------------------------------------

export interface DeliverableWorkflowTextInput {
  swarm_id: string;
  op: string;
  revision?: number;
  template_id?: string;
  status?: string;
  run_id?: string;
  route_workflow_id?: string;
  seats?: Array<{ id: string; name: string; backend?: string }>;
}

export function formatDeliverableWorkflowText(input: DeliverableWorkflowTextInput): TextSection[] {
  const header = [
    `- swarm_id=${input.swarm_id} · op=${input.op} · revision=${input.revision ?? 0}`,
    `- template_id=${dash(input.template_id)} · status=${dash(input.status)}`,
  ];
  if (input.route_workflow_id) header.push(`- route_workflow_id=${input.route_workflow_id}`);
  if (input.run_id) header.push(`- run_id=${input.run_id}`);
  const sections: TextSection[] = [{ title: "Deliverable workflow:", critical: true, lines: header }];
  if (input.seats && input.seats.length > 0) {
    sections.push({
      title: "Available seats:",
      critical: true,
      lines: input.seats.map((seat) => `- staff_id=${seat.id} · ${seat.name}${seat.backend ? ` · backend=${seat.backend}` : ""}`),
    });
  }
  return sections;
}

// --- poly_swarm_schedule ---------------------------------------------------

export interface ScheduleSeatText {
  staff_id: string;
  name: string;
  backend: string;
  model: string | null;
  company_id: string | null;
  role: string;
}

export interface SchedulePlanTextInput {
  strategy?: string;
  effective_strategy?: string;
  task?: string;
  risk?: string;
  primary?: ScheduleSeatText | null;
  reviewer?: ScheduleSeatText | null;
  reasons?: string[];
  excluded?: Array<{ staff_id: string; reason: string }>;
}

function scheduleSeatLine(label: string, seat: ScheduleSeatText, state?: string): string {
  return `- ${label}: staff_id=${seat.staff_id} · ${seat.name} · backend=${seat.backend} · model=${dash(seat.model)} · company_id=${dash(seat.company_id)} · role=${seat.role}${state ? ` · state=${state}` : ""}`;
}

export function formatSchedulePlanText(plan: SchedulePlanTextInput): TextSection[] {
  const header = [
    `- strategy=${dash(plan.strategy)} · effective_strategy=${dash(plan.effective_strategy)} · task=${dash(plan.task)} · risk=${dash(plan.risk)}`,
  ];
  const seats: string[] = [];
  if (plan.primary) seats.push(scheduleSeatLine("primary", plan.primary));
  if (plan.reviewer) seats.push(scheduleSeatLine("reviewer", plan.reviewer));
  if (seats.length === 0) seats.push("- seats: (none selected)");
  const sections: TextSection[] = [
    { title: "Schedule plan:", critical: true, lines: header },
    { title: "Selected seats:", critical: true, lines: seats },
  ];
  if (plan.reasons && plan.reasons.length > 0) {
    sections.push({ title: "Reasons:", critical: false, lines: plan.reasons.map((reason) => `- ${reason}`) });
  }
  if (plan.excluded && plan.excluded.length > 0) {
    sections.push({
      title: "Excluded:",
      critical: false,
      lines: plan.excluded.slice(0, OPTION_COUNT * 5).map((item) => `- staff_id=${item.staff_id} · reason=${item.reason}`),
    });
  }
  return sections;
}

export interface ScheduleReceiptTextInput {
  status: string;
  swarm_id?: string | null;
  error?: string;
  plan: SchedulePlanTextInput;
  workers?: string[];
  // Optional fallback; callers should pass the actually-fetched snapshot to the
  // second argument. The dispatch receipt itself never carries a snapshot.
  snapshot?: ScheduleSnapshotText | null;
}

export interface ScheduleSnapshotText {
  workers?: Array<{ name?: string; state?: string }>;
}

function workerStateFor(snapshot: ScheduleSnapshotText | null | undefined, workerName: string | undefined): string | undefined {
  if (!workerName || !snapshot?.workers) return undefined;
  return snapshot.workers.find((w) => w.name === workerName)?.state;
}

export function formatScheduleReceiptText(
  receipt: ScheduleReceiptTextInput,
  snapshot?: ScheduleSnapshotText | null,
): TextSection[] {
  const resolvedSnapshot = snapshot ?? receipt.snapshot;
  const header = [`- status=${receipt.status}`];
  if (receipt.swarm_id) header.push(`- swarm_id=${receipt.swarm_id}`);
  const seats: string[] = [];
  const [primaryWorker, reviewerWorker] = receipt.workers ?? [];
  if (receipt.plan.primary) seats.push(scheduleSeatLine("primary", receipt.plan.primary, workerStateFor(resolvedSnapshot, primaryWorker)));
  if (receipt.plan.reviewer) seats.push(scheduleSeatLine("reviewer", receipt.plan.reviewer, workerStateFor(resolvedSnapshot, reviewerWorker)));
  if (seats.length === 0) seats.push("- seats: (none)");
  const sections: TextSection[] = [
    { title: "Schedule dispatch:", critical: true, lines: header },
    { title: "Seats:", critical: true, lines: seats },
  ];
  if (receipt.error) sections.push({ title: "Dispatch error:", critical: false, lines: [`- error=${receipt.error}`] });
  return sections;
}
