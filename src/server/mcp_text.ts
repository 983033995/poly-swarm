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
// - The appended summary is capped at MCP_TEXT_SUMMARY_MAX_BYTES (16 KiB) and,
//   when structuredContent is also returned, the combined payload stays within
//   the shared 28 KiB MCP result budget.
// - Oversized output is truncated line-by-line with an explicit omission marker;
//   the leading compatibility prefix is preserved verbatim.

import {
  DEFAULT_MCP_RESULT_MAX_BYTES,
  measureMcpPayloadBytes,
  safeTruncateUtf8,
} from "./mcp_budget.js";

export const MCP_TEXT_SUMMARY_MAX_BYTES = 16 * 1024;

export interface TextSection {
  title?: string;
  lines: string[];
}

const OPTION_COUNT = 3;

/** Serialized (JSON-escaped) UTF-8 byte size of a text block, as the host receives it. */
function serializedTextBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8");
}

/** Byte budget reserved so an explicit omission marker can always be appended. */
const OMISSION_MARKER_RESERVE = 200;
const STRUCTURED_OVERFLOW_MARKER =
  "\n…[structured payload alone exceeds the 28 KiB MCP budget; keeping key identifiers only. Open the workbench for the full view]";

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
 * Budget is measured on the serialized (JSON-escaped) payload, not raw code
 * points: escaping backslashes/quotes doubles their wire size. The summary is
 * capped at `maxBytes` (16 KiB) of serialized text and, when structuredContent
 * is also returned, the combined payload stays within the shared 28 KiB MCP
 * result budget whenever the structuredContent itself leaves room for it.
 *
 * When structuredContent alone already consumes the 28 KiB budget, the total
 * cap cannot be met without mutating that contract, which this helper never
 * does. That boundary is handled explicitly: the compatibility prefix plus a
 * visible structured-overflow marker is returned instead of silently emitting
 * an over-budget result with no disclosure.
 */
