import { accessDescription } from "../shared/worker_access.js";
import { buildConversationBlocks, coalesceEvents, extractTurnPrompt, formatToolPayload, isMissingReadFileResult, summarizeToolStep, type CoalescedEvent, type ConversationBlock } from "./trace_model.js";

import type {
  ActiveRiskItem,
  CapabilityTag,
  BoardMessage,
  DashboardSnapshot,
  FinishBlockItem,
  SessionTurnUsageItem,
  SwarmRecord,
  TeamRecord,
  TurnRecord,
  UsageBreakdownSummary,
  WorkerDetailPayload,
  WorkerEvent,
  WorkerRole,
  WorkerSummary,
  WorkspaceDiffResult,
} from "../shared/types.js";
import { nativeHostLabel, type NativeExecution } from "../shared/native.js";
import { BACKEND_COLORS, renderChatIdentityAvatar, renderEmployeeAvatarSvg, renderMiniOfficeSvg } from "./avatars_3d.js";
import { getLanguage, getPreferences, t } from "./i18n.js";
import { esc } from "./markdown.js";
import { renderChatPrompt, renderChatText } from "./chat_bubbles.js";
import { nativeMembers, nativeStateLabel, nativeUsageLabel, renderNativeExecutions } from "./native_view.js";
import {
  actorDisplayName,
  buildMentionLabelMap,
  buildSwarmRiskSummary,
  deriveOkrTree,
  duplicateWorkerDisplayNames,
  filterWorkersByStatus,
  filterWorkersForReviewTab,
  formatWorkerActivity,
  groupBlackboard,
  isBoardRiskResolved,
  policyLayerShortLabel,
  projectDeliverables,
  projectTeamTaskCard,
  summarizeDeliveryProgress,
  workerAvatarId,
  workerDisplayName,
  workerHasCustomDisplayName,
  workerHeadingLabel,
  workerLifecycleBadge,
  workerMatchesFilter,
  workerSeatFinished,
  workerStatusGroup,
  workerTitleWithSeat,
  type BlackboardSection,
  type ReviewTab,
  type WorkbenchStatusFilter,
} from "./swarm_view_model.js";
import type { StaffRosterMember } from "../shared/types.js";

const label = (key: string) => esc(t(key));
const words = (zh: string, en: string) => esc(getLanguage() === "en" ? en : zh);
const money = (value: number) => "$" + value.toFixed(4);
const color = (backend: string) => esc(BACKEND_COLORS[backend] ?? BACKEND_COLORS.mock!);
const date = (time: number) => esc(new Date(time).toLocaleString(getLanguage()));
export function buttonAttrs(action: string, classes = "btn btn-sm-pad"): string {
  return `type="button" class="${esc(classes)}" data-action="${esc(action)}"`;
}
const jump = (seq: number, text = `#${seq}`, title?: string) =>
  `<button ${buttonAttrs("scroll-seq", "link-btn")} data-seq="${esc(seq)}"${title ? ` title="${esc(title)}"` : ""}>${esc(text)}</button>`;
const avatar = (w: WorkerSummary, size: number, animated = false, staffRoster?: readonly StaffRosterMember[] | null) =>
  renderEmployeeAvatarSvg({
    backend: w.backend,
    avatar: workerAvatarId(w, staffRoster),
    model: w.model,
    name: workerDisplayName(w, staffRoster),
    role: w.role,
    size,
    animated,
  });
const statusKeys = { working: "running", waiting: "idle", error: "error", stopped: "stopped", killed: "killed", planned: "planned" };

const pendingBadge = (count: number | undefined): string =>
  (count ?? 0) > 0
    ? `<span class="approval-badge">${label("pendingApproval")} ${esc(count)}</span>`
    : "";

interface LifecycleBadgeText {
  text: string;
  tone: "ok" | "warn" | "err" | "info" | "muted" | "";
}

/** Role-aware status text; writers/verifiers/researchers each read their own lifecycle. */
function lifecycleBadgeText(key: string, count: number | null): LifecycleBadgeText {
  const zh = getLanguage() !== "en";
  const n = count ?? 0;
  switch (key) {
    case "merged":
      return { text: zh ? (n > 1 ? `已合入 ×${n}` : "已合入") : (n > 1 ? `Merged ×${n}` : "Merged"), tone: "ok" };
    case "merged_new":
      return {
        text: zh ? `已合入 ×${Math.max(1, n)} · 新改动待审` : `Merged ×${Math.max(1, n)} · new changes`,
        tone: "warn",
      };
    case "approved":
      return { text: zh ? "审校通过·待合入" : "Approved · ready to merge", tone: "ok" };
    case "submitted":
      return { text: zh ? "待审校" : "Awaiting review", tone: "info" };
    case "changes_requested":
      return { text: zh ? "需返修" : "Changes requested", tone: "err" };
    case "unsubmitted_draft":
      return { text: zh ? "未提交草稿" : "Unsubmitted draft", tone: "warn" };
    case "coding":
      return { text: zh ? "编码中" : "Coding", tone: "info" };
    case "superseded":
      return { text: zh ? "已接替" : "Superseded", tone: "muted" };
    case "discarded":
      return { text: zh ? "已废弃" : "Discarded", tone: "muted" };
    case "retired":
      return { text: zh ? "已退役" : "Retired", tone: "muted" };
    case "killed":
      return { text: t("killed"), tone: "muted" };
    case "error":
      return { text: t("error"), tone: "err" };
    case "stopped":
      return { text: t("stopped"), tone: "warn" };
    case "verifying":
      return { text: zh ? "审校中" : "Reviewing", tone: "info" };
    case "review_passed":
      return { text: zh ? "已放行" : "Passed", tone: "ok" };
    case "review_failed":
      return { text: zh ? "已退回" : "Returned", tone: "err" };
    case "verifier_done":
      return { text: zh ? "审校已完成" : "Review complete", tone: "muted" };
    case "researching":
      return { text: zh ? "调研中" : "Researching", tone: "info" };
    case "research_done":
      return { text: zh ? "已结项" : "Concluded", tone: "muted" };
    default:
      return { text: t("waiting"), tone: "" };
  }
}

function renderLifecycleBadge(w: WorkerSummary, snap: DashboardSnapshot): string {
  const badge = workerLifecycleBadge(w, snap);
  const info = lifecycleBadgeText(badge.key, badge.count);
  return `<span class="status-badge lifecycle-badge tone-${info.tone || "neutral"}">${esc(info.text)}</span>`;
}

function renderRiskLines(risks: ActiveRiskItem[], opts: { readOnly: boolean; workers: WorkerSummary[]; staffRoster?: readonly StaffRosterMember[] | null }): string {
  const dups = duplicateWorkerDisplayNames(opts.workers, opts.staffRoster);
  return risks.map((risk) => {
    const worker = risk.worker_name ? opts.workers.find((w) => w.name === risk.worker_name) : undefined;
    const name = worker
      ? esc(workerHeadingLabel(worker, opts.staffRoster, dups))
      : risk.worker_name ? `@${esc(risk.worker_name)}` : risk.backend ? esc(risk.backend) : "";
    const seq = risk.seq ? jump(risk.seq) : "";
    const reassign = risk.kind === "backend_cooling" && !opts.readOnly && risk.backend
      ? opts.workers
        .filter((worker) => worker.backend === risk.backend && worker.state !== "killed")
        .map((worker) => `<button ${buttonAttrs("open-switch", "link-btn")} data-worker="${esc(worker.name)}">${label("reassign")} ${esc(workerHeadingLabel(worker, opts.staffRoster, dups))}</button>`)
        .join("")
      : "";
    const inspect = risk.worker_name
      ? `<button ${buttonAttrs("open-worker-detail", "link-btn")} data-worker="${esc(risk.worker_name)}">${words("查看", "Inspect")} ↗</button>`
      : "";
    return `<div class="risk-line risk-${esc(risk.kind)}"><span>${name ? `${name} · ` : ""}${esc(risk.summary)}</span>${seq}${reassign}${inspect}</div>`;
  }).join("");
}

function renderFinishBlocked(items: FinishBlockItem[] | undefined, discardMode = false, snap?: Pick<DashboardSnapshot, "workers" | "staff_roster">): string {
  if (!items || items.length === 0) return "";
  const showName = (workerName: string) => esc(actorDisplayName(workerName, snap));
  const rowMeta = (item: FinishBlockItem) =>
    `<span>${showName(item.worker_name)} · ${esc(item.reason)}${item.dirty ? ` · ${label("dirty")}` : ""}${item.head_sha ? ` · HEAD ${esc(item.head_sha.slice(0, 10))}` : ""}</span>`;
  const rowActions = (item: FinishBlockItem) =>
    item.suggested_actions.length ? `<small class="muted">${esc(item.suggested_actions.join(" · "))}</small>` : "";
  const discardRows = items.map((item) => `<li>
<label class="finish-block-pick">
<input type="checkbox" name="finish-discard-worker" value="${esc(item.worker_name)}" data-expected-head="${esc(item.head_sha ?? "")}">
${rowMeta(item)}
</label>
${rowActions(item)}
</li>`).join("");
  const details = items.map((item) => `<li>${rowMeta(item)}${rowActions(item)}</li>`).join("");
  if (!discardMode) {
    return `<section class="finish-blocked" role="alert">
<strong>${words("关停被阻断", "Close blocked")}</strong>
<p class="muted">${words("请先合入，或明确选择要废弃的工位后再次关闭。", "Merge first, or explicitly choose which seats to discard before closing again.")}</p>
<ul>${details}</ul>
<button ${buttonAttrs("start-finish-discard")}>${words("选择要废弃的工位", "Choose seats to discard")}</button>
</section>`;
  }
  return `<section class="finish-blocked" role="alert">
<strong>${words("确认废弃未合入工位", "Confirm discarding unmerged seats")}</strong>
<p class="muted">${words("只有勾选并填写原因的工位会被丢弃其未合入改动；未勾选的工位仍会阻止关停。", "Only checked seats with a reason will have their unmerged work discarded. Unchecked seats still block closing.")}</p>
<ul class="finish-block-picks">${discardRows}</ul>
<label class="finish-discard-reason">${words("废弃原因", "Discard reason")}
<input id="finish-discard-reason" class="input-sm" required maxlength="200" placeholder="${words("例如：方案已废弃，由下一轮重做", "e.g. superseded by the next wave")}">
</label>
<div class="pill-row">
<button ${buttonAttrs("confirm-finish-discard", "btn btn-sm-pad btn-primary")}>${words("确认废弃所选并关停", "Discard selected and close")}</button>
<button ${buttonAttrs("cancel-finish-discard")}>${words("取消", "Cancel")}</button>
</div>
</section>`;
}

/** Compact, keyboard-accessible indicator for inline node cards; focuses that member's detail. */
export function renderInlineApprovalBadge(w: WorkerSummary, staffRoster?: readonly StaffRosterMember[] | null): string {
  const disp = workerDisplayName(w, staffRoster);
  return (w.pending_approval_count ?? 0) > 0
    ? `<button type="button" class="node-state st-warn approval-badge" style="margin:4px 8px 6px;cursor:pointer" data-action="approval-focus" data-worker="${esc(w.name)}" aria-label="${label("pendingApproval")} ${esc(disp)} × ${esc(w.pending_approval_count)}">${label("pendingApproval")} ${esc(w.pending_approval_count)}</button>`
    : "";
}

/** Maps a delegated inline click to the member whose sidebar detail should be focused. */
export function inlineApprovalFocusWorker(action: string | undefined, worker: string | undefined): string | null {
  return action === "approval-focus" && worker ? worker : null;
}

/** A queued focus target is bound to the exact binding generation that was active on click. */
export interface InlineQueuedFocus {
  swarmId: string;
  bindEpoch: number;
  worker: string;
}

export interface InlineFocusState {
  swarmId: string | null;
  bindEpoch: number;
  selected: string | null;
  sidebarBusy: boolean;
  pendingFocusWorker: InlineQueuedFocus | null;
  showGuide: boolean;
  readonly workbenchAlive: boolean;
  readonly hasWorkbenchUrl: boolean;
}

export interface InlineFocusIO {
  focus(worker: string): Promise<{ workbench_alive: boolean; seq: number }>;
  openWorkbench(): void;
  render(): void;
}

/**
 * Focuses a worker from an inline approval badge. Always sends a focus request (never
 * short-circuited by the guide state) and coalesces rapid clicks so the most recent
 * target is re-sent after an in-flight request settles. Opens a closed workbench when
 * a URL is available, otherwise falls back to the visible guide.
 */
export async function runApprovalFocus(
  name: string,
  state: InlineFocusState,
  io: InlineFocusIO,
  allowOpen = true,
): Promise<void> {
  const originEpoch = state.bindEpoch;
  const originSwarm = state.swarmId;
  state.selected = name;
  if (state.sidebarBusy) {
    if (state.swarmId) {
      state.pendingFocusWorker = { swarmId: state.swarmId, bindEpoch: state.bindEpoch, worker: name };
    }
    return;
  }
  state.sidebarBusy = true;
  let next: InlineQueuedFocus | null = null;
  let needOpen = false;
  const stillCurrent = () => state.bindEpoch === originEpoch && state.swarmId === originSwarm;
  try {
    const focus = await io.focus(name);
    // A late response from a previous binding (including a switch away and back) is inert.
    if (stillCurrent()) {
      needOpen = !focus.workbench_alive && state.hasWorkbenchUrl;
      state.showGuide = !focus.workbench_alive && !state.hasWorkbenchUrl;
    }
  } catch {
    if (stillCurrent()) state.showGuide = true;
  } finally {
    state.sidebarBusy = false;
    next = drainQueuedFocus(state, () => {});
    io.render();
  }
  if (next && (next.bindEpoch !== originEpoch || next.worker !== name)) {
    // A queued click from another binding is a new focus chain and keeps its own open intent.
    await runApprovalFocus(next.worker, state, io, next.bindEpoch === originEpoch ? allowOpen && !needOpen : true);
  }
  if (needOpen && allowOpen && stillCurrent()) io.openWorkbench();
}

/**
 * Consumes a queued focus target only if it still belongs to the active binding generation.
 * Returns the full target (and clears the queue) or null.
 */
export function drainQueuedFocus(
  holder: { swarmId: string | null; bindEpoch: number; pendingFocusWorker: InlineQueuedFocus | null },
  focus: (worker: string) => void,
): InlineQueuedFocus | null {
  const queued = holder.pendingFocusWorker;
  if (!queued || queued.bindEpoch !== holder.bindEpoch || queued.swarmId !== holder.swarmId) return null;
  holder.pendingFocusWorker = null;
  focus(queued.worker);
  return queued;
}

/**
 * A fullscreen notification is only authoritative when the current binding's own
 * openWorkbench() request was explicitly confirmed as fullscreen. In-flight, stale or
 * unowned notifications cannot expand the workbench.
 */
export function shouldAcceptHostFullscreen(
  displayMode: string | undefined,
  allowedEpoch: number | null,
  currentEpoch: number,
): boolean {
  if (displayMode !== "fullscreen") return true;
  return allowedEpoch !== null && allowedEpoch === currentEpoch;
}

export interface HostFullscreenState {
  hostFullscreen: boolean;
  fullscreenAllowedEpoch: number | null;
  bindEpoch: number;
}

/** Apply a host display-mode notification through the ownership gate. */
export function applyHostDisplayMode(state: HostFullscreenState, displayMode: string | undefined): boolean {
  if (!shouldAcceptHostFullscreen(displayMode, state.fullscreenAllowedEpoch, state.bindEpoch)) {
    state.hostFullscreen = false;
    state.fullscreenAllowedEpoch = null;
    return false;
  }
  if (displayMode) {
    state.hostFullscreen = displayMode === "fullscreen";
    if (!state.hostFullscreen) state.fullscreenAllowedEpoch = null;
  }
  return true;
}

/** Single choke point for workbench expansion: only an authorized, current binding may expand. */
export function isWorkbenchExpansionAuthorized(state: HostFullscreenState): boolean {
  return state.hostFullscreen && state.fullscreenAllowedEpoch !== null && state.fullscreenAllowedEpoch === state.bindEpoch;
}

/** Only a confirmed fullscreen response in the still-current binding grants expansion rights. */
export function confirmFullscreenRequest(
  state: HostFullscreenState,
  requestEpoch: number,
  mode: string,
): boolean {
  if (state.bindEpoch !== requestEpoch) return false;
  const confirmed = mode === "fullscreen";
  state.fullscreenAllowedEpoch = confirmed ? requestEpoch : null;
  state.hostFullscreen = confirmed;
  return confirmed;
}

/** Clears a queued badge click only on a real swarm change; same-swarm polls keep the queue. */
export function clearFocusQueueIfSwarmChanged(
  current: string | null,
  next: string | null,
  holder: { pendingFocusWorker: InlineQueuedFocus | null },
): void {
  if (current === next) return;
  holder.pendingFocusWorker = null;
}

/** Whether a fresh snapshot must repaint before the async worker-detail fetch resolves. */
export function shouldPaintBeforeDetail(fromPoll: boolean, digest: string, lastDigest: string): boolean {
  return !fromPoll || digest !== lastDigest;
}

/** Pure renderer for the pending tool-approval cards of a worker's current running turn. */
export function renderPendingApprovalCards(
  w: WorkerSummary,
  snap: DashboardSnapshot,
  opts: { readOnly?: boolean; history?: boolean; busyApprovalIds?: ReadonlySet<string> } = {},
): string {
  const turn = w.latest_turn;
  if (!turn || turn.status !== "running") return "";
  const items = (snap.pending_approvals ?? []).filter(
    (item) => item.worker_name === w.name && item.status === "pending" && item.turn_id === turn.id,
  );
  if (items.length === 0) return "";
  const locked = Boolean(opts.readOnly || opts.history);
  const cards = items.map((item) => {
    const disabled = locked || Boolean(opts.busyApprovalIds?.has(item.id)) ? "disabled" : "";
    const buttons: string[] = [];
    if (item.can_reject_once) {
      buttons.push(`<button ${buttonAttrs("respond-approval")} data-approval-id="${esc(item.id)}" data-worker="${esc(w.name)}" data-decision="reject_once" data-swarm-id="${esc(item.swarm_id)}" ${disabled}>${label("rejectOnce")}</button>`);
    }
    if (item.can_allow_once) {
      buttons.push(`<button ${buttonAttrs("respond-approval", "btn btn-sm-pad btn-primary")} data-approval-id="${esc(item.id)}" data-worker="${esc(w.name)}" data-decision="allow_once" data-swarm-id="${esc(item.swarm_id)}" ${disabled}>${label("allowOnce")}</button>`);
    }
    return `<article class="approval-card">
      <div class="approval-card-title">${esc(t("toolApprovalTitle"))} · ${esc(item.title)}</div>
      <div class="approval-card-kinds"><span class="badge badge-warn">${esc(item.action_kind)}</span><span class="badge">${label("pendingApproval")}</span></div>
      <pre class="approval-preview">${esc(item.preview)}</pre>
      <small>${label("approvalScope")}</small>
      ${buttons.length ? `<div class="approval-actions">${buttons.join("")}</div>` : ""}
    </article>`;
  });
  return `<section class="approval-list" aria-label="${esc(t("toolApprovalTitle"))}">${cards.join("")}</section>`;
}

/**
 * Re-check a respond-approval click against the freshest snapshot. The DOM button may be stale
 * if a poll replaced the snapshot while the worker-detail request was still in flight.
 */
export function canRespondApproval(
  snap: DashboardSnapshot | null,
  params: { swarmId: string; workerName: string; approvalId: string; decision: "allow_once" | "reject_once" },
  opts: { readOnly?: boolean; busyApprovalIds?: ReadonlySet<string> } = {},
): boolean {
  if (!snap || opts.readOnly || opts.busyApprovalIds?.has(params.approvalId)) return false;
  if (!snap.swarm || snap.swarm.id !== params.swarmId) return false;
  const worker = snap.workers.find((w) => w.name === params.workerName);
  if (!worker) return false;
  const item = (snap.pending_approvals ?? []).find((a) => a.id === params.approvalId);
  if (!item || item.status !== "pending") return false;
  if (item.swarm_id !== params.swarmId || item.worker_name !== params.workerName) return false;
  const turn = worker.latest_turn;
  if (!turn || turn.id !== item.turn_id || turn.status !== "running") return false;
  return params.decision === "allow_once" ? item.can_allow_once : item.can_reject_once;
}

function renderEmployeeCard(worker: WorkerSummary, snap: DashboardSnapshot, animated: boolean, selected = false, dups?: ReadonlySet<string>): string {
  const group = workerStatusGroup(worker, snap);
  const model = worker.model ?? snap.effective_defaults[worker.backend]?.model ?? "CLI";
  const effort = worker.effort ?? snap.effective_defaults[worker.backend]?.effort;
  const resolvedDups = dups ?? duplicateWorkerDisplayNames(snap.workers, snap.staff_roster);
  const heading = workerHeadingLabel(worker, snap.staff_roster, resolvedDups);
  const seatTitle = workerTitleWithSeat(worker, snap.staff_roster);
  return `<button type="button" class="employee-card st-${group}${selected ? " is-selected" : ""}"${selected ? ` aria-current="true"` : ""} style="--company:${color(worker.backend)}" data-seat-source="external" data-action="open-worker-detail" data-worker="${esc(worker.name)}" title="${esc(seatTitle)}">
${avatar(worker, 52, animated, snap.staff_roster)}
<span class="employee-card-copy">
<span class="employee-name-row"><strong>${esc(heading)}</strong><span class="badge">${words("外部 CLI", "External CLI")}</span>${renderLifecycleBadge(worker, snap)}${pendingBadge(worker.pending_approval_count)}${worker.needs_handoff ? `<span class="badge badge-warn">${label("reassigning")}</span>` : ""}</span>
<span class="employee-model" title="${esc(model)}">${esc(worker.backend)} · ${esc(model)}${effort ? ` / ${esc(effort)}` : ""}</span><span class="employee-role">${esc(worker.identity_id || worker.role)}</span>
<span class="employee-activity muted">${getLanguage() === "en" ? esc(worker.latest_event?.title ?? t(statusKeys[worker.state])) : esc(formatWorkerActivity(worker))}</span>
</span>
<span aria-hidden="true">›</span>
</button>`;
}

function nativeBackend(host: NativeExecution["host"]): string {
  return host === "antigravity" || host === "gemini-app" ? "agy" : host;
}

function nativeSourceLabel(execution: NativeExecution): string {
  const source = execution.source === "host_hook" ? "Hook" : words("主 Agent 自报", "Host report");
  const origin = execution.origin === "delegated" ? words("Poly Swarm 委派", "Poly Swarm delegated") : words("宿主发现", "Host observed");
  return `${source} · ${origin}`;
}

function nativeDisplayName(execution: NativeExecution): string {
  return execution.name.trim() || execution.agent_id || words("未命名原生子席", "Unnamed native seat");
}

function nativeTask(execution: NativeExecution): string {
  const selfReport = [...(execution.highlights ?? []), ...execution.events]
    .reverse()
    .find((event) => event.source === "self_report" && event.summary?.trim());
  if (selfReport?.summary) return selfReport.summary;
  const highlighted = [...(execution.highlights ?? [])].reverse().find((event) => event.summary?.trim());
  if (highlighted?.summary) return highlighted.summary;
  const latest = [...execution.events].reverse().find((event) => event.summary?.trim());
  if (latest?.summary) return latest.summary;
  const withTool = [...execution.events].reverse().find((event) => event.tool);
  return withTool?.tool || words("任务内容未回报", "Task not reported");
}

function nativeCardStatusClass(state: NativeExecution["state"]): "running" | "todo" | "risk" | "idle" {
  if (state === "running") return "running";
  if (state === "reserved") return "todo";
  if (state === "failed" || state === "disconnected" || state === "unconfirmed") return "risk";
  return "idle";
}

function nativeFilterForState(state: NativeExecution["state"]): WorkbenchStatusFilter | null {
  if (state === "completed" || state === "cancelled") return null;
  return state === "running" ? "running" : state === "reserved" ? "todo"
    : state === "failed" || state === "disconnected" || state === "unconfirmed" ? "risk" : "idle";
}

function nativeMatchesFilter(execution: NativeExecution, filter: WorkbenchStatusFilter): boolean {
  const status = nativeFilterForState(execution.state);
  return status !== null && (filter === "all" || status === filter);
}

function renderNativeSeatCard(execution: NativeExecution, compact = false): string {
  const name = nativeDisplayName(execution);
  const host = nativeHostLabel(execution.host);
  const source = nativeSourceLabel(execution);
  const actual = execution.actual_model || words("未知", "unknown");
  const requested = execution.requested_model || words("未知", "unknown");
  const task = nativeTask(execution);
  const status = nativeStateLabel(execution.state);
  const usage = nativeUsageLabel(execution);
  const sourceLine = `${host} · ${source}`;
  if (compact) {
    return `<button ${buttonAttrs("open-native-detail", "compact-staff-row")} data-seat-source="native" data-seat-id="native:${esc(execution.id)}" data-native-id="${esc(execution.id)}" title="${esc(name)}">
${renderEmployeeAvatarSvg({ backend: nativeBackend(execution.host), model: execution.actual_model || execution.requested_model || undefined, name, size: 42 })}<span><strong>${esc(name)}</strong><small>${esc(sourceLine)}</small><small>${words("状态", "Status")}: ${status} · ${words("实际模型", "Actual model")}: ${esc(actual)} · ${words("请求模型", "Requested model")}: ${esc(requested)}</small><small title="${esc(task)}">${words("摘要", "Summary")}: ${esc(task)}</small></span>
<span class="staff-bill"><small>${esc(usage)}</small></span>
</button>`;
  }
  return `<button type="button" class="employee-card native-seat-card st-${nativeCardStatusClass(execution.state)}" style="--company:${color(nativeBackend(execution.host))}" data-seat-source="native" data-seat-id="native:${esc(execution.id)}" data-action="open-native-detail" data-native-id="${esc(execution.id)}" title="${esc(name)} · ${esc(sourceLine)}">
${renderEmployeeAvatarSvg({ backend: nativeBackend(execution.host), model: execution.actual_model || execution.requested_model || undefined, name, size: 52 })}
<span class="employee-card-copy"><span class="employee-name-row"><strong>${esc(name)}</strong><span class="badge">${words("原生子席", "Native child")}</span><span class="badge native-state">${status}</span>${execution.message_count ? `<span class="badge">${label("conversation")} · ${esc(execution.message_count)}</span>` : ""}</span>
<span class="employee-model">${esc(sourceLine)}</span><span class="employee-role">${words("实际模型", "Actual model")}: ${esc(actual)} · ${words("请求模型", "Requested model")}: ${esc(requested)}</span>
<span class="employee-activity muted" title="${esc(task)}">${words("摘要", "Summary")}: ${esc(task)}</span><span class="employee-activity muted">${esc(usage)}</span></span>
<span aria-hidden="true">›</span></button>`;
}

export function renderOkrPanel(snap: DashboardSnapshot): string {
  const tree = deriveOkrTree(snap);
  const dups = duplicateWorkerDisplayNames(snap.workers, snap.staff_roster);
  return `<section class="panel-card okr-panel">
<div class="section-head"><div><h2 class="section-title">${label("objectiveTree")}</h2><strong>${esc(snap.plan?.goal.title ?? snap.swarm?.title ?? "—")}</strong>
${snap.plan?.goal.line ? `<p class="muted">${esc(snap.plan.goal.line)}</p>` : ""}</div></div>
${snap.plan ? tree.threads.map((thread) => `<details class="okr-thread" open>
<summary><strong>${esc(thread.title)}</strong> <span class="badge">${esc(thread.done)}/${esc(thread.total)} ${label("done")}</span></summary>
<p class="muted">${esc(thread.goal)}</p>
${thread.tasks.map((task) => {
        const taskLabel = task.worker ? workerHeadingLabel(task.worker, snap.staff_roster, dups) : `@${task.name}`;
        return `<button ${buttonAttrs("open-worker-detail", "okr-task")} data-worker="${esc(task.name)}" ${task.worker ? "" : "disabled"}>
${task.worker ? avatar(task.worker, 28, false, snap.staff_roster) : ""}<span><strong>${esc(task.title)}</strong><small class="muted">${esc(taskLabel)} · ${task.done ? label("done") : task.worker ? label(statusKeys[task.worker.state]) : words("待派遣", "Planned")}</small></span>
</button>`;
      }).join("")}
</details>`).join("") : `<p class="muted">${words("本项目组未设置 OKR", "No OKRs set for this project")}</p>`}
</section>`;
}