export function buildModelText(
  baseText: string,
  sections: TextSection[],
  opts: { maxBytes?: number; structuredContent?: Record<string, unknown> } = {},
): string {
  const maxBytes = opts.maxBytes ?? MCP_TEXT_SUMMARY_MAX_BYTES;
  const structured = opts.structuredContent;
  const structuredAloneOverBudget =
    Boolean(structured) && measureMcpPayloadBytes("", structured) > DEFAULT_MCP_RESULT_MAX_BYTES;
  const combinedFits = (text: string): boolean =>
    !structured || measureMcpPayloadBytes(text, structured) <= DEFAULT_MCP_RESULT_MAX_BYTES;
  const reserve = "x".repeat(OMISSION_MARKER_RESERVE);
  const fits = (text: string): boolean => {
    if (serializedTextBytes(text) > maxBytes) return false;
    if (!structured) return true;
    // structuredContent alone already consumes the combined cap: the cap is
    // unattainable without mutating that contract. Keep key identifiers within
    // the serialized text budget and disclose the boundary explicitly below.
    if (structuredAloneOverBudget) return serializedTextBytes(`${text}${reserve}`) <= maxBytes;
    // Keep room for the omission marker in the combined budget.
    return combinedFits(`${text}${reserve}`);
  };

  const base = baseText.trimEnd();
  const blocks: string[] = [];
  for (const section of sections) {
    if (section.title) blocks.push(section.title);
    for (const line of section.lines) blocks.push(line);
  }

  const kept: string[] = [];
  let omitted = 0;
  for (let i = 0; i < blocks.length; i++) {
    const candidate = kept.length > 0 ? `${kept.join("\n")}\n${blocks[i]!}` : blocks[i]!;
    const text = base ? `${base}\n${candidate}` : candidate;
    if (!fits(text)) {
      omitted = blocks.length - i;
      break;
    }
    kept.push(blocks[i]!);
  }

  const renderKept = (): string => {
    const body = kept.join("\n");
    return base && body ? `${base}\n${body}` : base || body;
  };

  if (structuredAloneOverBudget && blocks.length > 0) {
    // StructuredContent is preserved; show the key identifiers we kept plus an
    // explicit boundary marker instead of silently exceeding the combined cap.
    return clampSerializedText(`${renderKept()}${STRUCTURED_OVERFLOW_MARKER}`, maxBytes);
  }

  let text = renderKept();
  if (omitted > 0) {
    let count = omitted;
    let settled = false;
    while (!settled) {
      const candidate = `${text}${omissionMarker(count)}`;
      if (serializedTextBytes(candidate) <= maxBytes && combinedFits(candidate)) {
        text = candidate;
        settled = true;
        break;
      }
      if (kept.length > 0) {
        kept.pop();
        count += 1;
        text = renderKept();
        continue;
      }
      // No content lines left: try the marker without the base prefix.
      const markerOnly = omissionMarker(count);
      if (serializedTextBytes(markerOnly) <= maxBytes && combinedFits(markerOnly)) {
        text = markerOnly;
        settled = true;
        break;
      }
      // Last resort: keep the explicit marker (never go silent) and clamp text.
      text = clampSerializedText(`${text}${omissionMarker(count)}`, maxBytes);
      settled = true;
    }
  } else {
    text = clampSerializedText(text, maxBytes);
  }
  return text;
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
      lines: [
        `- routing_enabled=${input.routing_enabled}`,
        `- mode=${input.mode}`,
        `- council.enabled=${council.enabled}`,
        `- council_mode=${dash(council.mode)}`,
        `- host_participates=${dash(council.host_participates)} · host=${dash(council.host_context?.host)} · host_vendor_family=${dash(council.host_context?.vendor_family)}`,
      ],
    },
    { title: "Selected external seats:", lines: selected },
    ...(skipped.length > 0 ? [{ title: "Skipped candidates:", lines: skipped }] : []),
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
  const lines = [
    `- plan_id=${plan.plan_id} · revision=${plan.revision}`,
    `- summary=${plan.summary}`,
    `- acceptance=${(plan.acceptance ?? []).length > 0 ? plan.acceptance!.join("；") : "none"}`,
    `- council_workers=${(plan.council_workers ?? []).length > 0 ? plan.council_workers!.join(", ") : "none"}`,
    `- host_vendor_family=${dash(plan.host_vendor_family)}`,
  ];
  if (plan.swarm_id) lines.push(`- swarm_id=${plan.swarm_id}`);
  return [{ title: "Council plan:", lines }];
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
  return [{ title: "Team binding:", lines }];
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
  const lines = [
    `- workflow_id=${dash(result.workflow_id)} · status=${result.status}`,
    `- reason=${dash(result.reason)}`,
  ];
  if (result.preview_id) lines.push(`- preview_id=${result.preview_id}`);
  if (result.swarm_id) lines.push(`- swarm_id=${result.swarm_id}`);
  if (result.run_id) lines.push(`- run_id=${result.run_id}`);
  if (result.team_id) lines.push(`- team_id=${result.team_id}`);
  if (result.next_step) lines.push(`- next_step=${result.next_step}`);
  if (result.next_workflow_id) lines.push(`- next_workflow_id=${result.next_workflow_id}`);
  if (result.question) lines.push(`- question=${result.question}`);
  if (result.error) lines.push(`- error=${result.error}`);
  for (const gap of result.gaps ?? []) lines.push(`- gap=${gap}`);
  const sections: TextSection[] = [{ title: "Workflow route:", lines }];
  if (result.seats && result.seats.length > 0) {
    sections.push({
      title: "Planned seats:",
      lines: result.seats.map((seat) => {
        const label = seat.slot ?? seat.step ?? seat.role ?? "seat";
        return `- ${label}: ${seat.name} · backend=${seat.backend}${seat.role ? ` · role=${seat.role}` : ""}`;
      }),
    });
  }
  return sections;
}

// --- poly_development_plan -------------------------------------------------

export interface DevelopmentReviewText {
  staff_id?: string;
  required?: boolean;
  state: string;
  sha?: string;
}

export interface DevelopmentTaskText {
  id: string;
  title?: string;
  state: string;
  sha?: string;
  reviews?: DevelopmentReviewText[];
}

export interface DevelopmentPlanTextInput {
  state: string;
  preview_id?: string;
  run_id?: string;
  swarm_id?: string;
  title?: string;
  candidate_sha?: string;
  verified?: boolean;
  error?: string;
  tasks?: DevelopmentTaskText[];
  integration_reviews?: DevelopmentReviewText[];
}

function reviewStateOf(reviews: DevelopmentReviewText[] | undefined): string {
  if (!reviews || reviews.length === 0) return "none";
  return reviews.map((r) => `${r.staff_id ?? "reviewer"}:${r.state}${r.sha ? `@${r.sha.slice(0, 12)}` : ""}`).join(", ");
}

export function formatDevelopmentPlanText(input: DevelopmentPlanTextInput): TextSection[] {
  const header: string[] = [
    `- state=${input.state}${input.title ? ` · ${input.title}` : ""}`,
  ];
  if (input.preview_id) header.push(`- preview_id=${input.preview_id}`);
  if (input.run_id) header.push(`- run_id=${input.run_id}`);
  if (input.swarm_id) header.push(`- swarm_id=${input.swarm_id}`);
  if (input.candidate_sha) header.push(`- candidate_sha=${input.candidate_sha}`);
  header.push(`- verified=${Boolean(input.verified)}`);
  if (input.error) header.push(`- error=${input.error}`);
  const sections: TextSection[] = [{ title: "Development plan:", lines: header }];
  if (input.tasks && input.tasks.length > 0) {
    sections.push({
      title: `Tasks (${input.tasks.length}):`,
      lines: input.tasks.map((t) =>
        `- task_id=${t.id} · ${dash(t.title)} · state=${t.state}${t.sha ? ` · candidate_sha=${t.sha}` : ""} · reviews=${reviewStateOf(t.reviews)}`),
    });
  }
  if (input.integration_reviews && input.integration_reviews.length > 0) {
    sections.push({
      title: "Integration reviews:",
      lines: input.integration_reviews.map((r) =>
        `- ${r.staff_id ?? "reviewer"}${r.required ? " (required)" : ""} · state=${r.state}${r.sha ? ` · candidate_sha=${r.sha}` : ""}`),
    });
  }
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
  const sections: TextSection[] = [{ title: "Team workflow default:", lines: header }];
  const steps = input.draft?.steps ?? [];
  if (steps.length > 0) {
    sections.push({
      title: `Step assignments (${steps.length}):`,
      lines: steps.map((step) =>
        `- step_id=${step.id} · enabled=${Boolean(step.enabled)} · staff_id=${dash(step.staff_id)}`),
    });
  }
  if (input.seats && input.seats.length > 0) {
    sections.push({
      title: "Eligible seats:",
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
  const sections: TextSection[] = [{ title: "Deliverable workflow:", lines: header }];
  if (input.seats && input.seats.length > 0) {
    sections.push({
      title: "Available seats:",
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
  const sections: TextSection[] = [{ title: "Schedule plan:", lines: header }, { title: "Selected seats:", lines: seats }];
  if (plan.reasons && plan.reasons.length > 0) {
    sections.push({ title: "Reasons:", lines: plan.reasons.map((reason) => `- ${reason}`) });
  }
  if (plan.excluded && plan.excluded.length > 0) {
    sections.push({
      title: "Excluded:",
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
  if (receipt.error) header.push(`- error=${receipt.error}`);
  const seats: string[] = [];
  const [primaryWorker, reviewerWorker] = receipt.workers ?? [];
  if (receipt.plan.primary) seats.push(scheduleSeatLine("primary", receipt.plan.primary, workerStateFor(resolvedSnapshot, primaryWorker)));
  if (receipt.plan.reviewer) seats.push(scheduleSeatLine("reviewer", receipt.plan.reviewer, workerStateFor(resolvedSnapshot, reviewerWorker)));
  if (seats.length === 0) seats.push("- seats: (none)");
  return [
    { title: "Schedule dispatch:", lines: header },
    { title: "Seats:", lines: seats },
  ];
}