function renderTaskSummary(task: NonNullable<ReturnType<typeof projectTeamTaskCard>>): string {
  const { evidence } = task;
  return `<div class="task-summary"><strong>${esc(task.goal)}</strong>
<p><b class="badge${task.needsAttention ? " badge-warn" : ""}">${label("task." + task.stage)}</b> · ${label("task.next")}: ${esc(task.nextText)}</p>
${task.reasonKey ? `<p class="muted">${label(task.reasonKey)}</p>` : ""}
${task.acceptance.length > 0 ? `<strong>${label("task.acceptance")}</strong><ul>${task.acceptance.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>` : ""}
${evidence ? `<p>${label("task.evidence")}: ${esc(evidence.worker_name ?? "")} ${evidence.seq != null
    ? jump(evidence.seq, [evidence.seqLabel, evidence.shortSha].filter(Boolean).join(" · "), evidence.sha)
    : evidence.sha ? `<code title="${esc(evidence.sha)}">${esc(evidence.shortSha)}</code>` : ""}</p>` : ""}</div>`;
}

/** Render P0 repeat-blocker pause metadata and bound single-wake repair form. */
export function renderRepeatRepairGateCard(
  w: WorkerSummary,
  readOnly: boolean,
  scope: "deliv" | "detail",
): string {
  const gate = w.repeat_repair_gate;
  if (!gate) return "";
  const shortSha = (sha: string) => (sha ? sha.slice(0, 7) : "—");
  const isScheduled = gate.status === "scheduled";
  const statusBadge = isScheduled
    ? `<span class="badge badge-info">${words("定向返修已放行（单次）", "Bound repair dispatched (1x)")}</span>`
    : `<span class="badge badge-err">${words("重复阻断暂停", "Repeat-blocker paused")}</span>`;
  const locked = readOnly || w.state === "killed" || (Boolean(w.seat_state) && w.seat_state !== "active");
  const idPrefix = `repair-${esc(scope)}-${esc(w.name)}`;
  const ch = esc(w.channels[0] || "main");
  const findingField = gate.finding_ids.length > 0
    ? `<select id="${idPrefix}-finding" data-repair-field="finding_id">${gate.finding_ids.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join("")}</select>`
    : `<input id="${idPrefix}-finding" type="text" data-repair-field="finding_id" placeholder="Finding-ID" />`;
  const formHtml = !isScheduled && !locked
    ? `<details class="repeat-repair-details">
  <summary>${words("提交绑定当前裁决的定向返修单（仅唤醒一次）", "Submit bound repair brief (single wake)")}</summary>
  <div class="repeat-repair-form" data-repair-form data-worker="${esc(w.name)}" data-target-sha="${esc(gate.source_oid)}" data-verdict-seq="${esc(gate.verdict_seq)}" data-channel="${ch}">
    <div class="repeat-repair-meta">
      <span>${words("绑定 SHA", "Target SHA")}: <code title="${esc(gate.source_oid)}">${esc(shortSha(gate.source_oid))}</code></span>
      <span>${words("生效裁决", "Verdict")}: <strong>#${esc(gate.verdict_seq)}</strong></span>
    </div>
    <label class="repeat-repair-field"><span>${words("Finding-ID（必填）", "Finding-ID (required)")}</span>${findingField}</label>
    <label class="repeat-repair-field"><span>${words("失守规则 / 契约（必填）", "Violated rule / contract (required)")}</span><input id="${idPrefix}-rule" type="text" data-repair-field="violated_rule" placeholder="${words("写明本次复发违背的规则或接口契约", "State the violated rule or invariant")}" /></label>
    <label class="repeat-repair-field"><span>${words("应拦反例（必填）", "Blocked counterexample (required)")}</span><textarea id="${idPrefix}-counter" rows="2" data-repair-field="blocked_counterexample" placeholder="${words("写明必须被拦截的失败/越权/回归场景", "Describe the case that must be blocked")}"></textarea></label>
    <label class="repeat-repair-field"><span>${words("应保正例（必填）", "Preserved positive case (required)")}</span><textarea id="${idPrefix}-positive" rows="2" data-repair-field="preserved_positive_case" placeholder="${words("写明不得误伤的正常流程或既有行为", "Describe valid behavior that must keep working")}"></textarea></label>
    <label class="repeat-repair-field"><span>${words("复验方式与通过条件（必填）", "Re-verification method & criteria (required)")}</span><input id="${idPrefix}-verify" type="text" data-repair-field="reverification" placeholder="${words("例如：单测用例、构建/类型检查或复审检查点", "e.g., unit test, typecheck/build, review check")}" /></label>
    <label class="repeat-repair-field"><span>${words("范围边界 / 补充约束（可选）", "Constraints / notes (optional)")}</span><input id="${idPrefix}-constraints" type="text" data-repair-field="constraints" placeholder="${words("例如：禁止改动无关文件", "e.g., do not touch unrelated files")}" /></label>
    <div class="pill-row">
      <button ${buttonAttrs("submit-repair-recovery", "btn btn-sm-pad btn-primary")} data-worker="${esc(w.name)}">${words("发送定向返修单并唤醒一次", "Dispatch bound repair (wake once)")}</button>
      <button ${buttonAttrs("open-switch")} data-worker="${esc(w.name)}">${label("reassign")}</button>
    </div>
  </div>
</details>`
    : "";
  const guidance = isScheduled
    ? `<div class="muted">${words(`已于 #${gate.scheduled_seq ?? "?"} 放行单次定向返修；重复或过期返修单不再唤醒。`, `Single targeted repair dispatched at #${gate.scheduled_seq ?? "?"}; duplicates and stale briefs will not wake again.`)}</div>`
    : `<div class="muted">${words("普通点名、广播及不完整/过期返修不会自动唤醒该作者；可在此填写定向返修单（仅唤醒一次）、点击「换人」，或让原审校员同 SHA 补证。", "Ordinary mentions, broadcasts, and incomplete/stale briefs will not wake this author. Submit a bound repair brief below (single wake), reassign the seat, or request same-SHA re-review.")}</div>`;
  return `<section class="repeat-repair-card${isScheduled ? " is-scheduled" : ""}" aria-label="${words("重复阻断返修门禁", "Repeat-blocker repair gate")}">
  <div class="repeat-repair-meta">${statusBadge}<span>Finding: <code>${esc(gate.finding_ids.join(", ") || "—")}</code></span><span>SHA <code title="${esc(gate.source_oid)}">${esc(shortSha(gate.source_oid))}</code> #${esc(gate.verdict_seq)}</span><span>${words("前次", "Prev")}: <code title="${esc(gate.previous_oid)}">${esc(shortSha(gate.previous_oid))}</code> #${esc(gate.previous_seq)}</span>${gate.stall_seq ? jump(gate.stall_seq) : ""}${gate.scheduled_seq ? jump(gate.scheduled_seq) : ""}</div>
  ${guidance}
  ${formHtml}
</section>`;
}

function safeDraftFileLabels(paths: string[]): string[] {
  return [...new Set(paths.map((raw) => {
    const normalized = raw.replace(/\\/g, "/").replace(/[\u0000-\u001f\u007f]/g, "").replace(/^\.\//, "");
    if (!normalized || normalized.startsWith("/") || /^[a-z]:\//i.test(normalized) || normalized.split("/").includes("..")) return null;
    return normalized.length <= 160 ? normalized : `${normalized.slice(0, 157)}…`;
  }).filter((value): value is string => Boolean(value)))].slice(0, 8);
}

function renderUnsubmittedBlockedDraft(
  dirtyFiles: string[],
  ...diagnostics: Array<string | null | undefined>
): string {
  const detail = diagnostics.filter(Boolean).join(" ");
  const permissionRejected = /index\.lock/i.test(detail) && /(operation not permitted|permission denied|eacces|eperm)/i.test(detail);
  const files = safeDraftFileLabels(dirtyFiles);
  const fileList = files.length
    ? `<ul>${files.map((file) => `<li><code>${esc(file)}</code></li>`).join("")}${dirtyFiles.length > files.length ? `<li>${esc(words(`另有 ${dirtyFiles.length - files.length} 个文件`, `${dirtyFiles.length - files.length} more files`))}</li>` : ""}</ul>`
    : `<p>${words("工作区有未提交改动，文件清单暂不可用。", "The workspace has uncommitted changes; the file list is unavailable.")}</p>`;
  const failure = permissionRejected
    ? words("失败线索：报告显示 Git 无法写入 index.lock，请核对暂存命令回执。", "Reported issue: Git could not write index.lock. Check the staging command receipt.")
    : words("失败步骤：作者提交未完成。", "Failed step: the author submission did not complete.");
  return `<div class="deliverable-blocked-banner" role="status">
<strong>${words("交付仍是草稿", "Delivery remains a draft")}</strong>
${fileList}
<p>${esc(failure)} ${words("这份草稿未生成提交 SHA，因此尚未触发正式审校。", "This draft has no submission SHA, so formal review has not started for this draft.")}</p>
<p>${words("下一步负责人：协调者可用 scripts/export-draft.mjs 按文件导出草稿，交给有权限的人在独立工作区提交并按新 SHA 送审；原任务不会因这次拒绝自动重试。", "Next responsible: the coordinator can export selected files with scripts/export-draft.mjs for an authorized person to commit separately and submit for review at the new SHA. This refused task will not be retried automatically.")}</p>
</div>`;
}

export function renderDeliverablesPanel(snap: DashboardSnapshot, readOnly: boolean): string {
  const rows = projectDeliverables(snap);
  const task = projectTeamTaskCard(snap);
  const badge = (cls: string, text: string) => `<span class="badge ${cls}">${text}</span>`;
  const shortSha = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : "—");
  const plan = snap.council_plan;
  const planBanner = plan
    ? `<div class="plan-frozen-banner"><div class="pill-row"><span class="badge badge-info">${esc(words(`定案冻结 r${plan.revision}`, `Plan frozen r${plan.revision}`))}</span><code class="mono">${esc(plan.plan_id)}</code>${plan.host_vendor_family ? `<span class="badge">${esc(plan.host_vendor_family)}</span>` : ""}</div><p class="muted">${esc(plan.summary)}</p></div>`
    : "";
  const boardPool = [...snap.board_tail, ...(snap.blackboard_messages ?? [])];
  return `<section class="panel-card" aria-labelledby="delivery-evidence-title"><h2 class="section-title" id="delivery-evidence-title" tabindex="-1">${label("deliverables")}</h2>${planBanner}${task ? renderTaskSummary(task) : ""}<div class="deliverable-list">
${rows.map((item) => {
    const workerLabel = actorDisplayName(item.workerName, snap);
    const worker = esc(item.workerName);
    const disabled = item.canMerge ? "" : "disabled";
    const evidence = snap.deliverables?.[item.workerName];
    const visibleDirtyFiles = safeDraftFileLabels(item.dirtyFiles);
    const latestReviewTag = evidence?.latest_review?.tag ?? null;
    const seatWorker = snap.workers.find((candidate) => candidate.name === item.workerName);
    const latestTurn = seatWorker?.latest_turn;
    const blockedMsg = latestTurn && latestTurn.status !== "running"
      ? [...boardPool]
          .filter((m) => m.tag === "blocked" && (m.sender === item.workerName || m.text.toLowerCase().includes(`@${item.workerName.toLowerCase()}`)))
          .filter((m) => m.turn_id === latestTurn.id || (!m.turn_id && latestTurn.trigger_seq != null && m.seq > latestTurn.trigger_seq))
          .sort((a, b) => b.seq - a.seq)[0]
      : undefined;
    const reviewStartedForDraft = Boolean(
      (evidence?.latest_review && blockedMsg && evidence.latest_review.seq > blockedMsg.seq) ||
      snap.workers.some((candidate) => candidate.review_of === item.workerName &&
        ((candidate.pending_dispatch_seq != null && blockedMsg != null && candidate.pending_dispatch_seq > blockedMsg.seq) ||
          (candidate.state === "working" && candidate.latest_turn?.status === "running" &&
            blockedMsg != null && candidate.latest_turn.trigger_seq != null && candidate.latest_turn.trigger_seq > blockedMsg.seq))),
    );
    const unsubmittedBlockedDraft = Boolean(
      blockedMsg && !seatWorker?.pending_dispatch_seq && !reviewStartedForDraft && evidence?.lifecycle_state === "draft" && evidence.dirty === true,
    );
    const hasDrift = !unsubmittedBlockedDraft &&
      (Boolean(item.headSha && item.reviewedSha && item.headSha !== item.reviewedSha) || (!item.merged && item.status === "stale"));
    const reviewStatusBadge = unsubmittedBlockedDraft
      ? ""
      : latestReviewTag === "review_pass" && !hasDrift && !item.independentReviewNeeded
      ? badge("badge-ok", esc(words("独立只读审校 PASS", "Strict readonly review PASS")))
      : latestReviewTag === "review_fail"
        ? badge("badge-err", esc(words("审校未通过 FAIL", "Strict readonly review FAIL")))
        : !item.merged
          ? badge("badge-warn", esc(words("待独立只读审校 PENDING", "Strict readonly review PENDING")))
          : "";
    const blockedBanner = unsubmittedBlockedDraft && evidence
      ? renderUnsubmittedBlockedDraft(evidence.dirty_files, latestTurn?.error_message, seatWorker?.last_error, blockedMsg?.text)
      : blockedMsg
      ? `<div class="deliverable-blocked-banner"><strong>[blocked]</strong> ${words("该席位报告阻塞；请由协调者核对本轮失败步骤。", "This seat reported a blocker; the coordinator should inspect this turn's failed step.")}</div>`
      : item.status === "review_failed"
        ? `<div class="deliverable-blocked-banner"><strong>[blocked]</strong> ${esc(words("审校未通过，合入已锁定。", "Review verdict FAIL; merge locked."))}</div>`
        : "";
    const repeatGateCard = seatWorker && !unsubmittedBlockedDraft ? renderRepeatRepairGateCard(seatWorker, readOnly, "deliv") : "";
    return `<article class="deliverable-row delivery-${item.merged || item.canMerge ? "green" : "amber"}">
<div class="section-head"><button ${buttonAttrs("open-worker-detail", "link-btn")} data-worker="${worker}" title="@${worker}">${esc(workerLabel)}</button>
${item.dirty === true ? badge("badge-warn", label("dirty")) : item.dirty === null ? badge("badge-warn", words("未核实", "Unverified")) : item.headSha ? badge("badge-ok", label("clean")) : ""}</div>
<div class="mono">${esc(item.branch || "—")} → ${esc(item.targetBranch || "—")}</div>
${unsubmittedBlockedDraft ? `<div class="deliverable-sha-row mono">${words("交付提交 SHA", "Submission SHA")} —</div>` : `<div class="deliverable-sha-row mono"><span>HEAD <code title="${esc(item.headSha || "—")}">${esc(shortSha(item.headSha))}</code></span>${item.reviewedSha ? `<span>${esc(words("审校基准", "Reviewed"))} <code title="${esc(item.reviewedSha)}">${esc(shortSha(item.reviewedSha))}</code></span>` : ""}</div>`}
<div class="pill-row">
${item.merged ? badge("badge-ok", esc(item.mergedCount > 1 ? `${words("已合入", "Merged")} ×${item.mergedCount}` : words("已合入", "Merged"))) : item.status === "accepted" ? badge("badge-ok", label("reviewPassed")) : ""}
${reviewStatusBadge}
${!item.merged && item.shaMatches ? badge("badge-ok", label("shaMatch")) : ""}
${hasDrift ? badge("badge-warn", esc(words("HEAD 已漂移 · 需重新审校", "HEAD drifted · re-review required"))) : ""}
${!unsubmittedBlockedDraft && !item.merged && snap.deliverables?.[item.workerName]?.latest_review?.tag === "review_fail" ? badge("badge-err", label("reviewFailed")) : ""}
${item.independentReviewNeeded && !unsubmittedBlockedDraft ? badge("badge-warn", label("independentReview")) : ""}
${item.reviewSeq && !unsubmittedBlockedDraft ? jump(item.reviewSeq) : ""}
</div>
${blockedBanner}
${repeatGateCard}
${item.reviewText && !unsubmittedBlockedDraft ? `<details><summary>${words("审校证据", "Review evidence")} · <code title="${esc(item.reviewedSha ?? "—")}">${esc(shortSha(item.reviewedSha))}</code></summary><p class="review-text">${esc(item.reviewText)}</p></details>` : ""}
${visibleDirtyFiles.length ? `<div class="muted mono">${visibleDirtyFiles.map(esc).join(" · ")}</div>` : item.dirtyFiles.length ? `<div class="muted">${words("部分文件路径已隐藏", "Some file paths are hidden")}</div>` : ""}
${readOnly ? "" : `<div class="pill-row">
${item.independentReviewNeeded && !unsubmittedBlockedDraft ? `<button ${buttonAttrs("review-candidates")} data-worker="${worker}">${label("reviewCandidates")}</button>` : ""}
<button ${buttonAttrs("copy-merge")} data-worker="${worker}" ${disabled}>${label("copyMerge")}</button>
<button ${buttonAttrs("safe-merge", "btn btn-sm-pad btn-primary delivery-cta")} data-worker="${worker}" data-expected-sha="${esc(item.headSha || "")}" ${disabled}>${label("safeMerge")}</button>
</div>`}</article>`;
  }).join("") || `<p class="muted">${label("noRecords")}</p>`}</div></section>`;
}

function renderDeliveryOverview(snap: DashboardSnapshot): string {
  const task = projectTeamTaskCard(snap);
  const { ready, blocked, pending, merged } = summarizeDeliveryProgress(snap);
  if (!task && !ready.length && !blocked && !pending && !merged) return "";
  const item = ready[0];
  const review = item ? snap.deliverables?.[item.workerName]?.latest_review : null;
  const author = item ? snap.workers.find((worker) => worker.name === item.workerName) : undefined;
  const reviewer = review ? snap.workers.find((worker) => worker.name === review.sender) : undefined;
  const nameOf = (worker: WorkerSummary | undefined, fallback: string) =>
    snap.staff_roster?.find((staff) => staff.id === worker?.staff_id)?.name || `@${fallback}`;
  return `<section class="panel-card delivery-overview" aria-labelledby="delivery-overview-title">
<div class="section-head">
<h2 id="delivery-overview-title" class="section-title">${task ? label("task.title") : words("本轮代码交付", "Code delivery this wave")}</h2>
${task?.evidence || ready.length || merged || blocked || pending ? `<button ${buttonAttrs("go-graph")} data-section="deliverables">${words("查看交付详情", "View delivery details")}</button>` : ""}
</div>
${task ? renderTaskSummary(task) : ""}
${!task?.template && (ready.length || blocked || pending || merged) ? `<div class="pill-row">
${ready.length ? `<span class="badge badge-ok">${words("通过独立审校 · 待确认合入", "Independently reviewed · awaiting merge")} ${esc(ready.length)}</span>` : ""}
${blocked ? `<span class="badge badge-warn">${words("需要处理", "Needs attention")} ${esc(blocked)}</span>` : ""}
${pending ? `<span class="badge">${words(snap.swarm?.status === "active" ? "待提交或审校" : "未合入", snap.swarm?.status === "active" ? "Awaiting submission or review" : "Not merged")} ${esc(pending)}</span>` : ""}
${merged ? `<span class="badge badge-ok">${words("已合入", "Merged")} ${esc(merged)}</span>` : ""}
</div>
${item?.reviewedSha && review ? `<p class="muted delivery-overview-proof">${esc(nameOf(author, item.workerName))} → ${esc(nameOf(reviewer, review.sender))} · <code title="${esc(item.reviewedSha)}">${esc(item.reviewedSha.slice(0, 12))}</code> → <code>${esc(item.targetBranch)}</code></p>` : ""}` : ""}
</section>`;
}

function stripLeadingMention(text: string): string {
  return text.replace(/^\s*(?:@[a-z0-9_-]+\s+|all\s+)/i, "").trim();
}

function renderStudioWorkerPopover(worker: WorkerSummary, snap: DashboardSnapshot): string {
  const briefMsg = [...snap.board_tail]
    .reverse()
    .find((m) => m.sender === "coordinator" && m.text.toLowerCase().includes(`@${worker.name.toLowerCase()}`));
  const turnPrompt = worker.latest_turn ? extractTurnPrompt(worker.latest_turn, briefMsg, worker.name).body : "";
  const promptPreview = turnPrompt || briefMsg?.text || snap.swarm?.title || "";
  const cleanPrompt = stripLeadingMention(promptPreview).slice(0, 140) || words("当前席位待命中", "Ready for next task");
  const statusPill =
    worker.state === "working"
      ? `<span class="studio-dot-spinner" aria-label="${label("running")}"><i></i><i></i><i></i><i></i></span>`
      : worker.state === "error"
        ? `<span class="studio-pop-state is-error" aria-label="${label("error")}">!</span>`
        : `<span class="studio-pop-state is-ok" aria-label="${label("waiting")}">✓</span>`;
  const rawSteps: string[] = [];
  if (worker.state === "working") {
    rawSteps.push(words("正在推进执行…", "Working on task…"));
  }
  if (worker.latest_event?.title || worker.latest_event?.content) {
    rawSteps.push(worker.latest_event.title || worker.latest_event.content.slice(0, 64));
  }
  const workerMsgs = [...snap.board_tail].filter((m) => m.sender === worker.name).slice(-2);
  for (const m of workerMsgs) {
    const line = stripLeadingMention(m.text.replace(/\s+/g, " ").trim()).slice(0, 68);
    if (line && !rawSteps.includes(line)) rawSteps.push(line);
  }
  if (rawSteps.length === 0) {
    rawSteps.push(words(`当前状态：${t(statusKeys[worker.state])}`, `Status: ${t(statusKeys[worker.state])}`));
  }
  const dups = duplicateWorkerDisplayNames(snap.workers, snap.staff_roster);
  const heading = workerHeadingLabel(worker, snap.staff_roster, dups);
  const seatTitle = workerTitleWithSeat(worker, snap.staff_roster);
  return `<aside class="studio-popover" role="dialog" aria-label="${esc(seatTitle)}">
<header class="studio-pop-head">
${avatar(worker, 38, true, snap.staff_roster)}
<div class="studio-pop-meta">
<strong title="${esc(seatTitle)}">${esc(heading)}</strong>
<small>${esc(roleLabel(worker.role, worker.capability))} · ${esc(worker.backend)}</small>
${pendingBadge(worker.pending_approval_count)}
</div>
${statusPill}
<button ${buttonAttrs("close-studio-peek", "btn btn-icon studio-pop-close")} aria-label="${label("cancel")}">×</button>
</header>
<div class="studio-pop-task">${esc(cleanPrompt)}</div>
<ul class="studio-pop-steps">${rawSteps.slice(0, 3).map((step) => `<li>${esc(step)}</li>`).join("")}</ul>
<footer class="studio-pop-foot">
<button ${buttonAttrs("open-worker-detail", "studio-pop-cta")} data-worker="${esc(worker.name)}">${label("studioOpenChat")} ↗</button>
</footer>
</aside>`;
}

export function canRetryClosedWaveGc(snap: DashboardSnapshot, canManageTeam: boolean): boolean {
  return canManageTeam && snap.swarm?.status === "done" && snap.swarm.closing_state === "closed" &&
    snap.swarm.gc_status === "pending_manual";
}

export function renderCompanyOverview(snap: DashboardSnapshot, options: {
  filter: WorkbenchStatusFilter; officeExpanded: boolean; showOffice: boolean; animated: boolean; selectedName: string | null; studioPeekWorker?: string | null; readOnly: boolean;
  reviewTab?: ReviewTab; finishBlocked?: FinishBlockItem[]; finishDiscardMode?: boolean; canManageTeam?: boolean;
}): string {
  const live = snap.workers.filter((w) => w.state !== "killed");
  const nativeSeats = nativeMembers(snap);
  const activeSwarm = snap.swarm?.status === "active";
  const risks = buildSwarmRiskSummary(snap);
  const dups = duplicateWorkerDisplayNames(snap.workers, snap.staff_roster);
  const riskBanner = risks.items.length
    ? `<section class="risk-banner"><strong>⚠ ${label("risk")}</strong>${renderRiskLines(risks.items, { readOnly: options.readOnly, workers: snap.workers, staffRoster: snap.staff_roster })}</section>`
    : "";
  const matchKey = snap.match_reason === "conversation_binding" ? "matchBinding"
    : snap.match_reason === "repo_match" ? "matchRepo"
    : snap.match_reason === "recent_workbench_focus" || snap.match_reason === "recent_active_team" ? "matchRecent"
    : null;
  const waveTag = snap.swarm?.wave_index ? `#${snap.swarm.wave_index}` : "";
  const peeked = options.studioPeekWorker ? live.find((w) => w.name === options.studioPeekWorker) ?? null : null;
  const office = options.showOffice ? `<section class="panel-card office-panel">
<button ${buttonAttrs("toggle-office", "office-heading")} aria-expanded="${options.officeExpanded}"><span><strong>${esc(snap.team?.name || snap.swarm?.title || t("sessionProject"))}</strong>${waveTag ? `<small class="badge office-wave-tag">${esc(waveTag)}</small>` : ""}${matchKey ? `<small class="badge badge-info office-match-pill">${label(matchKey)}</small>` : ""}<small>${esc(live.length + nativeSeats.length)} ${words("位参与成员", "participants")}</small></span><span>${options.officeExpanded ? "⌃" : "⌄"}</span></button>
${options.officeExpanded ? `<div class="office-scene">${renderMiniOfficeSvg(live, { compact: true, animated: options.animated, nativeExecutions: nativeSeats, selectedName: peeked?.name ?? options.selectedName, staffRoster: snap.staff_roster, statusTexts: Object.fromEntries(live.map((w) => [w.name, t(statusKeys[w.state])])) })}${peeked ? renderStudioWorkerPopover(peeked, snap) : ""}</div>` : ""}
</section>` : "";

  if (!activeSwarm) {
    // Finished wave: read-only review tabs keep every seat (including killed) inspectable.
    const tab = options.reviewTab ?? "all";
    const tabs: Array<{ id: ReviewTab; zh: string; en: string }> = [
      { id: "all", zh: "全部", en: "All" },
      { id: "deliverables", zh: "代码交付", en: "Deliverables" },
      { id: "reviews", zh: "审校记录", en: "Reviews" },
      { id: "retired", zh: "淘汰/异常", en: "Retired / Issues" },
    ];
    const rows = filterWorkersForReviewTab(snap.workers, tab, snap);
    const nativeForTab = (category: ReviewTab) => category === "all" ? nativeSeats : category === "retired"
      ? nativeSeats.filter((execution) => ["stopped", "cancelled", "failed", "disconnected", "unconfirmed"].includes(execution.state))
      : [];
    return `<div class="tab-scroll-pane company-overview review-mode">
${office}
${renderNativeExecutions(snap, { controls: true, readonly: options.readOnly || !activeSwarm, overviewOnly: true })}
${renderDeliveryOverview(snap)}
<section class="review-banner">
<div><strong>${words("本轮已结束 · 只读复盘", "Wave finished · read-only review")}</strong>
<p class="muted">${words("历史席位与审校结论只读保留；开启新一轮可继续在同一团队推进。", "Seat history and review outcomes are preserved read-only. Start a new wave to continue this team.")}</p></div>
        ${canRetryClosedWaveGc(snap, options.canManageTeam === true)
          ? `<button ${buttonAttrs("gc-swarm")}>${words("安全清理工作区", "Safely clean worktrees")}</button>` : ""}
        ${options.canManageTeam === false
          ? `<span class="badge">${words("历史回看 · 只读", "History · read-only")}</span>`
          : `<button ${buttonAttrs("open-new-wave", "btn btn-primary")}>${words("开启新一轮", "Start new wave")}</button>`}
</section>
${riskBanner}
<nav class="review-tabs" role="tablist" aria-label="${words("复盘分类", "Review categories")}">
${tabs.map((entry) => `<button type="button" class="filter-pill review-tab ${tab === entry.id ? "active" : ""}" role="tab" aria-selected="${tab === entry.id}" data-action="set-review-tab" data-review-tab="${entry.id}"><span>${words(entry.zh, entry.en)}</span><strong>${esc(filterWorkersForReviewTab(snap.workers, entry.id, snap).length + nativeForTab(entry.id).length)}</strong></button>`).join("")}
</nav>
<section class="employee-grid">${rows.map((worker) => renderEmployeeCard(worker, snap, options.animated, worker.name === options.selectedName, dups)).join("")}${nativeForTab(tab).map((execution) => renderNativeSeatCard(execution)).join("") || (!rows.length ? `<p class="muted">${label("noRecords")}</p>` : "")}</section>
</div>`;
  }

  const activeSeats = live.filter((worker) => !workerSeatFinished(worker, snap));
  const finishedSeats = live.filter((worker) => workerSeatFinished(worker, snap));
  const nativeActiveSeats = nativeSeats.filter((execution) => nativeFilterForState(execution.state) !== null);
  const finishedNativeSeats = nativeSeats.filter((execution) => execution.state === "completed" || execution.state === "cancelled");
  const filters = ["running", "todo", "risk", "idle"] as const;
  const filterBar = `<div class="filter-pills workbench-counts">${filters.map((id) => `<button type="button" class="filter-pill count-${id} ${options.filter === id ? "active" : ""}" aria-pressed="${options.filter === id}" data-action="set-workbench-filter" data-filter="${id}"><i></i><span>${label(id)}</span><strong>${esc(activeSeats.filter((worker) => workerMatchesFilter(worker, id, snap)).length + nativeActiveSeats.filter((execution) => nativeFilterForState(execution.state) === id).length)}</strong></button>`).join("")}</div>`;
  const finishPanel = options.readOnly ? "" : `<details class="swarm-close-panel"${(options.finishBlocked?.length ?? 0) > 0 || options.finishDiscardMode ? " open" : ""}>
<summary>${words("收尾与清理", "Close & clean up")}</summary>
<p class="muted">${words("关停会阻断存在未合入提交或脏文件的隔离工位；可先合入、或显式废弃未合入改动。", "Closing is blocked by unmerged commits or dirty isolated worktrees. Merge first, or explicitly discard unmerged work.")}</p>
<div class="pill-row">
<button ${buttonAttrs("finish-swarm")}>${words("关停本轮", "Close wave")}</button>
<button ${buttonAttrs("finish-swarm-discard")}>${words("废弃未合入并关停", "Discard unmerged & close")}</button>
<button ${buttonAttrs("gc-swarm")}>${words("安全清理工作区", "Safely clean worktrees")}</button>
</div>
${renderFinishBlocked(options.finishBlocked, options.finishDiscardMode, snap)}
</details>`;
  return `<div class="tab-scroll-pane company-overview">
${office}
${renderNativeExecutions(snap, { controls: true, readonly: options.readOnly || !activeSwarm, overviewOnly: true })}
${renderDeliveryOverview(snap)}
${filterBar}
${riskBanner}
<section class="employee-grid">${filterWorkersByStatus(activeSeats, options.filter, snap).map((worker) => renderEmployeeCard(worker, snap, options.animated, worker.name === options.selectedName, dups)).join("")}${nativeActiveSeats.filter((execution) => nativeMatchesFilter(execution, options.filter)).map((execution) => renderNativeSeatCard(execution)).join("") || (!filterWorkersByStatus(activeSeats, options.filter, snap).length ? `<p class="muted">${label("noRecords")}</p>` : "")}</section>
${finishedSeats.length || finishedNativeSeats.length ? `<details class="finished-seats"><summary>${words("已完成 / 已归档", "Finished / Archived")} (${esc(finishedSeats.length + finishedNativeSeats.length)})</summary>
<div class="employee-grid">${finishedSeats.map((worker) => renderEmployeeCard(worker, snap, options.animated, worker.name === options.selectedName, dups)).join("")}${finishedNativeSeats.map((execution) => renderNativeSeatCard(execution)).join("")}</div>
</details>` : ""}
${finishPanel}
</div>`;
}

export function boardMessageLabel(tag: BoardMessage["tag"]): { label: string; tone: string } {
  switch (tag) {
    case "done": return { label: words("交付", "Delivery"), tone: "ok" };
    case "review_pass": return { label: words("审校通过", "Review passed"), tone: "ok" };
    case "blocked": return { label: words("阻塞", "Blocked"), tone: "err" };
    case "review_fail": return { label: words("审校打回", "Changes requested"), tone: "err" };
    case "stall": return { label: words("停滞", "Stalled"), tone: "warn" };
    case "brief": return { label: words("任务派发", "Assignment"), tone: "info" };
    case "update": return { label: words("进展", "Update"), tone: "" };
    default: return { label: words("系统", "System"), tone: "" };
  }
}

export function boardSenderLabel(sender: string, snap?: Pick<DashboardSnapshot, "workers" | "staff_roster" | "native"> | null): string {
  return esc(actorDisplayName(sender, snap, { selfAsYou: true }));
}

export function renderBlackboardPanel(snap: DashboardSnapshot, section: BlackboardSection | "all"): string {
  const groups = groupBlackboard(snap);
  const sections: Array<{ key: BlackboardSection; title: string; mark: string; hint: string }> = [
    { key: "risks", title: words("风险", "Risks"), mark: "!", hint: words("阻塞、停滞与审校打回", "Blockers, stalls and changes requested") },
    { key: "results", title: words("交付与审校", "Outcomes"), mark: "✓", hint: words("交付、合流与审校通过", "Deliveries, merges and approvals") },
    { key: "briefs", title: words("任务派发", "Assignments"), mark: "↗", hint: words("派给成员的工作与边界", "Delegated work and constraints") },
  ];
  const total = sections.reduce((sum, item) => sum + groups[item.key].length, 0);
  const excerpt = (m: BoardMessage) => {
    const compact = m.text.replace(/^\s*(?:\[(?:done|review_pass|review_fail|blocked|stall|merged)\]\s*)+/i, "")
      .replace(/\s+/g, " ").trim();
    return esc(compact.length > 190 ? `${compact.slice(0, 190)}…` : compact);
  };
  return `<aside id="coordination-board" class="blackboard-drawer" aria-labelledby="coordination-board-title">
<header class="blackboard-header">
<div><span class="blackboard-kicker">${words("项目记录", "PROJECT RECORD")} <span>·</span> ${esc(total)}</span>
<h2 id="coordination-board-title" tabindex="-1">${words("协作黑板", "Coordination board")}</h2></div>
<button ${buttonAttrs("toggle-blackboard", "btn btn-icon blackboard-close")} aria-label="${words("返回群聊", "Back to chat")}" title="${words("返回群聊", "Back to chat")}">×</button>
<p>${words("从本轮群聊提取的关键记录。点开原消息看完整上下文。", "Key records from this wave. Open a source message for the full context.")}</p>
</header>
<div class="blackboard-filters" role="group" aria-label="${words("黑板分类", "Board categories")}">
${sections.map(({key, title, mark}) => `<button type="button" class="blackboard-filter tone-${key}" data-action="filter-blackboard" data-section="${key}" aria-pressed="${section === key}"><b>${mark} <span>${groups[key].length}</span></b><span>${title}</span></button>`).join("")}
${section === "all" ? "" : `<button class="link-btn blackboard-show-all" type="button" data-action="filter-blackboard" data-section="all">${words("显示全部", "Show all")}</button>`}
</div>
<div class="blackboard-list" tabindex="0" aria-label="${words("黑板记录，可滚动查看", "Scrollable board entries")}">
${sections.filter(({key}) => section === key || (section === "all" && groups[key].length > 0)).map(({key, title, hint}) => `<section class="blackboard-section tone-${key}">
<h3>${title} <small>${groups[key].length}</small></h3><p class="blackboard-section-hint">${hint}</p>
${groups[key].map((m) => {
          const type = boardMessageLabel(m.tag);
          return `<article class="blackboard-item note-${key}"><div class="blackboard-item-meta">
<span class="badge ${type.tone ? `badge-${type.tone}` : ""}">${type.label}</span>
${isBoardRiskResolved(m, snap) ? `<span class="badge badge-resolved">${words("已解决", "Resolved")}</span>` : ""}
${m.sender === "coordinator" || m.sender === "user" ? renderChatIdentityAvatar(m.sender, 18) : ""}<strong>${boardSenderLabel(m.sender, snap)}</strong>
</div><p>${excerpt(m)}</p><footer><span>#${esc(m.channel)} · <time>${esc(fmtTime(m.created_at))}</time></span>
${jump(m.seq, `${getLanguage() === "en" ? "Open" : "原消息"} #${m.seq} ↗`)}</footer></article>`;
        }).join("") || `<p class="blackboard-empty">${words("该类别暂无记录", "No entries in this category")}</p>`}
</section>`).join("") || `<p class="blackboard-empty">${words("派发、交付、审校结论或阻塞会自动出现在这里。", "Assignments, outcomes, review decisions and blockers will appear here.")}</p>`}
</div>
<footer class="blackboard-scope">${words("本轮 · 所有频道 · 近期记录", "This wave · All channels · Recent records")}</footer>
</aside>`;
}

const fmtTokExact = (n: number): string =>
  `${new Intl.NumberFormat(getLanguage()).format(Math.round(n))} tok`;
const fmtCompactTok = (n: number): string =>
  Intl.NumberFormat(getLanguage(), { notation: "compact", maximumFractionDigits: 1 }).format(n);

function fmtPeopleSpend(u: UsageBreakdownSummary): { text: string; isEstimated: boolean } {
  const hasKnown = u.priced_turns > 0 && u.known_cost_usd > 0;
  const hasEst = u.unpriced_turns > 0 && u.estimated_cost_usd > 0;
  if (hasKnown && hasEst) {
    return { text: `${money(u.known_cost_usd)} + ≈${money(u.estimated_cost_usd)}`, isEstimated: true };
  }
  if (u.priced_turns > 0) {
    return { text: money(u.known_cost_usd), isEstimated: false };
  }
  if (hasEst) {
    return { text: `≈${money(u.estimated_cost_usd)}`, isEstimated: true };
  }
  return { text: "—", isEstimated: false };
}

function renderWaveTelemetryCards(u: UsageBreakdownSummary): string {
  const hitPct = u.cache_hit_rate !== null ? Math.round(u.cache_hit_rate * 100) : null;
  const spendInfo = fmtPeopleSpend(u);
  const accuracyParts = [
    u.exact_turns > 0 ? `${words("精确", "Exact")} ${u.exact_turns}` : "",
    u.hook_turns > 0 ? `Hook ${u.hook_turns}` : "",
    u.estimated_turns > 0 ? `${words("估算", "Est.")} ${u.estimated_turns}` : "",
  ].filter(Boolean);
  const backendRowsHtml = u.by_backend
    .map((b) => {
      const bHit = b.cache_hit_rate !== null ? ` · ${Math.round(b.cache_hit_rate * 100)}% ${words("缓存", "hit")}` : "";
      const bCost =
        b.priced_turns > 0 && b.known_cost_usd > 0
          ? money(b.known_cost_usd)
          : b.unpriced_turns > 0 && b.estimated_cost_usd > 0
            ? `≈${money(b.estimated_cost_usd)}`
            : b.priced_turns > 0
              ? "$0.0000"
              : "—";
      return `<div class="telemetry-backend-row">
<span class="telemetry-backend-name">
<i class="company-dot" style="--company:${color(b.backend)}"></i>
<span>${esc(b.backend)}${b.model ? ` · ${esc(b.model)}` : ""}</span>
</span>
<span class="telemetry-backend-tokens">${esc(fmtCompactTok(b.uncached_input_tokens))} ${words("新入", "in")} / ${esc(fmtCompactTok(b.cache_read_tokens))} ${words("缓读", "cached")} / ${esc(fmtCompactTok(b.output_tokens))} ${words("出", "out")}${esc(bHit)}</span>
<span class="telemetry-backend-cost">${esc(bCost)}</span>
</div>`;
    })
    .join("");

  return `<section class="archive-telemetry-grid" aria-label="${label("peopleCurrentWaveUsage")}">
<article class="panel-card telemetry-card">
<header class="telemetry-head">
<h3>${label("peopleCurrentWaveUsage")}</h3>
<strong class="telemetry-head-val">${esc(fmtTokExact(u.total_tokens))}</strong>
</header>
${hitPct !== null ? `<div class="telemetry-cache-bar" title="${label("archiveCacheHit")} ${esc(hitPct)}%"><i style="width:${esc(Math.min(100, Math.max(2, hitPct)))}%"></i></div>` : ""}
<div class="telemetry-kv-list">
<div class="telemetry-kv-row"><span>${label("archiveCacheHit")}</span><strong>${hitPct !== null ? `${esc(hitPct)}%` : "—"}</strong></div>
<div class="telemetry-kv-row"><span>${label("archiveUncachedInput")}</span><strong>${esc(fmtTokExact(u.uncached_input_tokens))}</strong></div>
<div class="telemetry-kv-row"><span>${label("archiveCacheRead")}</span><strong>${esc(fmtTokExact(u.cache_read_tokens))}</strong></div>
${u.cache_write_tokens > 0 ? `<div class="telemetry-kv-row"><span>${label("archiveCacheWrite")}</span><strong>${esc(fmtTokExact(u.cache_write_tokens))}</strong></div>` : ""}
<div class="telemetry-kv-row"><span>${label("archiveOutputTokens")}</span><strong>${esc(fmtTokExact(u.output_tokens))}</strong></div>
${u.reasoning_tokens > 0 ? `<div class="telemetry-kv-row"><span>${label("archiveReasoningTokens")}</span><strong>${esc(fmtTokExact(u.reasoning_tokens))}</strong></div>` : ""}
<div class="telemetry-kv-row"><span>${label("archiveKnownBill")}</span><strong>${u.priced_turns > 0 ? esc(money(u.known_cost_usd)) : "—"}</strong></div>
${u.estimated_cost_usd > 0 ? `<div class="telemetry-kv-row"><span>${label("archiveEstBill")}</span><strong class="archive-est-chip" style="padding:1px 6px;border-radius:6px;">≈ ${esc(money(u.estimated_cost_usd))}</strong></div>` : ""}
</div>
<p class="telemetry-footnote">${label("archiveEstFootnote")}</p>
</article>

<article class="panel-card telemetry-card">
<header class="telemetry-head">
<h3>${label("archiveExecStats")}</h3>
<strong class="telemetry-head-val">${esc(u.turns)} ${label("turns")} · ${esc(u.tool_calls_count)} ${words("次工具", "tools")}</strong>
</header>
<div class="telemetry-kv-list">
<div class="telemetry-kv-row"><span>${label("archiveExecDuration")}</span><strong>${esc(fmtDuration(u.duration_ms))}</strong></div>
<div class="telemetry-kv-row"><span>${label("archiveAvgTps")}</span><strong>${u.avg_output_tps !== null ? `${esc(u.avg_output_tps)} tok/s` : "—"}</strong></div>
<div class="telemetry-kv-row"><span>${words("汇总参考花费", "Total / est. spend")}</span><strong>${esc(spendInfo.text)}</strong></div>
${accuracyParts.length ? `<div class="telemetry-kv-row"><span>${words("统计口径", "Accuracy")}</span><span>${esc(accuracyParts.join(" · "))}</span></div>` : ""}
</div>
${backendRowsHtml ? `<div class="telemetry-backend-list">${backendRowsHtml}</div>` : `<p class="muted">${label("noRecords")}</p>`}
</article>
</section>`;
}

function formatTurnProviderCreditsBadge(item: SessionTurnUsageItem): string {
  if (
    typeof item.provider_credits !== "number" ||
    !Number.isFinite(item.provider_credits) ||
    item.provider_credits < 0 ||
    (item.provider_credits_scope !== "turn" && item.provider_credits_scope !== "session") ||
    (item.provider_credits_status !== "known" && item.provider_credits_status !== "partial")
  ) {
    return "";
  }
  const formatted = String(item.provider_credits);
  const scopeLabel = item.provider_credits_scope === "turn"
    ? words("本轮积分", "Turn credits")
    : words("会话累计积分", "Session credits");
  const statusSuffix = item.provider_credits_status === "partial"
    ? words(" (部分)", " (partial)")
    : "";
  const titleText = item.provider_credits_scope === "turn"
    ? words("供应商上报的本轮消耗积分（非美元换算）", "Vendor-reported per-turn credits (not converted to USD)")
    : words("供应商上报的 CLI 会话累计快照（非单轮增量，不跨轮求和）", "Vendor-reported CLI session cumulative snapshot (never summed across turns)");
  const cls = item.provider_credits_status === "partial"
    ? "badge badge-warn people-turn-credits"
    : "badge badge-info people-turn-credits";
  return `<span class="${cls}" title="${esc(titleText)}">${scopeLabel} ${esc(formatted)}${statusSuffix}</span>`;
}

function renderSessionTurnUsageRows(items: readonly SessionTurnUsageItem[], snap: Pick<DashboardSnapshot, "workers" | "staff_roster">): string {
  if (!items.length) return `<p class="muted">${label("noRecords")}</p>`;
  return `<div class="people-turn-list">${items
    .map((item, idx) => {
      const hitPct = item.cache_hit_rate !== null ? Math.round(item.cache_hit_rate * 100) : null;
      const stMeta = item.status ? turnStatusMeta(item.status) : null;
      const creditsBadge = formatTurnProviderCreditsBadge(item);
      const costText =
        item.cost_usd !== null && item.cost_usd !== undefined
          ? `<span class="people-turn-cost">${esc(money(item.cost_usd))}</span>`
          : item.estimated_cost_usd !== null && item.estimated_cost_usd > 0
            ? `<span class="badge archive-est-chip">≈${esc(money(item.estimated_cost_usd))}</span>`
            : `<span class="muted">—</span>`;
      const parts = [
        `${words("新入", "In")} ${fmtTokExact(item.uncached_input_tokens)}`,
        `${words("缓读", "Cache")} ${fmtTokExact(item.cache_read_tokens)}`,
        ...(item.cache_write_tokens > 0 ? [`${words("缓写", "Write")} ${fmtTokExact(item.cache_write_tokens)}`] : []),
        `${words("输出", "Out")} ${fmtTokExact(item.output_tokens)}`,
        ...(item.reasoning_tokens > 0 ? [`${words("推理", "Think")} ${fmtTokExact(item.reasoning_tokens)}`] : []),
      ];
      const accLabel =
        item.accuracy === "exact" ? words("精确", "Exact") : item.accuracy === "hook" ? "Hook" : words("估算", "Est.");
      return `<article class="people-turn-row">
<header class="people-turn-head">
<div class="people-turn-who">
<span class="mono muted">#${esc(items.length - idx)}</span>
<strong title="@${esc(item.worker_name)}">${esc(actorDisplayName(item.worker_name, snap))}</strong>
<span class="badge"><i class="company-dot" style="--company:${color(item.backend)}"></i>${esc(item.backend)}${item.model ? ` · ${esc(item.model)}` : ""}</span>
${stMeta ? `<span class="badge ${esc(stMeta.cls)}">${esc(stMeta.label)}</span>` : ""}
${item.trigger_seq ? jump(item.trigger_seq, `#${item.trigger_seq}`) : ""}
</div>
<div class="pill-row">
<time class="muted">${esc(fmtTime(item.created_at))}</time>
<button ${buttonAttrs("open-worker-turn", "link-btn")} data-worker="${esc(item.worker_name)}" data-turn="${esc(item.turn_id)}">${label("peopleViewTrace")} ↗</button>
</div>
</header>
${item.prompt_preview ? `<p class="people-turn-prompt muted" title="${esc(item.prompt_preview)}">${esc(item.prompt_preview)}</p>` : ""}
<div class="people-turn-metrics">
<strong>${esc(fmtTokExact(item.total_tokens))}</strong>
${hitPct !== null ? `<span class="badge archive-hit-chip">${label("archiveCacheHit")} ${esc(hitPct)}%</span>` : ""}
${creditsBadge}
<span class="muted mono">${esc(parts.join(" · "))}</span>
<span class="muted">${esc(fmtDuration(item.duration_ms))} · ${esc(item.tool_calls_count)} ${words("工具", "tools")} · ${accLabel}</span>
${costText}
</div>
</article>`;
    })
    .join("")}</div>`;
}

export function renderSessionPeople(snap: DashboardSnapshot, readOnly = false): string {
  const workers = snap.workers;
  const nativeSeats = nativeMembers(snap);
  const dups = duplicateWorkerDisplayNames(workers, snap.staff_roster);
  const totals = snap.usage_totals;
  const waveBreakdown = snap.session_usage_breakdown;
  const workerBreakdowns = snap.session_usage_by_worker ?? {};
  const turnUsages = snap.session_turn_usages ?? [];
  const byWorker = new Map(snap.usage_by_worker.map((u) => [u.key, u]));
  const switches = [...(snap.secondment_history ?? [])].sort((a, b) => b.created_at - a.created_at);
  const byCompany = snap.usage_by_backend.filter((usage) => usage.total_tokens > 0);
  const tokens = byCompany.reduce((sum, u) => sum + u.total_tokens, 0);
  const hasWaveTelemetry = Boolean(waveBreakdown && (waveBreakdown.turns > 0 || waveBreakdown.total_tokens > 0));

  return `<div class="tab-scroll-pane people-pane">
<div class="page-intro"><h2>${label("people")}</h2><p class="muted">${words("会话席位、当前一轮消耗明细与借调记录", "Session seats, current wave usage & reassignments")}</p></div>
${renderNativeExecutions(snap, { controls: true, readonly: readOnly || Boolean(snap.read_only_reason) || snap.swarm?.status !== "active", overviewOnly: true })}
<div class="people-metrics">
<div class="panel-card metric"><span class="muted">${words("参与人数", "Participants")}</span><strong>${esc(workers.filter((w) => w.state !== "killed").length + nativeSeats.length)}</strong></div>
<div class="panel-card metric">
<span class="muted">${nativeSeats.length ? "CLI · " : ""}${label("knownCost")}</span>
<strong>${esc(!totals.priced_turns || totals.known_cost_usd === undefined ? "—" : money(totals.known_cost_usd))}</strong>
${waveBreakdown && waveBreakdown.estimated_cost_usd > 0 ? `<small class="metric-sub archive-est-chip">≈${esc(money(waveBreakdown.estimated_cost_usd))} ${words("参考估算", "est.")}</small>` : ""}
</div>
<div class="panel-card metric">
<span class="muted">${nativeSeats.length ? "CLI · " : ""}${label("unpricedTurns")}</span>
<strong>${esc(totals.unpriced_turns ?? "—")}</strong>
${waveBreakdown && waveBreakdown.cache_hit_rate !== null ? `<small class="metric-sub">${label("archiveCacheHit")} ${esc(Math.round(waveBreakdown.cache_hit_rate * 100))}%</small>` : ""}
</div>
</div>
${hasWaveTelemetry && waveBreakdown ? renderWaveTelemetryCards(waveBreakdown) : ""}
<section class="panel-card"><div class="section-head"><h2 class="section-title">${words("成员与用量", "Members and usage")}</h2><button ${buttonAttrs("go-global-rules")}>${label("goGlobalRules")}</button></div>
${byCompany.length ? `<div class="usage-stack">${byCompany.map((u) => `<span style="--company:${color(u.key)};flex-grow:${esc(u.total_tokens)}" title="${esc(u.key)} · ${esc(u.total_tokens)}"></span>`).join("")}</div>` : ""}
<div class="pill-row usage-legend">${byCompany.map((u) => `<span><i style="background:${color(u.key)}"></i> ${esc(u.key)} · ${esc(new Intl.NumberFormat(getLanguage(), { style: "percent", maximumFractionDigits: 1 }).format(u.total_tokens / tokens))}</span>`).join("")}</div>
${byCompany.length ? `<p class="muted">${words("柱图仅统计外部 CLI。", "Bars show external CLI usage only.")}</p>` : ""}
<div class="compact-staff-list">${workers.map((w) => {
        const u = byWorker.get(w.name) ?? w.usage;
        const wb = workerBreakdowns[w.name];
        const wHitPct = wb?.cache_hit_rate !== null && wb?.cache_hit_rate !== undefined ? Math.round(wb.cache_hit_rate * 100) : null;
        const detailLine = wb && wb.turns > 0
          ? `<small class="staff-usage-detail-line muted mono">${esc(fmtTokExact(wb.total_tokens))}${wHitPct !== null ? ` · ${label("archiveCacheHit")} ${esc(wHitPct)}%` : ""} · ${words("新入", "In")} ${esc(fmtCompactTok(wb.uncached_input_tokens))} / ${words("缓读", "Cache")} ${esc(fmtCompactTok(wb.cache_read_tokens))} / ${words("输出", "Out")} ${esc(fmtCompactTok(wb.output_tokens))}${wb.reasoning_tokens > 0 ? ` / ${words("推理", "Think")} ${esc(fmtCompactTok(wb.reasoning_tokens))}` : ""} · ${esc(fmtDuration(wb.duration_ms))}</small>`
          : "";
        return `<button ${buttonAttrs("open-worker-detail", "compact-staff-row")} data-worker="${esc(w.name)}" title="${esc(workerTitleWithSeat(w, snap.staff_roster))}">
${avatar(w, 42, false, snap.staff_roster)}<span><strong>${esc(workerHeadingLabel(w, snap.staff_roster, dups))}</strong><small>${esc(w.backend)} · ${esc(w.model ?? "CLI")}</small>${detailLine}</span>
<span class="staff-bill"><small>${esc(u.turns)} ${label("turns")} · ${esc(u.total_tokens)} tokens</small>
<span>${u.priced_turns ? esc(money(u.known_cost_usd ?? 0)) : ""}${u.unpriced_turns ? ` ${label("unpriced")} (${esc(u.unpriced_turns)})` : !u.priced_turns ? label("noPricing") : ""}</span>
${wb && wb.estimated_cost_usd > 0 ? `<small class="archive-est-chip" style="padding:0 5px;border-radius:4px;">≈${esc(money(wb.estimated_cost_usd))}</small>` : ""}
<small class="muted">${[u.exact_turns && `${words("精确", "Exact")} ${esc(u.exact_turns)}`, u.hook_turns && `Hook ${esc(u.hook_turns)}`, u.estimated_turns && `${words("估算", "Estimated")} ${esc(u.estimated_turns)}`].filter(Boolean).join(" · ")}</small></span>
</button>`;
      }).join("")}${nativeSeats.map((execution) => renderNativeSeatCard(execution, true)).join("") || (!workers.length ? `<p class="muted">${label("noRecords")}</p>` : "")}</div>
</section>
${turnUsages.length > 0 ? `<section class="panel-card"><div class="section-head"><h2 class="section-title">${label("peopleTurnHistory")}</h2><span class="badge">${esc(turnUsages.length)}</span></div>${renderSessionTurnUsageRows(turnUsages, snap)}</section>` : ""}
<section class="panel-card"><h2 class="section-title">${label("secondments")}</h2>
<div class="graph-timeline-list">${switches.map((item) => `<div class="graph-timeline-row"><strong title="@${esc(item.worker_name)}">${esc(actorDisplayName(item.worker_name, snap))}</strong>
<span>${esc(item.from_backend)}${item.from_model ? ` · ${esc(item.from_model)}` : ""} → ${esc(item.to_backend)}${item.to_model ? ` · ${esc(item.to_model)}` : ""}</span>
<span class="badge">${item.auto ? words("自动", "Automatic") : words("手动", "Manual")}</span><time>${date(item.created_at)}</time>${item.seq ? jump(item.seq) : ""}${item.reason ? `<small class="muted">${esc(item.reason)}</small>` : ""}</div>`).join("") || `<p class="muted">${label("noRecords")}</p>`}</div></section>
</div>`;
}



export interface TraceTurnPageState {
  turnId: string;
  loading: boolean;
  reachedEnd: boolean;
  windowed: boolean;
  cursorId: number;
}

export interface EmployeeDetailState {
  readOnly: boolean;
  historyBrowsingMode?: boolean;
  busyApprovalIds?: ReadonlySet<string>;
  workerDetail: WorkerDetailPayload | null;
  detailViewMode: "chat" | "trace" | "config";
  selectedTurnId: string | null;
  turnEvents: WorkerEvent[];
  tracePage?: TraceTurnPageState | null;
  chatEventPages: ReadonlyMap<string, ChatEventPage>;
  traceFilter: "all" | "thought" | "tool" | "text" | "error" | "system";
  rawTraceChunks: boolean;
  expandedKeys: ReadonlySet<string>;
  showPatch: boolean;
}

export interface ChatEventPage {
  events: WorkerEvent[];
  loading: boolean;
  complete: boolean;
  reachedEnd?: boolean;
  windowed?: boolean;
  truncated?: boolean;
}

export const CHAT_EVENT_PAGE_SIZE = 500;

const tr = words;

function turnStatusMeta(status: string, errorKind?: string): { label: string; cls: string } {
  if (errorKind === "evidence_missing") return {label: tr("待补证","Evidence needed"), cls:"badge-warn"};
  if (status === "completed") return { label: "本轮已结束", cls: "badge-ok" };
  if (status === "running") return { label: "执行中", cls: "badge-info" };
  if (status === "cancelled") return { label: "已取消", cls: "badge-warn" };
  return { label: "失败", cls: "badge-err" };
}

function fmtDuration(ms: number | null | undefined): string {
  if (!ms || ms < 0) return "-";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtOffsetSec(startTs: number | null | undefined, ts: number): string {
  if (!startTs || ts < startTs) return "";
  const diffMs = ts - startTs;
  return `+${(diffMs / 1000).toFixed(1)}s`;
}

function fmtTime(ts: number | null | undefined): string {
  if (!ts) return "-";
  return new Date(ts).toLocaleTimeString([], { hour12: false });
}

function stateLabel(st: string): string {
  if (st === "working") return t("running");
  if (st === "waiting") return t("waiting");
  if (st === "error") return t("error");
  if (st === "stopped") return t("stopped");
  if (st === "killed") return t("killed");
  return st;
}

function roleLabel(role: WorkerRole, capability?: CapabilityTag): string {
  if (capability === "architect") return getLanguage() === "en" ? "Architect" : "架构岗";
  if (role === "author") return getLanguage() === "en" ? "Author" : "实现岗";
  if (role === "verifier") return getLanguage() === "en" ? "Reviewer" : "审校岗";
  if (role === "researcher") return getLanguage() === "en" ? "Researcher" : "调研岗";
  return getLanguage() === "en" ? "Specialist" : "协作岗";
}

function getEventsForTurn(state: EmployeeDetailState, detail: WorkerDetailPayload | null, turn: TurnRecord): WorkerEvent[] {
  if (turn.id === state.selectedTurnId) {
    const turnOnly = state.turnEvents.filter((event) => event.turn_id === turn.id);
    if (turnOnly.length > 0) return turnOnly;
  }
  if (detail?.events_by_turn && Array.isArray(detail.events_by_turn[turn.id])) {
    return detail.events_by_turn[turn.id]!;
  }
  if (detail?.turns[0]?.id === turn.id) {
    return detail.latest_turn_events;
  }
  return [];
}

export function getChatEventsForTurn(state: Pick<EmployeeDetailState, "chatEventPages" | "selectedTurnId" | "turnEvents">, detail: WorkerDetailPayload | null, turn: TurnRecord): WorkerEvent[] {
  const initial = detail?.events_by_turn?.[turn.id] ??
    (detail?.turns[0]?.id === turn.id ? detail.latest_turn_events : []);
  const page = state.chatEventPages.get(turn.id);
  const usePageWindow = Boolean(
    page && (page.events.length > 0 || page.windowed || page.truncated || page.reachedEnd || page.complete),
  );
  const saved = usePageWindow ? page!.events : initial;
  const tail = state.selectedTurnId === turn.id ? state.turnEvents.filter((event) => event.turn_id === turn.id) : [];
  const lastSeq = saved.at(-1)?.seq_in_turn ?? 0;
  if (!tail.length || tail[0]!.seq_in_turn > lastSeq + 1 || tail.at(-1)!.seq_in_turn <= lastSeq) return saved;
  return [...saved, ...tail.filter((event) => event.seq_in_turn > lastSeq)];
}

function countDiagnosticIssues(
  detail: WorkerDetailPayload | null,
  currentTurnEvents: WorkerEvent[],
): number {
  const pool =
    currentTurnEvents.length > 0 ? currentTurnEvents : detail?.latest_turn_events ?? [];
  let count = 0;
  for (const ev of pool) {
    if ((ev.kind === "error" && !isMissingReadFileResult(ev)) || (ev.kind === "raw" && ev.title === "stderr")) {
      count += 1;
    }
  }
  if (count === 0 && detail?.turns.some((t) => t.status === "failed")) {
    count = 1;
  }
  return count;
}

function filterCoalescedEvents(state: EmployeeDetailState, events: CoalescedEvent[]): CoalescedEvent[] {
  if (state.traceFilter === "all") return events;
  if (state.traceFilter === "thought") return events.filter((e) => e.kind === "thought");
  if (state.traceFilter === "tool") {
    return events.filter((e) => e.kind === "tool_call" || e.kind === "tool_result" || isMissingReadFileResult(e));
  }
  if (state.traceFilter === "text") return events.filter((e) => e.kind === "text");
  if (state.traceFilter === "error") {
    return events.filter((e) => (e.kind === "error" && !isMissingReadFileResult(e)) || (e.kind === "raw" && e.title === "stderr"));
  }
  return events.filter((e) => e.kind === "system" || e.kind === "usage" || e.kind === "raw");
}

function eventHeading(ev: CoalescedEvent): { cls: string; label: string } {
  if (isMissingReadFileResult(ev)) return { cls: "event-label-not-found", label: tr("文件未找到", "File not found") };
  if (ev.kind === "thought") return { cls: "event-label-thought", label: "思考" };
  if (ev.kind === "tool_call") {
    return { cls: "event-label-tool_call", label: `工具调用 · ${ev.title || "tool"}` };
  }
  if (ev.kind === "tool_result") {
    return { cls: "event-label-tool_result", label: `工具返回 · ${ev.title || "result"}` };
  }
  if (ev.kind === "error") {
    return { cls: "event-label-error", label: `错误${ev.title ? ` · ${ev.title}` : ""}` };
  }
  if (ev.kind === "usage") {
    return { cls: "event-label-usage", label: ev.title || "用量" };
  }
  if (ev.kind === "text") return { cls: "", label: ev.title || "输出" };
  if (ev.kind === "raw" && ev.title === "stderr") {
    return { cls: "event-label-error", label: "stderr" };
  }
  return { cls: "", label: ev.title ? `${ev.kind} · ${ev.title}` : ev.kind };
}

function renderToolStep(block: Extract<ConversationBlock, { type: "tool" }>, expanded: boolean): string {
  const icon = block.missingFile ? `<span class="event-label-not-found">↪</span>` : block.completed
    ? `<span style="color:var(--ok);">✓</span>`
    : `<span style="color:var(--info);">⋯</span>`;
  const summary = summarizeToolStep(block.name, block.input);
  const dur = block.completed && block.endedAt > block.startedAt
    ? ` · ${fmtDuration(block.endedAt - block.startedAt)}`
    : "";
  const formattedIn = expanded && block.input ? formatToolPayload(block.input) : "";
  const formattedOut = expanded && block.output !== null ? formatToolPayload(block.output) : null;
  return `<div class="tool-step">
    <button ${buttonAttrs("toggle-expand", "tool-toggle")} data-key="${esc(block.key)}" aria-expanded="${expanded}">
      <span class="tool-step-left">
        ${icon}
        <strong>${esc(summary.actionLabel)}</strong>
        ${summary.targetSummary ? `<span class="muted mono">${esc(summary.targetSummary)}</span>` : ""}
        ${block.missingFile ? `<span class="event-label-not-found">${tr("未找到文件", "File not found")}</span>` : ""}
      </span>
      <span class="muted" style="flex-shrink:0;">${esc(dur)} ${expanded ? "⌃" : "⌄"}</span>
    </button>
    ${expanded ? `<div class="tool-body">
      ${formattedIn ? `<div class="tool-io-label">输入参数</div><pre class="tool-io-pre">${esc(formattedIn)}</pre>` : ""}
      ${formattedOut !== null ? `<div class="tool-io-label">返回结果</div><pre class="tool-io-pre">${esc(formattedOut)}</pre>` : ""}
    </div>` : ""}
  </div>`;
}

function renderChatBlocks(
  state: EmployeeDetailState,
  turn: TurnRecord,
  blocks: ConversationBlock[],
  mentionLabels?: ReadonlyMap<string, string>,
): string {
  type Activity = Extract<ConversationBlock, { type: "tool" | "thought" }>;
  const parts: string[] = [];
  let activity: Activity[] = [];
  const flush = () => {
    if (!activity.length) return;
    const key = `activity:${activity[0]!.key}`;
    const expanded = state.expandedKeys.has(key);
    const toolCount = activity.filter((block) => block.type === "tool").length;
    const missingFiles = activity.filter((block) => block.type === "tool" && block.missingFile).length;
    const title = [
      activity.some((block) => block.type === "thought") ? tr("思考过程", "Thinking") : "",
      toolCount ? `${tr("工具调用", "Tool calls")} ${toolCount}` : "",
      missingFiles ? tr(`${missingFiles} 次未找到文件`, `${missingFiles} file lookup misses`) : "",
    ].filter(Boolean).join(" · ");
    parts.push(`<div class="tool-group">
<button ${buttonAttrs("toggle-expand", "tool-toggle")} data-key="${esc(key)}" aria-expanded="${expanded}">
<strong>${title}</strong>
<span class="muted" aria-hidden="true">${expanded ? "⌃" : "⌄"}</span>
</button>
${expanded ? `<div class="tool-group-list">${activity.map((block) => block.type === "tool"
        ? renderToolStep(block, state.expandedKeys.has(block.key))
        : `<div class="think-body"><strong class="think-title">${tr("思考过程", "Thinking")}</strong><div>${esc(block.text)}</div></div>`).join("")}</div>` : ""}
</div>`);
    activity = [];
  };

  for (const block of blocks) {
    if (block.type === "tool" || block.type === "thought") {
      activity.push(block);
      continue;
    }
    flush();
    if (block.type === "error") {
      parts.push(`<div class="chat-error-box">
<div><strong>${esc(block.title)}:</strong> ${esc(block.text)}</div>
<div style="margin-top:4px;"><button class="link-btn" data-action="inspect-turn-trace" data-turn="${esc(turn.id)}">去执行流程排查 ↗</button></div>
</div>`);
      continue;
    }
    const key = `collapse:${block.key}`;
    parts.push(renderChatText(block.text, key, !state.expandedKeys.has(key), mentionLabels));
  }
  flush();
  return parts.join("");
}

function renderChatView(
  state: EmployeeDetailState,
  w: WorkerSummary,
  detail: WorkerDetailPayload | null,
  snap: DashboardSnapshot,
): string {
  const turns = [...(detail?.turns ?? [])].reverse();
  if (turns.length === 0) {
    return `<div class="chat-feed"><p class="muted empty-inline">${label("noRecords")}</p></div>`;
  }

  const dups = duplicateWorkerDisplayNames(snap.workers, snap.staff_roster);
  const displayName = workerHeadingLabel(w, snap.staff_roster, dups);
  const mentionLabels = buildMentionLabelMap(snap.workers, snap.staff_roster);
  const replyAvatar = renderEmployeeAvatarSvg({
    backend: w.backend,
    avatar: workerAvatarId(w, snap.staff_roster),
    model: w.model,
    name: workerDisplayName(w, snap.staff_roster),
    role: w.role,
    size: 34,
  });
  const turnsHtml = turns
    .map((turn, idx) => {
      const turnEvents = getChatEventsForTurn(state, detail, turn);
      const triggerMsg =
        turn.trigger_seq && detail?.trigger_messages
          ? detail.trigger_messages[turn.trigger_seq]
          : undefined;
      const promptInfo = extractTurnPrompt(turn, triggerMsg, w.name);
      const promptKey = `prompt:${turn.id}`;

      const page = state.chatEventPages.get(turn.id);
      const reachedEnd = page ? (page.reachedEnd ?? page.complete) : false;
      const moreRecorded = w.latest_turn?.id === turn.id && (w.latest_event?.id ?? 0) > (turnEvents.at(-1)?.id ?? 0);
      const uncached = detail?.turns[0]?.id !== turn.id && !detail?.events_by_turn?.[turn.id];
      const hasMore = moreRecorded || (page ? !reachedEnd : uncached || turnEvents.length >= CHAT_EVENT_PAGE_SIZE);
      // Don't show a stored final answer before the rest of a partially loaded stream.
      const blocks = buildConversationBlocks(hasMore && turnEvents.length ? { ...turn, output_text: null } : turn, turnEvents);
      const hasErrorBlock = blocks.some((b) => b.type === "error");
      const blocksHtml = renderChatBlocks(state, turn, blocks, mentionLabels);
      const windowNoticeHtml =
        page?.windowed || page?.truncated
          ? `<div class="muted" role="note" data-chat-window-notice>${esc(
              page.truncated
                ? tr(
                    "过程体积超出上限，超限字段已截断并保留最近窗口",
                    "Activity exceeded memory budget; oversized entries truncated and showing recent window",
                  )
                : tr(
                    "过程较长，当前仅显示最近活动窗口",
                    "Long activity log; showing bounded recent window only",
                  ),
            )}</div>`
          : "";
      const loadMoreHtml = `${windowNoticeHtml}${
        hasMore
          ? `<div>
<button ${buttonAttrs("load-chat-events", "link-btn")} data-turn="${esc(turn.id)}" ${page?.loading ? "disabled" : ""}>${page?.loading ? tr("正在加载过程…", "Loading activity…") : tr("加载后续过程", "Load more activity")}</button>
</div>`
          : ""
      }`;

      const fallbackErrorHtml =
        turn.status === "failed" && turn.error_message && !hasErrorBlock
          ? `<div class="chat-error-box">
<div><strong>失败 (${esc(turn.error_kind)}):</strong> ${esc(turn.error_message)}</div>
<div style="margin-top:4px;"><button class="link-btn" data-action="inspect-turn-trace" data-turn="${esc(turn.id)}">去执行流程排查 ↗</button></div>
</div>`
          : "";
      const emptyReplyHtml = !blocksHtml && !fallbackErrorHtml && !loadMoreHtml
        ? `<div class="muted">${turn.status === "running" ? "正在等待模型响应..." : "(本轮无可见文本输出)"}</div>`
        : "";

      const st = turnStatusMeta(turn.status,turn.error_kind);

      return `<div class="chat-turn">
${renderChatPrompt(`${tr("任务指令", "Task")} #${idx + 1} · ${promptInfo.label} · ${fmtTime(turn.started_at)}`,
        promptInfo.body, promptKey, state.expandedKeys.has(promptKey), mentionLabels)}

<div class="chat-reply-card">
<div class="chat-reply-head">
<span class="chat-reply-who">
${replyAvatar}
<strong title="@${esc(w.name)}">${esc(displayName)}</strong>
<span class="model-tag">${esc(turn.model || turn.backend)}</span>
</span>
<span class="badge ${st.cls}">${esc(st.label)}</span>
</div>
${blocksHtml || emptyReplyHtml}
${loadMoreHtml}
${fallbackErrorHtml}
<div class="turn-footer">
<span>${turn.status === "running" ? "正在流式执行..." : `耗时 ${fmtDuration(turn.duration_ms)} · 工具调用 ${turn.tool_calls_count}`}</span>
<button class="link-btn" data-action="inspect-turn-trace" data-turn="${esc(turn.id)}">查看执行流程 ↗</button>
</div>
</div>
</div>`;
    })
    .join("");

  return `<div class="chat-feed">${turnsHtml}</div>`;
}

function renderTraceView(state: EmployeeDetailState, detail: WorkerDetailPayload | null): string {
  const turns = detail?.turns ?? [];
  const currentTurn = turns.find((t) => t.id === state.selectedTurnId) ?? turns[0] ?? null;

  const turnsBar =
    turns.length > 1
      ? `<div class="turns-row">
${turns
            .map((t, idx) => {
              const active = currentTurn && t.id === currentTurn.id ? "active" : "";
              return `<button class="turn-chip ${active}" data-action="select-turn" data-turn="${esc(t.id)}">
                #${turns.length - idx} ${esc(t.backend)} (${esc(t.status)})
</button>`;
            })
            .join("")}
</div>`
      : "";

  const rawPromptKey = currentTurn ? `rawprompt:${currentTurn.id}` : "rawprompt";
  const rawPromptExpanded = state.expandedKeys.has(rawPromptKey);
  const rawPromptBox = currentTurn
    ? `<div class="raw-prompt-box" style="margin-bottom:8px;">
        <button class="raw-prompt-toggle" data-action="toggle-expand" data-key="${esc(rawPromptKey)}">
          <span>发给 CLI 的原始 Prompt (${currentTurn.prompt_preview.length} 字符)</span>
          <span>${rawPromptExpanded ? "收起 ⌃" : "展开 ⌄"}</span>
        </button>
        ${rawPromptExpanded ? `<pre class="tool-io-pre" style="border:none;border-top:1px solid var(--bd-2);border-radius:0;max-height:220px;">${esc(currentTurn.prompt_preview)}</pre>` : ""}
      </div>`
    : "";

  const rawSourceEvents = currentTurn ? getEventsForTurn(state, detail, currentTurn) : state.turnEvents;
  const displayEvents: CoalescedEvent[] = state.rawTraceChunks
    ? rawSourceEvents.map((ev) => ({
        key: `${ev.turn_id}:raw:${ev.seq_in_turn}`,
        kind: ev.kind,
        title: ev.title,
        content: ev.content,
        firstSeq: ev.seq_in_turn,
        lastSeq: ev.seq_in_turn,
        startedAt: ev.created_at,
        endedAt: ev.created_at,
        chunkCount: 1,
        repeatCount: 1,
      }))
    : coalesceEvents(rawSourceEvents);

  const filtered = filterCoalescedEvents(state, displayEvents);
  const eventsHtml =
    filtered.length === 0
      ? `<div class="muted" style="padding:8px 2px;">${rawSourceEvents.length === 0 ? "暂无实时执行事件。" : "当前过滤条件下暂无事件。"}</div>`
      : filtered
          .map((ev) => {
            const h = eventHeading(ev);
            const seqLabel =
              ev.firstSeq === ev.lastSeq ? `#${ev.firstSeq}` : `#${ev.firstSeq}~#${ev.lastSeq}`;
            const offset = fmtOffsetSec(currentTurn?.started_at, ev.startedAt);
            const countChip =
              ev.chunkCount > 1
                ? `<span class="count-chip">已合并 ${ev.chunkCount} 分片</span>`
                : ev.repeatCount > 1
                  ? `<span class="count-chip">×${ev.repeatCount}</span>`
                  : "";
            const isLong = ev.content.length > 320;
            const expanded = state.expandedKeys.has(ev.key);
            const shownBody = isLong && !expanded ? `${ev.content.slice(0, 320)}...` : ev.content;

            return `<div class="event-row event-${esc(isMissingReadFileResult(ev) ? "tool_result" : ev.kind)} ${h.cls === "event-label-error" ? "event-negative" : h.cls === "event-label-tool_result" ? "event-positive" : ""}">
<div class="event-head">
<span class="${esc(h.cls)}">${esc(seqLabel)} · ${esc(h.label)} ${countChip}</span>
<span class="trace-meta-right">
${offset ? `<span>${esc(offset)}</span>` : ""}
<span>${fmtTime(ev.endedAt)}</span>
</span>
</div>
<div class="event-body">${esc(shownBody)}${
                isLong
                  ? ` <button class="link-btn" data-action="toggle-expand" data-key="${esc(ev.key)}">${expanded ? "收起" : "展开全部"}</button>`
                  : ""
              }</div>
</div>`;
          })
          .join("");

  const tracePage = currentTurn && state.tracePage?.turnId === currentTurn.id ? state.tracePage : null;
  const knownTraceTailId = Math.max(rawSourceEvents.at(-1)?.id ?? 0, tracePage?.cursorId ?? 0);
  const newerTraceRecorded = Boolean(
    currentTurn &&
      detail?.worker.latest_turn?.id === currentTurn.id &&
      (detail.worker.latest_event?.id ?? 0) > knownTraceTailId,
  );
  const traceHasMore = Boolean(
    currentTurn &&
      (newerTraceRecorded ||
        (tracePage ? !tracePage.reachedEnd : rawSourceEvents.length >= CHAT_EVENT_PAGE_SIZE)),
  );
  const traceWindowNoticeHtml = tracePage?.windowed
    ? `<div class="muted" role="note" data-trace-window-notice>${esc(
        tr(
          "执行轨迹较长，当前仅显示最近事件窗口",
          "Long execution trace; showing bounded recent event window only",
        ),
      )}</div>`
    : "";
  const traceLoadMoreHtml =
    currentTurn && traceHasMore
      ? `<div>
<button ${buttonAttrs("load-trace-events", "link-btn")} data-turn="${esc(currentTurn.id)}" ${tracePage?.loading ? "disabled" : ""}>${tracePage?.loading ? tr("正在加载过程…", "Loading trace…") : tr("加载后续过程", "Load more trace")}</button>
</div>`
      : "";

  return `
    ${turnsBar}
    ${currentTurn ? `<div class="trace-status ${turnStatusMeta(currentTurn.status,currentTurn.error_kind).cls}"><strong>${esc(turnStatusMeta(currentTurn.status,currentTurn.error_kind).label)}</strong><span>${esc(currentTurn.error_message || `${fmtDuration(currentTurn.duration_ms)} · ${currentTurn.tool_calls_count} tools`)}</span></div>` : ""}
    ${rawPromptBox}
    <div class="trace-feed">${eventsHtml}</div>
    ${traceWindowNoticeHtml}
    ${traceLoadMoreHtml}
  `;
}

export function renderEmployeeDetail(state: EmployeeDetailState, w: WorkerSummary, snap: DashboardSnapshot): string {
  const detail = state.workerDetail?.worker.name === w.name ? state.workerDetail : null;
  const model = w.model || snap.effective_defaults[w.backend]?.model || "CLI";
  const effort = w.effort || snap.effective_defaults[w.backend]?.effort || "—";
  const disabled = state.readOnly || w.state === "killed" ? "disabled" : "";
  const seat = w.seat_state ?? "active";
  const seatDeliverable = snap.deliverables?.[w.name];
  const canRetire = seat === "active" && w.state !== "killed";
  const canDiscard = (w.role === "author" || w.role === "worker") && seat === "active" &&
    w.state !== "killed" && Boolean(seatDeliverable) && seatDeliverable?.lifecycle_state !== "merged";
  const takeoverDisabled = state.readOnly || state.historyBrowsingMode || !w.takeover?.supported ? "disabled" : "";
  const approvalCards = renderPendingApprovalCards(w, snap, {
    readOnly: state.readOnly,
    history: state.historyBrowsingMode,
    busyApprovalIds: state.busyApprovalIds,
  });
  const issues = countDiagnosticIssues(detail, state.turnEvents);
  const tab = (mode: EmployeeDetailState["detailViewMode"], key: string) => `<button type="button" class="nav-tab ${state.detailViewMode === mode ? "active" : ""}" data-action="set-detail-mode" data-mode="${esc(mode)}">${esc(t(key))}${mode === "trace" && issues ? ` <span class="err-count-dot">${esc(issues)}</span>` : ""}</button>`;
  const diff = detail?.diff;
  const deliverable = snap.deliverables?.[w.name];
  // Old snapshots omit worktree_exists; only an explicit false triggers repo-root fallback.
  const worktreeExists = deliverable?.worktree_exists !== false;
  const wsPath = worktreeExists ? w.workspace_path : snap.swarm?.repo_root ?? w.workspace_path;
  const diffMode = diff?.mode ?? "live";
  const changedFiles = [...new Set([
    ...(diff?.files ?? []),
    ...(diff?.dirty_files ?? []),
    ...(diff?.merged_files ?? []),
  ])];
  const metaRows = [
    [tr("外包公司", "Vendor"), w.backend], ["Model", model], ["Effort", effort],
    [tr("岗位", "Role"), roleLabel(w.role, w.capability)],
    [tr("工位分支", "Seat branch"), w.worktree_branch ?? w.workspace_mode],
    [tr("配置来源", "Policy source"), policyLayerShortLabel(w.policy_source)],
  ];
  if (w.work_access) metaRows.push([tr("本次分工", "Task access"), accessDescription(w.work_access, getLanguage() === "en")]);
  const liveCounts = diff && diffMode !== "replayed" ? diffCounts(diff) : null;
  const replayCounts = diff?.merged_stat ? statCounts(diff.merged_stat) : null;
  const summary = diffMode === "replayed" ? replayCounts : liveCounts;
  const diffStats = summary ? `<span class="diff-add">+${summary.added}</span><span class="diff-del">−${summary.removed}</span>` : "";
  const liveSection = diff && diffMode !== "replayed"
    ? renderDiffSection({
      title: diffMode === "dual" ? tr("未合入增量", "Unmerged changes") : "Diff",
      stat: diff.stat,
      files: [...new Set([...(diff.files ?? []), ...(diff.dirty_files ?? [])])],
      preview: diff.patch_preview,
      truncated: diff.truncated,
      wsPath,
      showPatch: state.showPatch,
      dirty: diff.dirty,
    })
    : "";
  const replaySection = diff && (diffMode === "replayed" || diffMode === "dual")
    ? renderDiffSection({
      title: tr("已合入变更回放", "Merged changes replay"),
      stat: diff.merged_stat ?? "",
      files: diff.merged_files ?? [],
      preview: diff.merged_patch_preview ?? "",
      truncated: Boolean(diff.merged_truncated),
      wsPath,
      showPatch: state.showPatch,
      note: diff.merged_count ? tr(`已合入 ${diff.merged_count} 次`, `Merged ×${diff.merged_count}`) : undefined,
    })
    : "";
  const config = `<div class="employee-config"><section class="panel-card"><dl class="detail-kv">${metaRows.map(([key, val]) => `<div><dt>${key}</dt><dd>${esc(val)}</dd></div>`).join("")}</dl></section>
<section class="panel-card"><div class="section-head"><strong>Diff ${diffStats}</strong>${!worktreeExists ? `<span class="badge badge-info">${tr("工位已回收 · 显示回放", "Worktree reclaimed · replay")}</span>` : ""}</div>
${diff ? `<div class="mono">HEAD ${esc(diff.head_sha ?? "—")}</div><div class="mono">${esc(diff.branch ?? "—")} → ${esc(diff.target_branch ?? "—")}</div>${liveSection}${replaySection}` : `<p class="muted">${tr("暂无独立工位 Diff", "No separate worktree diff")}</p>`}</section></div>`;
  const dups = duplicateWorkerDisplayNames(snap.workers, snap.staff_roster);
  const displayName = workerHeadingLabel(w, snap.staff_roster, dups);
  const seatTitle = workerTitleWithSeat(w, snap.staff_roster);
  const hasCustom = workerHasCustomDisplayName(w, snap.staff_roster);
  return `<section class="panel-card employee-detail" aria-label="${esc(seatTitle)}">
    <button ${buttonAttrs("close-worker-detail", "link-btn detail-back")}>${esc(t("backWorkbench"))}</button>
    <header class="employee-detail-head">${renderEmployeeAvatarSvg({ backend: w.backend, avatar: workerAvatarId(w, snap.staff_roster), model, name: workerDisplayName(w, snap.staff_roster), role: w.role, size: 60, animated: getPreferences().animatedAvatars })}
      <div><strong title="${esc(seatTitle)}">${esc(displayName)}</strong> ${renderLifecycleBadge(w, snap)} <span class="badge">${esc(stateLabel(w.state))}</span>
      <div class="muted">${hasCustom ? `@${esc(w.name)} · ` : ""}${esc(roleLabel(w.role, w.capability))} · ${esc(w.backend)} · ${esc(model)} · ${esc(effort)}</div></div>
    </header>
    <div class="detail-actions">${([["follow-up","followUp"],["open-switch","reassign"],["kill","release"],["cancel","interrupt"]] as const).map(([action,key]) => `<button ${buttonAttrs(action)} data-worker="${esc(w.name)}" ${disabled || (action === "cancel" && w.state !== "working" ? "disabled" : "")}>${label(key)}</button>`).join("")}<button ${buttonAttrs("takeover")} data-worker="${esc(w.name)}" title="${esc(w.takeover?.reason ?? "")}" ${takeoverDisabled}>${label("takeover")}</button>${canRetire ? `<button ${buttonAttrs("retire-worker")} data-worker="${esc(w.name)}" ${disabled}>${words("退役", "Retire")}</button>` : ""}${canDiscard ? `<button ${buttonAttrs("discard-worker")} data-worker="${esc(w.name)}" ${disabled}>${words("废弃交付", "Discard")}</button>` : ""}</div>
    ${approvalCards}
    ${renderRepeatRepairGateCard(w, Boolean(state.readOnly || state.historyBrowsingMode), "detail")}
    <nav class="top-nav">${tab("chat", "conversation")}${tab("trace", "trace")}${tab("config", "configDiff")}</nav>
    ${state.detailViewMode === "config" ? config : state.detailViewMode === "trace" ? renderTraceView(state, detail) : `
      ${renderChatView(state, w, detail, snap)}
      ${diff && changedFiles.length ? `<div class="detail-files"><div class="section-head"><strong>${tr("代码变更", "Code changes")} · ${changedFiles.length} <span class="pill-row">${diffStats}</span></strong><button ${buttonAttrs("show-worker-diff")}>${tr("查看 Diff", "View Diff")} ›</button></div><div class="file-chip-list">${renderDiffFiles(changedFiles, wsPath)}</div></div>` : ""}
      <div class="composer"><textarea id="chat-reply-input" class="input-sm composer-textarea" rows="1" placeholder="${tr("追加指令…", "Follow-up instruction…")}" ${disabled}></textarea>
      <button ${buttonAttrs("send-worker-chat", "btn btn-primary")} data-worker="${esc(w.name)}" ${disabled}>${esc(t("send"))}</button></div>`}
  </section>`;
}


function roundTitle(title: string): string {
  return title.replace(/^(?:wave\s+\d+|第\s*\d+\s*轮)\s*[:：·–—-]\s*(?=\S)/i, "");
}

function roundNumber(wave: SwarmRecord): string {
  return wave.wave_index == null ? words("轮次", "Wave") : words(`第 ${wave.wave_index} 轮`, `Wave ${wave.wave_index}`);
}

function teamDisplayName(team: TeamRecord, waves: readonly SwarmRecord[]): string {
  // Older teams used the first wave's title as their default name.
  if (waves.length > 1 && waves.some((wave) => wave.wave_index === 1 && wave.title === team.name)) {
    return team.repo_root.split("/").filter(Boolean).at(-1) || team.name;
  }
  return team.name;
}

export function renderTeamSwitcher(snap: DashboardSnapshot, selectedTeamId: string | null, busy: boolean): string {
  const summary = snap.teams?.find(({ team }) => team.id === selectedTeamId);
  const selected = snap.team ?? summary?.team;
  const wave = snap.swarm;
  const name = selected ? teamDisplayName(selected, snap.team_waves?.length ? snap.team_waves : summary?.waves ?? []) : wave?.title ?? t("notCreated");
  return `<button ${buttonAttrs("toggle-team-drawer", "team-switcher")} aria-haspopup="dialog" aria-label="${label("switchTeam")}" title="${esc(name)}${wave && selected ? ` / ${roundNumber(wave)} · ${esc(roundTitle(wave.title))}` : ""}" ${busy ? "disabled" : ""}>
<span class="team-marker" aria-hidden="true">◈</span><span class="team-switcher-name">${esc(name)}</span>${wave && selected ? `<span class="team-switcher-wave">${roundNumber(wave)}</span>` : ""}<span aria-hidden="true">⌄</span>
</button>`;
}

export function renderTeamSummaryPreview(snap: DashboardSnapshot, opts: { history: boolean; canManage: boolean; busy: boolean; newWaveOpen?: boolean }): string {
  const { team, swarm: current } = snap;
  if (!team) return "";
  const summary = snap.teams?.find((entry) => entry.team.id === team.id);
  const waves = snap.team_waves?.length ? snap.team_waves : summary?.waves?.length ? summary.waves : current ? [current] : [];
  const otherWaves = waves.filter((wave) => wave.id !== current?.id);
  const name = teamDisplayName(team, waves);
  const waveSeatCounts = waves.map((wave) => snap.swarm_summaries?.[wave.id]?.worker_count);
  const seatAssignments = summary?.worker_count ??
    (waveSeatCounts.length && waveSeatCounts.every((count) => count !== undefined)
      ? waveSeatCounts.reduce((total, count) => total + count, 0) : undefined);
  const status = (wave: SwarmRecord) => wave.status === "active" ? words("进行中", "In progress") : label(wave.status);
  const disabled = opts.busy ? "disabled" : "";
  return `<section class="team-current" aria-labelledby="team-current-title">
<header><p class="team-kicker">${opts.history ? words("正在回看", "Viewing history") : words("当前团队", "Current team")}</p>
<h3 id="team-current-title" title="${esc(team.name)}">${esc(name)}</h3>
${team.goal ? `<p class="muted team-current-goal">${esc(team.goal)}</p>` : ""}</header>
<div class="team-current-wave">
${current ? `<div><span class="team-kicker">${roundNumber(current)}</span><strong title="${esc(current.title)}">${esc(roundTitle(current.title))}</strong></div>
<span class="badge ${current.status === "active" ? "badge-info" : current.status === "done" ? "badge-ok" : ""}">${status(current)}</span>`
      : `<span class="muted">${words("尚未开启轮次", "No wave yet")}</span>`}
</div>
<div class="team-current-stats">
${current ? `<span>${opts.history ? words("该轮", "This wave") : words("本轮", "This wave")} <b>${esc(snap.workers.length + nativeMembers(snap).length)}</b> ${words("席", "seats")}</span>` : ""}
<span><b>${esc(waves.length)}</b> ${words("轮", "waves")}</span>
${seatAssignments !== undefined ? `<span>${words("历史累计", "All waves")} <b>${esc(seatAssignments)}</b> ${words("席次", "seat assignments")}</span>` : ""}
</div>
${opts.canManage ? `<details class="team-inline-form"${opts.newWaveOpen ? " open" : ""}><summary>${words("新开一轮", "Start a new wave")}</summary>
<form id="team-new-wave-form" data-team-id="${esc(team.id)}">
<label for="team-wave-title">${words("新轮次名称", "New wave name")}</label>
<p class="muted">${words("沿用当前团队，保留旧轮记录。新一轮不会自动派发成员。", "Keep this team and its history. Starting a new wave does not dispatch workers.")}</p>
<input class="input-sm" id="team-wave-title" required maxlength="120" placeholder="${words("例如：生产验收复核", "e.g. Production validation follow-up")}" ${disabled}>
<button type="submit" class="btn btn-sm-pad btn-primary" ${disabled}>${words("创建轮次", "Create wave")}</button>
</form>
</details>
<details class="team-inline-form"><summary>${words("重命名团队", "Rename team")}</summary>
<form id="team-rename-form" data-team-id="${esc(team.id)}">
<label for="team-name-input">${words("团队名称", "Team name")}</label>
<input class="input-sm" id="team-name-input" required maxlength="120" value="${esc(name)}" ${disabled}>
<button type="submit" class="btn btn-sm-pad" ${disabled}>${words("保存名称", "Save name")}</button>
</form>
</details>` : ""}
</section>
${otherWaves.length ? `<section class="team-wave-list" aria-labelledby="team-waves-title">
<h3 id="team-waves-title">${words("本团队的其他轮次", "Other waves in this team")}</h3>
${otherWaves.map((wave) => `<div class="team-wave-row">
<div><span class="team-kicker">${roundNumber(wave)} · ${status(wave)}</span><strong title="${esc(wave.title)}">${esc(roundTitle(wave.title))}</strong></div>
<div class="pill-row"><button ${buttonAttrs("open-history-swarm")} data-swarm-id="${esc(wave.id)}" data-team-id="${esc(team.id)}">${words("只读回看", "View history")}</button>
${wave.status === "active" && opts.canManage ? `<button ${buttonAttrs("attach-team")} data-swarm-id="${esc(wave.id)}" data-team-id="${esc(team.id)}" ${disabled}>${words("切到此轮", "Switch to wave")}</button>` : ""}</div>
</div>`).join("")}</section>` : ""}`;
}

/** Project only hunk lines into old/new line numbers; file metadata has no line number. */
export function parsePatchLines(patch: string): Array<{ text: string; oldLine?: number; newLine?: number; kind: "add" | "del" | "context" | "meta" }> {
  let oldLine = 0, newLine = 0, oldRemaining = 0, newRemaining = 0;
  return patch.trimEnd().split("\n").map((text) => {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      oldLine = Number(hunk[1]); newLine = Number(hunk[3]);
      oldRemaining = Number(hunk[2] ?? 1); newRemaining = Number(hunk[4] ?? 1);
      return { text, kind: "meta" };
    }
    if (oldRemaining > 0 && text.startsWith("-")) {
      oldRemaining--;
      return { text, oldLine: oldLine++, kind: "del" };
    }
    if (newRemaining > 0 && text.startsWith("+")) {
      newRemaining--;
      return { text, newLine: newLine++, kind: "add" };
    }
    if (oldRemaining > 0 && newRemaining > 0 && text.startsWith(" ")) {
      oldRemaining--; newRemaining--;
      return { text, oldLine: oldLine++, newLine: newLine++, kind: "context" };
    }
    return { text, kind: "meta" };
  });
}

function renderPatch(patch: string): string {
  return `<div class="diff-box" tabindex="0" aria-label="Git patch"><div class="diff-lines">${parsePatchLines(patch).map((line) =>
    `<div class="diff-line diff-${line.kind}"><span>${line.oldLine ?? ""}</span><span>${line.newLine ?? ""}</span><code>${esc(line.text)}</code></div>`,
  ).join("")}</div></div>`;
}

function statCounts(stat: string): { added: number; removed: number } | null {
  const summary = [...stat.matchAll(/(\d+) (insertion|deletion)s?\([+-]\)/g)];
  if (!summary.length) return null;
  return summary.reduce((totals, [, count, kind]) => {
    if (kind === "insertion") totals.added += Number(count);
    else totals.removed += Number(count);
    return totals;
  }, { added: 0, removed: 0 });
}

function renderDiffFiles(files: string[], wsPath: string): string {
  return files.map((file) =>
    `<button ${buttonAttrs("open-file", "file-chip")} data-file="${esc(file)}" data-ws="${esc(wsPath)}">${esc(file)} ↗</button>`).join("");
}

function renderDiffSection(opts: {
  title: string;
  stat: string;
  files: string[];
  preview: string;
  truncated: boolean;
  wsPath: string;
  showPatch: boolean;
  dirty?: boolean | undefined;
  note?: string;
}): string {
  const counts = statCounts(opts.stat);
  const stats = counts
    ? `<span class="diff-add">+${esc(counts.added)}</span><span class="diff-del">−${esc(counts.removed)}</span>`
    : "";
  return `<div class="diff-section">
<div class="section-head"><strong>${esc(opts.title)} ${stats}</strong>${opts.dirty !== undefined ? `<span class="badge ${opts.dirty ? "badge-warn" : "badge-ok"}">${esc(t(opts.dirty ? "dirty" : "clean"))}</span>` : ""}${opts.note ? `<span class="badge">${esc(opts.note)}</span>` : ""}</div>
${opts.files.length ? `<div class="file-chip-list">${renderDiffFiles(opts.files, opts.wsPath)}</div>` : ""}
${opts.preview ? `<button ${buttonAttrs("toggle-patch")}>${opts.showPatch ? tr("收起 Patch", "Hide patch") : tr("查看 Patch", "Show patch")}</button>` : ""}
${opts.showPatch && opts.preview ? `${renderPatch(opts.preview)}${opts.truncated ? `<span class="muted">${tr("预览已截断", "Preview truncated")}</span>` : ""}` : ""}
</div>`;
}

function diffCounts(diff: WorkspaceDiffResult): { added: number; removed: number } | null {
  const summary = statCounts(diff.stat);
  if (summary) return summary;
  if (diff.truncated || !diff.patch_preview) return null;
  const lines = parsePatchLines(diff.patch_preview);
  return { added: lines.filter((line) => line.kind === "add").length, removed: lines.filter((line) => line.kind === "del").length };
}
