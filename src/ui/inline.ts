import { App, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import type {
  DashboardSnapshot,
  TurnRecord,
  UiFocusState,
  UiPreferencesRecord,
  WorkerDetailPayload,
  WorkerEvent,
  WorkerState,
  WorkerSummary,
} from "../shared/types.js";
import { STUDIO_AVATAR_URIS } from "./assets_studio.generated.js";
import { registerEmployeeAvatarAssets, renderBrandLogoSvg, renderEmployeeAvatarSvg } from "./avatars_3d.js";
import { readBrowserWorkbench } from "./browser_workbench.js";
import { nativeMembers, runningNativeMembers, renderNativeExecutions } from "./native_view.js";
import { applyPreferences, getLanguage, getPreferences, hydratePreferences, t } from "./i18n.js";
import { esc, renderMarkdown } from "./markdown.js";
import {
  buildMentionLabelMap,
  duplicateWorkerDisplayNames,
  projectTeamTaskCard,
  workerAvatarId,
  workerDisplayName,
  workerHeadingLabel,
  workerTitleWithSeat,
} from "./swarm_view_model.js";
import {
  applyHostDisplayMode,
  clearFocusQueueIfSwarmChanged,
  confirmFullscreenRequest,
  drainQueuedFocus,
  inlineApprovalFocusWorker,
  isWorkbenchExpansionAuthorized,
  renderInlineApprovalBadge,
  runApprovalFocus,
  type HostFullscreenState,
  type InlineFocusIO,
  type InlineFocusState,
  type InlineQueuedFocus,
} from "./views_session.js";
import { coalesceEvents } from "./trace_model.js";
import {
  isValidWorkBuddySwarmId,
  openWorkBuddyPanelViaTool,
  workBuddyAgentOwnedError,
  type WorkBuddyPanelState,
} from "./workbuddy_panel.js";
import {
  DETAIL_EVENT_PAGE_SIZE,
  MAX_PENDING_CATCHUP_RETRIES,
  computeWorkerDetailKey,
  createPollScheduler,
  executeBoundedTurnCatchUp,
  nextPollDelay,
  planDetailPostSyncCatchUp,
  planWorkerDetailSync,
  recordPendingDetailRetry,
  type PendingCatchUp,
  type PendingDetailRetry,
  type TurnCatchUpController,
} from "./polling.js";

registerEmployeeAvatarAssets(STUDIO_AVATAR_URIS);

const MAX_INLINE_TURN_EVENTS = 200;
const MAX_INLINE_CATCHUP_BATCHES = 2;

type InlineSnapshot = DashboardSnapshot & { workbench_url?: string };

export interface InlineStaticReceipt {
  status: string;
  message: string;
  isError: boolean;
  schedule?: true;
  goal?: string;
  acceptance?: string[];
}

function scheduleAcceptance(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

export type InlineToolInputClassification = {
  isScheduleInput: boolean;
  bindSwarmId: string | null;
  focusWorker: string | null;
  collapsed: boolean | null;
  allowSchedulePoll: boolean;
};

export type InlineToolResultDecision =
  | {
      kind: "static_receipt";
      receipt: InlineStaticReceipt;
    }
  | {
      kind: "snapshot";
      snapshot: InlineSnapshot;
      inlineMode?: "dispatch" | "recap";
      defaultCollapsed?: boolean;
      shouldReloadImmediately: boolean;
    }
  | {
      kind: "verify_dispatched";
      swarmId: string;
      workbenchUrl?: string;
      receipt: InlineStaticReceipt;
    }
  | {
      kind: "legacy_reload";
      inlineMode?: "dispatch" | "recap";
      defaultCollapsed?: boolean;
    };

function isObjectWorkerList(workers: unknown): workers is WorkerSummary[] {
  return Array.isArray(workers) && workers.every((item) => Boolean(item && typeof item === "object" && "name" in item));
}

function readToolResultText(result: { content?: Array<{ type?: string; text?: string }> } | null | undefined): string {
  const parts = Array.isArray(result?.content)
    ? result!.content.filter((item) => item?.type === "text" && typeof item.text === "string").map((item) => item.text!.trim())
    : [];
  return parts.filter(Boolean).join("\n");
}

/**
 * Pure Stage-1 guard: classify `ontoolinput` arguments so schedule invocations never
 * bind an unrelated `swarm_id` or arm polling before the tool result arrives.
 */
export function classifyInlineToolInput(args: Record<string, unknown> | null | undefined): InlineToolInputClassification {
  if (args && Object.prototype.hasOwnProperty.call(args, "schedule") && args.schedule !== undefined) {
    return {
      isScheduleInput: true,
      bindSwarmId: null,
      focusWorker: null,
      collapsed: null,
      allowSchedulePoll: false,
    };
  }
  return {
    isScheduleInput: false,
    bindSwarmId: typeof args?.swarm_id === "string" && args.swarm_id ? args.swarm_id : null,
    focusWorker: typeof args?.focus_worker === "string" && args.focus_worker ? args.focus_worker : null,
    collapsed: typeof args?.collapsed === "boolean" ? args.collapsed : null,
    allowSchedulePoll: true,
  };
}

/**
 * Pure Stage-1 guard: in MCP inline mode without an explicit `swarmId`, never auto-hydrate
 * by calling `loadSnapshot()` on connect; direct URL mode keeps existing behavior.
 */
export function shouldAutoHydrateOnConnect(opts: {
  isMcp: boolean;
  swarmId: string | null;
  hydrationBlocked: boolean;
}): boolean {
  if (opts.hydrationBlocked) return false;
  if (!opts.isMcp) return true;
  return Boolean(opts.swarmId);
}

/**
 * Pure Stage-1 guard: classify `ontoolresult` for static schedule receipts (`preview` /
 * `preparing` / `failed` / `no_hydrate`) vs. verified `dispatched` snapshots vs. legacy
 * `dispatch` / `recap` payloads.
 */
export function classifyInlineToolResult(result: {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
} | null | undefined): InlineToolResultDecision {
  const sc = result?.structuredContent;
  const textFallback = readToolResultText(result);
  const inlineModeRaw = sc?.inline_mode;
  const defaultCollapsed = typeof sc?.default_collapsed === "boolean" ? sc.default_collapsed : undefined;
  const inlineModeHint = inlineModeRaw === "recap" ? "recap" : inlineModeRaw === "dispatch" ? "dispatch" : undefined;

  if (result?.isError === true) {
    const errText =
      (typeof sc?.error === "string" && sc.error.trim()) ||
      textFallback ||
      "Tool execution failed.";
    return {
      kind: "static_receipt",
      receipt: {
        status: typeof sc?.status === "string" ? sc.status : "failed",
        message: errText,
        isError: true,
        ...(inlineModeRaw === "schedule" ? { schedule: true, acceptance: scheduleAcceptance(sc?.acceptance) } : {}),
      },
    };
  }

  if (sc && (sc.no_hydrate === true || (inlineModeRaw === "schedule" && sc.status !== "dispatched"))) {
    const status = typeof sc.status === "string" ? sc.status : "preview";
    const message =
      (typeof sc.error === "string" && sc.error.trim()) ||
      textFallback ||
      (status === "preparing"
        ? "Schedule request is currently preparing."
        : status === "failed"
          ? "Schedule request failed."
          : "Schedule preview ready.");
    return {
      kind: "static_receipt",
      receipt: {
        status,
        message,
        isError: status === "failed",
        ...(inlineModeRaw === "schedule" ? { schedule: true, acceptance: scheduleAcceptance(sc.acceptance) } : {}),
      },
    };
  }

  if (sc && inlineModeRaw === "schedule" && sc.status === "dispatched") {
    const receiptSwarmId = typeof sc.swarm_id === "string" && sc.swarm_id ? sc.swarm_id : null;
    const workbenchUrl = typeof sc.workbench_url === "string" ? sc.workbench_url : undefined;
    const candidate = (sc.snapshot && typeof sc.snapshot === "object"
      ? sc.snapshot
      : sc) as Partial<InlineSnapshot>;
    const snapSwarmId = candidate.swarm && typeof candidate.swarm === "object" ? candidate.swarm.id : null;
    if (
      receiptSwarmId &&
      snapSwarmId === receiptSwarmId &&
      isObjectWorkerList(candidate.workers)
    ) {
      const merged: InlineSnapshot = {
        ...(candidate as InlineSnapshot),
        ...(workbenchUrl && !candidate.workbench_url ? { workbench_url: workbenchUrl } : {}),
      };
      return {
        kind: "snapshot",
        snapshot: merged,
        defaultCollapsed,
        shouldReloadImmediately: Boolean(merged.projected),
      };
    }
    if (receiptSwarmId && !sc.snapshot) {
      return {
        kind: "verify_dispatched",
        swarmId: receiptSwarmId,
        ...(workbenchUrl ? { workbenchUrl } : {}),
        receipt: {
          status: "dispatched",
          message: textFallback || `Dispatched swarm ${receiptSwarmId}.`,
          isError: false,
        },
      };
    }
    return {
      kind: "static_receipt",
      receipt: {
        status: "failed",
        message: textFallback || "Dispatched schedule receipt lacked a matching swarm snapshot.",
        isError: true,
      },
    };
  }

  if (sc && isObjectWorkerList(sc.workers)) {
    const snap = sc as unknown as InlineSnapshot;
    return {
      kind: "snapshot",
      snapshot: snap,
      inlineMode: inlineModeHint,
      defaultCollapsed,
      shouldReloadImmediately: Boolean(snap.projected),
    };
  }

  return {
    kind: "legacy_reload",
    inlineMode: inlineModeHint,
    defaultCollapsed,
  };
}
declare const __POLY_SWARM_EMBED_WORKBENCH__: boolean;

let app: App | null = null;
let hostTheme: "light" | "dark" | undefined;
let snapshot: DashboardSnapshot | null = null;
let swarmId: string | null = null;
let selected: string | null = null;
let expanded: string | null = null;
let detail: WorkerDetailPayload | null = null;
let detailRequest = 0;
let turnEventsRequest = 0;
let lastInlineDetailKey: string | null = null;
let lastInlineWorkerState: WorkerState | null = null;
let inlineTurnEvents: WorkerEvent[] = [];
let inlineTurnEventsTurnId: string | null = null;
let inlinePendingCatchUp: PendingCatchUp | null = null;
let inlinePendingDetailRetry: PendingDetailRetry | null = null;
let inlineDetailInFlight = false;
let inlineDetailInFlightTarget: {
  swarmId: string;
  name: string;
  detailKey: string | null;
  bindEpoch: number;
  pollEpoch: number;
  promise: Promise<void>;
} | null = null;
let inlineTurnEventsInFlightTarget: {
  swarmId: string;
  name: string;
  turnId: string;
  bindEpoch: number;
  pollEpoch: number;
  isCatchUp: boolean;
  targetEventId: number | null;
  expectedWorkerState: WorkerState | null;
  demandVersion: number;
  forceVerifyTail: boolean;
  promise: Promise<void>;
} | null = null;
let inlineDetailInterruptedByHide = false;
let mediaQueryList: MediaQueryList | null = null;
let mediaListener: (() => void) | null = null;
let collapsed = false;
let userToggledCollapse = false;
let inlineMode: "dispatch" | "recap" = "dispatch";
let showGuide = false;
let workbenchUrl: string | null = null;
let showWorkbenchLink = false;
let expandFailed = false;
let hostFullscreen = false;
let displayedSwarm: string | null = null;
let sidebarBusy = false;
let pendingFocusWorker: InlineQueuedFocus | null = null;
let bindEpoch = 0;
let fullscreenAllowedEpoch: number | null = null;
let fullscreenInFlight = false;
let lastFocusSeq = 0;
let error = "";
let previousMarkup = "";
let preferenceBusy = false;
let workBuddyHost = false;
let workBuddyReadBlocked = false;
let elapsedTimer: number | null = null;
let inlineResizeObserver: ResizeObserver | null = null;
let inlineDisposed = false;
let inlineConnected = false;
let hydrationBlocked = false;
let staticReceipt: InlineStaticReceipt | null = null;
const INLINE_ACTION_TOKEN_STORAGE_KEY = "poly-swarm:action_token";
let cachedInlineActionToken: string | null = null;
let visibilityListener: (() => void) | null = null;
let workbenchBridge: {
  openEmbeddedWorkbench: typeof import("./app.js").openEmbeddedWorkbench;
  reportDashboardError: typeof import("./app.js").reportDashboardError;
  setEmbeddedWorkbenchHidden: typeof import("./app.js").setEmbeddedWorkbenchHidden;
  disposeEmbeddedWorkbench: typeof import("./app.js").disposeEmbeddedWorkbench;
} | null = null;

const label = (key: string) => esc(t(key));
const words = (zh: string, en: string) => esc(getLanguage() === "en" ? en : zh);
const compact = (n: number) => n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
const statusKeys = { working: "running", waiting: "idle", error: "error", stopped: "stopped", killed: "killed" };

function cost(usage: DashboardSnapshot["usage_totals"]): string {
  const known = usage.known_cost_usd;
  return [
    usage.priced_turns && known !== undefined ? `${label("knownCost")} $${esc(known.toFixed(known > 0 && known < 0.01 ? 4 : 2))}` : label("noPricing"),
    usage.unpriced_turns ? `${label("unpricedTurns")}: ${esc(usage.unpriced_turns)}` : "",
  ].filter(Boolean).join(" · ");
}

async function toggleLanguage(): Promise<void> {
  if (preferenceBusy) return;
  preferenceBusy = true;
  render();
  try {
    const patch = { language: getLanguage() === "en" ? "zh-CN" : "en" };
    const result = await call<{ ui_preferences: UiPreferencesRecord }>(
      "app_preferences", { op: "set", patch }, "/api/preferences", "POST", { patch },
    );
    hydratePreferences(result.ui_preferences);
    applyPreferences(hostTheme);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  } finally {
    preferenceBusy = false;
    render();
  }
}

function elapsed(w: WorkerSummary): string {
  const ms = w.latest_turn?.started_at ? Date.now() - w.latest_turn.started_at : 0;
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m${seconds % 60}s` : `${seconds}s`;
}

function readInlineSessionStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) return window.sessionStorage;
  } catch {
    // Private host or disabled storage.
  }
  try {
    if (typeof sessionStorage !== "undefined") return sessionStorage;
  } catch {
    // Private host or disabled storage.
  }
  return null;
}

export function consumeInlineActionTokenFromHash(): string | null {
  if (typeof window === "undefined") return null;
  const rawHash = typeof window.location?.hash === "string" ? window.location.hash : "";
  if (!rawHash || rawHash === "#") return null;
  const fragment = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  const params = new URLSearchParams(fragment);
  if (!params.has("action_token")) return null;
  const token = params.get("action_token")?.trim() || null;
  params.delete("action_token");
  const remaining = params.toString();
  const nextHash = remaining ? `#${remaining}` : "";
  try {
    if (typeof window.history?.replaceState === "function") {
      const nextUrl = `${window.location.pathname ?? ""}${window.location.search ?? ""}${nextHash}`;
      window.history.replaceState(null, "", nextUrl);
    } else if (window.location) {
      window.location.hash = nextHash;
    }
  } catch {
    // Restricted frames may block history/location mutations.
  }
  if (token) {
    cachedInlineActionToken = token;
    try {
      readInlineSessionStorage()?.setItem(INLINE_ACTION_TOKEN_STORAGE_KEY, token);
    } catch {
      // Fall back to in-memory token when sessionStorage is unavailable.
    }
  }
  return token;
}

export function resolveInlineActionToken(): string | null {
  const fromHash = consumeInlineActionTokenFromHash();
  if (fromHash) return fromHash;
  if (cachedInlineActionToken) return cachedInlineActionToken;
  try {
    const stored = readInlineSessionStorage()?.getItem(INLINE_ACTION_TOKEN_STORAGE_KEY)?.trim() || null;
    if (stored) {
      cachedInlineActionToken = stored;
      return stored;
    }
  } catch {
    // Ignore storage read errors.
  }
  const fromSnap = (snapshot as { ui_action_token?: unknown } | null)?.ui_action_token;
  return typeof fromSnap === "string" && fromSnap.trim() ? fromSnap.trim() : null;
}

async function call<T>(
  name: string,
  args: Record<string, unknown>,
  url: string,
  method: "GET" | "POST" = "GET",
  httpBody?: unknown,
): Promise<T> {
  if (app) {
    const result = await app.callServerTool({ name, arguments: args });
    if (!result.isError && result.structuredContent) return result.structuredContent as T;
    const message = result.content.find((item) => item.type === "text")?.text;
    throw new Error(message ?? `Tool ${name} failed`);
  }
  const headers: Record<string, string> = {};
  if (method === "POST") {
    headers["Content-Type"] = "application/json";
    const actionToken = resolveInlineActionToken();
    if (actionToken) headers["X-Poly-Swarm-Action-Token"] = actionToken;
  }
  const response = await fetch(url, {
    method, ...(method === "POST" ? {
      headers, body: JSON.stringify(httpBody ?? args),
    } : {}),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

function isInlinePollingSuppressed(): boolean {
  return hydrationBlocked || workBuddyReadBlocked || (app !== null && !swarmId);
}

function isInlineHidden(): boolean {
  if (inlineDisposed) return true;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return true;
  if (displayedSwarm !== null) return true;
  return false;
}

function syncElapsedTimer(): void {
  const needElapsed =
    !inlineDisposed &&
    !isInlineHidden() &&
    !collapsed &&
    Boolean(snapshot?.workers.some((w) => w.state === "working"));
  if (needElapsed && elapsedTimer === null) {
    elapsedTimer = window.setInterval(tickElapsed, 1000);
  } else if (!needElapsed && elapsedTimer !== null) {
    window.clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

function hasInlinePendingDetailRetry(targetSwarmId: string | null = swarmId, targetWorker: string | null = expanded): boolean {
  return Boolean(
    inlinePendingDetailRetry &&
      !inlinePendingDetailRetry.exhausted &&
      targetSwarmId &&
      targetWorker &&
      inlinePendingDetailRetry.swarmId === targetSwarmId &&
      inlinePendingDetailRetry.workerName === targetWorker,
  );
}

function getExhaustedDetailKey(targetSwarmId: string | null = swarmId, targetWorker: string | null = expanded): string | null {
  if (
    !inlinePendingDetailRetry?.exhausted ||
    !targetSwarmId ||
    !targetWorker ||
    inlinePendingDetailRetry.swarmId !== targetSwarmId ||
    inlinePendingDetailRetry.workerName !== targetWorker
  ) {
    return null;
  }
  return inlinePendingDetailRetry.detailKey;
}

function markHiddenDetailIfInterrupted(): void {
  if (inlineDetailInFlight && !collapsed && Boolean(swarmId) && Boolean(expanded)) {
    inlineDetailInterruptedByHide = true;
  }
}

function resumeInlineFromHidden(): void {
  if (inlineDisposed || isInlineHidden() || isInlinePollingSuppressed()) return;
  const interrupted = inlineDetailInterruptedByHide;
  inlineDetailInterruptedByHide = false;
  inlineScheduler.setHidden(
    false,
    interrupted ? { forceDetail: true, skipNoopRender: true } : undefined,
  );
}

function hasInlinePendingWork(): boolean {
  return Boolean((inlinePendingCatchUp || hasInlinePendingDetailRetry()) && !collapsed && !isInlineHidden());
}

function ensureInlineCatchUpScheduled(): void {
  if (hasInlinePendingWork() && !inlineScheduler.isInFlight && !inlineScheduler.hasTimer) {
    inlineScheduler.scheduleNext();
  }
}

function buildInlineScheduler() {
  return createPollScheduler<{
    next: InlineSnapshot;
    reqSwarmId: string | null;
    reqBindEpoch: number;
  }>({
    isHidden: () => isInlineHidden() || isInlinePollingSuppressed(),
    shouldDeferPoll: () => preferenceBusy,
    getDelay: () =>
      isInlinePollingSuppressed()
        ? null
        : nextPollDelay(snapshot, {
            hidden: isInlineHidden(),
            surface: "inline",
            inlineMode,
            hasPendingCatchUp: hasInlinePendingWork(),
          }),
    fetch: async () => {
      const reqSwarmId = swarmId;
      const reqBindEpoch = bindEpoch;
      const query = new URLSearchParams({ surface: "inline", ...(reqSwarmId ? { swarm_id: reqSwarmId } : {}) });
      const next = await call<InlineSnapshot>("app_get_dashboard", {
        surface: "inline", ...(reqSwarmId ? { swarm_id: reqSwarmId } : {}),
      }, `/api/dashboard?${query}`);
      return { next, reqSwarmId, reqBindEpoch };
    },
    isCurrent: ({ reqSwarmId, reqBindEpoch }) =>
      !inlineDisposed && !isInlinePollingSuppressed() && reqSwarmId === swarmId && reqBindEpoch === bindEpoch,
    apply: async ({ next, reqSwarmId, reqBindEpoch }, ctx) => {
      await applyInlinePollResult(next, reqSwarmId, reqBindEpoch, ctx.epoch, ctx.forceDetail);
    },
    onError: (err) => {
      const message = err instanceof Error ? err.message : String(err);
      if (workBuddyHost && workBuddyAgentOwnedError(message)) {
        workBuddyReadBlocked = true;
        error = legacyWorkBuddyConnectionMessage();
        render();
        return;
      }
      if (!snapshot) {
        error = message;
        render();
      }
    },
  });
}

let inlineScheduler = buildInlineScheduler();

function resetInlineDetailState(): void {
  detail = null;
  lastInlineDetailKey = null;
  lastInlineWorkerState = null;
  inlineTurnEvents = [];
  inlineTurnEventsTurnId = null;
  inlinePendingCatchUp = null;
  inlinePendingDetailRetry = null;
  inlineDetailInFlight = false;
  inlineDetailInFlightTarget = null;
  inlineTurnEventsInFlightTarget = null;
  inlineDetailInterruptedByHide = false;
  ++detailRequest;
  ++turnEventsRequest;
}

function bindSwarm(id: string | null): void {
  // Same-group polls re-enter here; only a real binding change discards a queued badge click.
  clearFocusQueueIfSwarmChanged(swarmId, id, {
    get pendingFocusWorker() { return pendingFocusWorker; },
    set pendingFocusWorker(value) { pendingFocusWorker = value; },
  });
  if (swarmId === id) return;
  ++bindEpoch;
  inlineScheduler.bumpEpoch();
  pendingFocusWorker = null;
  fullscreenAllowedEpoch = null;
  fullscreenInFlight = false;
  hostFullscreen = false;
  swarmId = id;
  sidebarBusy = false;
  snapshot = null;
  selected = expanded = null;
  resetInlineDetailState();
  lastFocusSeq = 0;
  userToggledCollapse = false;
  showGuide = showWorkbenchLink = expandFailed = false;
  workBuddyReadBlocked = false;
  workbenchUrl = null;
  error = "";
  if (__POLY_SWARM_EMBED_WORKBENCH__) syncWorkbenchDisplay();
}

function applySnapshot(snap: InlineSnapshot): void {
  if (snap.swarm) bindSwarm(snap.swarm.id);
  if (snap.workbench_url) {
    try {
      const url = new URL(snap.workbench_url);
      if (url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.username && !url.password &&
          url.pathname === "/codex" && url.searchParams.get("swarm_id") === swarmId) {
        workbenchUrl = url.href;
      }
    } catch {
      // Host guidance remains available if there is no usable local workbench URL.
    }
  }
  snapshot = snap;
  if (snap.ui_preferences && !preferenceBusy) {
    hydratePreferences(snap.ui_preferences);
    applyPreferences(hostTheme);
  }
  const focus = snap.ui_focus;
  if (swarmId && focus?.swarm_id === swarmId && focus.seq > lastFocusSeq) {
    lastFocusSeq = focus.seq;
    if (focus.worker_name && snap.workers.some((w) => w.name === focus.worker_name)) selected = focus.worker_name;
  }
  if (!snap.workers.some((w) => w.name === selected)) selected = snap.workers[0]?.name ?? null;
  if (expanded && !snap.workers.some((w) => w.name === expanded)) {
    expanded = null;
    resetInlineDetailState();
  }
}

function maxNullableEventId(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null {
  const na = typeof a === "number" && a > 0 ? a : 0;
  const nb = typeof b === "number" && b > 0 ? b : 0;
  const m = Math.max(na, nb);
  return m > 0 ? m : null;
}

function inlineLiveEventId(
  worker: WorkerSummary | null | undefined,
  turnId: string | null,
): number {
  return turnId && worker?.latest_event?.turn_id === turnId ? worker.latest_event.id : 0;
}

function currentInlineTurnTailId(turnId: string): number {
  return inlineTurnEventsTurnId === turnId ? (inlineTurnEvents.at(-1)?.id ?? 0) : 0;
}

function getSnapshotLiveEventId(
  targetSwarmId: string,
  workerName: string,
  turnId: string,
): number {
  if (snapshot?.swarm?.id !== targetSwarmId) return 0;
  const worker = snapshot.workers.find((w) => w.name === workerName) ?? null;
  return inlineLiveEventId(worker, turnId);
}

async function syncExpandedInlineWorker(
  next: DashboardSnapshot,
  forceDetailFromCtx = false,
): Promise<void> {
  if (inlineDisposed || isInlineHidden()) return;

  const activeSwarmId = next.swarm?.id ?? null;
  const worker = expanded ? next.workers.find((w) => w.name === expanded) ?? null : null;
  const liveTurnId = worker?.latest_turn?.id ?? null;
  if (inlinePendingCatchUp && (!worker || !liveTurnId || inlinePendingCatchUp.turnId !== liveTurnId)) {
    inlinePendingCatchUp = null;
  }
  const snapLiveEventId =
    activeSwarmId && worker && liveTurnId ? inlineLiveEventId(worker, liveTurnId) : 0;
  if (
    activeSwarmId &&
    worker &&
    liveTurnId &&
    snapLiveEventId > 0 &&
    inlineTurnEventsInFlightTarget &&
    inlineTurnEventsInFlightTarget.swarmId === activeSwarmId &&
    inlineTurnEventsInFlightTarget.name === worker.name &&
    inlineTurnEventsInFlightTarget.turnId === liveTurnId &&
    inlineTurnEventsInFlightTarget.bindEpoch === bindEpoch &&
    inlineTurnEventsInFlightTarget.pollEpoch === inlineScheduler.currentEpoch
  ) {
    const prevTarget = inlineTurnEventsInFlightTarget.targetEventId;
    const nextTarget = maxNullableEventId(prevTarget, snapLiveEventId);
    if (nextTarget !== prevTarget) {
      inlineTurnEventsInFlightTarget.targetEventId = nextTarget;
      inlineTurnEventsInFlightTarget.demandVersion += 1;
    }
    if (inlineTurnEventsInFlightTarget.isCatchUp && inlinePendingCatchUp?.turnId === liveTurnId) {
      inlinePendingCatchUp = {
        ...inlinePendingCatchUp,
        targetEventId: maxNullableEventId(inlinePendingCatchUp.targetEventId, nextTarget),
      };
    }
  }
  const fallbackTailId =
    detail &&
    worker &&
    detail.worker.name === worker.name &&
    detail.turns[0]?.id === liveTurnId
      ? (detail.latest_turn_events.at(-1)?.id ?? 0)
      : 0;
  const knownTailId =
    liveTurnId && inlineTurnEventsTurnId === liveTurnId
      ? (inlineTurnEvents.at(-1)?.id ?? fallbackTailId)
      : fallbackTailId;
  const exhaustedKey = getExhaustedDetailKey(activeSwarmId, worker?.name ?? null);
  const currentDetailKey =
    activeSwarmId && worker ? computeWorkerDetailKey(next, worker) : null;
  const canForceDetail = !(
    exhaustedKey &&
    currentDetailKey &&
    exhaustedKey === currentDetailKey
  );
  const syncPlan = planWorkerDetailSync({
    snapshot: next,
    selectedWorkerName: expanded,
    detailVisible: Boolean(activeSwarmId && worker && !collapsed && !isInlineHidden()),
    currentDetail: detail,
    currentSwarmId: swarmId,
    lastSyncedDetailKey: lastInlineDetailKey,
    previousWorkerState: lastInlineWorkerState,
    selectedTurnId: liveTurnId,
    knownTurnEventTailId: knownTailId,
    forceDetail:
      canForceDetail &&
      (Boolean(forceDetailFromCtx) || hasInlinePendingDetailRetry(activeSwarmId, worker?.name ?? null)),
    exhaustedDetailKey: exhaustedKey,
    pendingCatchUp: inlinePendingCatchUp,
    turnEventsTurnId: inlineTurnEventsTurnId,
  });

  if ((syncPlan.fetchDetail || syncPlan.reloadTurnEvents) && activeSwarmId && worker) {
    await loadDetail(activeSwarmId, worker.name, {
      detailKey: syncPlan.detailKey,
      expectedBindEpoch: bindEpoch,
      expectedPollEpoch: inlineScheduler.currentEpoch,
    });
  } else if (syncPlan.fetchTurnEvents && syncPlan.turnId && activeSwarmId && worker) {
    const pendingTarget =
      inlinePendingCatchUp?.turnId === syncPlan.turnId
        ? inlinePendingCatchUp.targetEventId
        : null;
    const snapLiveId = inlineLiveEventId(worker, syncPlan.turnId);
    const targetEventId = maxNullableEventId(pendingTarget, snapLiveId > 0 ? snapLiveId : null);
    await fetchInlineTurnEventsDelta(syncPlan.turnId, syncPlan.afterEventId, {
      isCatchUp: syncPlan.isCatchUp,
      targetEventId,
      forceVerifyTail: syncPlan.isCatchUp && targetEventId === null,
      expectedBindEpoch: bindEpoch,
      expectedPollEpoch: inlineScheduler.currentEpoch,
      expectedSwarmId: activeSwarmId,
      expectedWorkerName: worker.name,
      expectedWorkerState: syncPlan.nextWorkerState,
    });
  } else if (syncPlan.nextWorkerState) {
    lastInlineWorkerState = syncPlan.nextWorkerState;
  }
}

async function applyInlinePollResult(
  next: InlineSnapshot,
  reqSwarmId: string | null,
  reqBindEpoch: number,
  pollEpoch: number,
  forceDetailFromCtx = false,
): Promise<void> {
  if (
    inlineDisposed ||
    reqSwarmId !== swarmId ||
    reqBindEpoch !== bindEpoch ||
    pollEpoch !== inlineScheduler.currentEpoch ||
    isInlineHidden() ||
    !isObjectWorkerList(next?.workers) ||
    (reqSwarmId !== null && next.swarm?.id !== reqSwarmId)
  ) {
    return;
  }
  if (!snapshot) error = "";
  applySnapshot(next);
  render();
  await syncExpandedInlineWorker(next, forceDetailFromCtx);
}

async function verifyDispatchedSwarm(
  targetSwarmId: string,
  candidateWorkbenchUrl: string | undefined,
  expectedBindEpoch: number,
  expectedPollEpoch: number,
): Promise<void> {
  try {
    const query = new URLSearchParams({ surface: "inline", swarm_id: targetSwarmId });
    const fetched = await call<InlineSnapshot>(
      "app_get_dashboard",
      { surface: "inline", swarm_id: targetSwarmId },
      `/api/dashboard?${query}`,
    );
    if (
      inlineDisposed ||
      expectedBindEpoch !== bindEpoch ||
      expectedPollEpoch !== inlineScheduler.currentEpoch
    ) {
      return;
    }
    if (fetched?.swarm?.id !== targetSwarmId || !isObjectWorkerList(fetched.workers)) {
      inlineScheduler.bumpEpoch();
      return;
    }
    hydrationBlocked = false;
    staticReceipt = null;
    const merged: InlineSnapshot = {
      ...fetched,
      ...(candidateWorkbenchUrl && !fetched.workbench_url ? { workbench_url: candidateWorkbenchUrl } : {}),
    };
    applySnapshot(merged);
    if (!isInlineHidden()) render();
    await syncExpandedInlineWorker(merged, false);
    if (
      !inlineDisposed &&
      !isInlineHidden() &&
      !isInlinePollingSuppressed() &&
      swarmId === targetSwarmId
    ) {
      inlineScheduler.scheduleNext();
    }
  } catch {
    // Keep the static dispatched receipt and suppressed polling when targeted verification fails.
  }
}

function makeInlineCatchUpController(
  turnId: string,
  req: number,
  expectedBind: number,
  expectedPoll: number,
  expectedSwarmId: string,
  expectedWorkerName: string,
): TurnCatchUpController {
  return {
    getTurnEvents: () => inlineTurnEvents,
    setTurnEvents: (events) => {
      inlineTurnEvents = events;
      if (detail) detail = { ...detail, latest_turn_events: inlineTurnEvents };
    },
    getTurnEventsTurnId: () => inlineTurnEventsTurnId,
    setTurnEventsTurnId: (id) => {
      inlineTurnEventsTurnId = id;
    },
    getPendingCatchUp: () => inlinePendingCatchUp,
    setPendingCatchUp: (next) => {
      inlinePendingCatchUp = next;
    },
    isCurrent: () =>
      !inlineDisposed &&
      req === turnEventsRequest &&
      expectedBind === bindEpoch &&
      expectedPoll === inlineScheduler.currentEpoch &&
      swarmId === expectedSwarmId &&
      expanded === expectedWorkerName &&
      !isInlineHidden() &&
      Boolean(detail) &&
      detail!.turns[0]?.id === turnId,
    fetchTurnEvents: async (targetTurnId, after) => {
      const query = new URLSearchParams({ turn_id: targetTurnId, after_event_id: String(after) });
      return await call<{ turn: TurnRecord | null; events: WorkerEvent[] }>(
        "app_get_turn_events",
        { turn_id: targetTurnId, after_event_id: after },
        `/api/turn-events?${query}`,
      );
    },
  };
}

async function fetchInlineTurnEventsDelta(
  turnId: string,
  afterEventId: number,
  opts: {
    isCatchUp: boolean;
    targetEventId?: number | null;
    forceVerifyTail?: boolean;
    expectedBindEpoch: number;
    expectedPollEpoch: number;
    expectedSwarmId: string;
    expectedWorkerName: string;
    expectedWorkerState: WorkerState | null;
  },
): Promise<void> {
  const {
    expectedBindEpoch: expectedBind,
    expectedPollEpoch: expectedPoll,
    expectedSwarmId,
    expectedWorkerName,
  } = opts;
  if (
    !inlineDisposed &&
    !isInlineHidden() &&
    inlineTurnEventsInFlightTarget &&
    inlineTurnEventsInFlightTarget.swarmId === expectedSwarmId &&
    inlineTurnEventsInFlightTarget.name === expectedWorkerName &&
    inlineTurnEventsInFlightTarget.turnId === turnId &&
    inlineTurnEventsInFlightTarget.bindEpoch === expectedBind &&
    inlineTurnEventsInFlightTarget.pollEpoch === expectedPoll
  ) {
    const target = inlineTurnEventsInFlightTarget;
    const nextTarget = maxNullableEventId(target.targetEventId, opts.targetEventId ?? null);
    if (
      (opts.isCatchUp && !target.isCatchUp) ||
      nextTarget !== target.targetEventId ||
      Boolean(opts.forceVerifyTail)
    ) {
      target.demandVersion += 1;
    }
    if (opts.isCatchUp) target.isCatchUp = true;
    target.targetEventId = nextTarget;
    if (opts.expectedWorkerState) target.expectedWorkerState = opts.expectedWorkerState;
    if (opts.forceVerifyTail) target.forceVerifyTail = true;
    if (target.isCatchUp) {
      if (inlinePendingCatchUp?.turnId === turnId) {
        inlinePendingCatchUp = {
          ...inlinePendingCatchUp,
          targetEventId: maxNullableEventId(inlinePendingCatchUp.targetEventId, target.targetEventId),
        };
      } else {
        inlinePendingCatchUp = {
          turnId,
          afterEventId: Math.max(afterEventId, currentInlineTurnTailId(turnId)),
          targetEventId: target.targetEventId,
          retries: 0,
        };
      }
    }
    return target.promise;
  }

  const req = ++turnEventsRequest;
  const ctrl = makeInlineCatchUpController(
    turnId,
    req,
    expectedBind,
    expectedPoll,
    expectedSwarmId,
    expectedWorkerName,
  );
  const initialTarget = maxNullableEventId(
    opts.targetEventId ?? null,
    opts.isCatchUp && inlinePendingCatchUp?.turnId === turnId
      ? inlinePendingCatchUp.targetEventId
      : null,
  );
  const target: NonNullable<typeof inlineTurnEventsInFlightTarget> = {
    swarmId: expectedSwarmId,
    name: expectedWorkerName,
    turnId,
    bindEpoch: expectedBind,
    pollEpoch: expectedPoll,
    isCatchUp: opts.isCatchUp,
    targetEventId: initialTarget,
    expectedWorkerState: opts.expectedWorkerState,
    demandVersion: 0,
    forceVerifyTail: Boolean(opts.forceVerifyTail),
    promise: Promise.resolve(),
  };
  target.promise = (async () => {
    try {
      let startAfter = afterEventId;
      if (!target.isCatchUp) {
        if (!ctrl.isCurrent()) return;
        let batchReachedEnd = false;
        try {
          const query = new URLSearchParams({ turn_id: turnId, after_event_id: String(afterEventId) });
          const data = await call<{ turn: TurnRecord | null; events: WorkerEvent[] }>(
            "app_get_turn_events",
            { turn_id: turnId, after_event_id: afterEventId },
            `/api/turn-events?${query}`,
          );
          if (!ctrl.isCurrent()) return;
          const base = inlineTurnEventsTurnId === turnId ? inlineTurnEvents : [];
          const existingTail = base.at(-1)?.id ?? 0;
          const fresh = data.events.filter((ev) => ev.turn_id === turnId && ev.id > existingTail);
          if (fresh.length > 0) {
            ctrl.setTurnEvents([...base, ...fresh].slice(-MAX_INLINE_TURN_EVENTS));
            ctrl.setTurnEventsTurnId(turnId);
          }
          batchReachedEnd = data.events.length < DETAIL_EVENT_PAGE_SIZE;
        } catch (err) {
          console.error("[poly-swarm ui] turn events:", err);
          if (!ctrl.isCurrent()) return;
          if (target.isCatchUp) {
            const prevRetries =
              inlinePendingCatchUp?.turnId === turnId ? (inlinePendingCatchUp.retries ?? 0) : 0;
            if (prevRetries + 1 >= MAX_PENDING_CATCHUP_RETRIES) {
              inlinePendingCatchUp = null;
            } else {
              inlinePendingCatchUp = {
                turnId,
                afterEventId: Math.max(afterEventId, currentInlineTurnTailId(turnId)),
                targetEventId: maxNullableEventId(
                  target.targetEventId,
                  getSnapshotLiveEventId(expectedSwarmId, expectedWorkerName, turnId) || null,
                ),
                retries: prevRetries + 1,
              };
            }
            if (target.expectedWorkerState) lastInlineWorkerState = target.expectedWorkerState;
            render();
            ensureInlineCatchUpScheduled();
          }
          return;
        }
        if (!target.isCatchUp) {
          if (target.expectedWorkerState) lastInlineWorkerState = target.expectedWorkerState;
          render();
          return;
        }
        const postTail = currentInlineTurnTailId(turnId);
        const postTarget = maxNullableEventId(
          target.targetEventId,
          getSnapshotLiveEventId(expectedSwarmId, expectedWorkerName, turnId) || null,
        );
        if (
          batchReachedEnd &&
          ((postTarget !== null && postTail >= postTarget) ||
            (postTarget === null && !target.forceVerifyTail))
        ) {
          if (inlinePendingCatchUp?.turnId === turnId) inlinePendingCatchUp = null;
          if (target.expectedWorkerState) lastInlineWorkerState = target.expectedWorkerState;
          render();
          ensureInlineCatchUpScheduled();
          return;
        }
        if (collapsed) {
          inlinePendingCatchUp = {
            turnId,
            afterEventId: Math.max(afterEventId, postTail),
            targetEventId: postTarget,
            retries: inlinePendingCatchUp?.turnId === turnId ? (inlinePendingCatchUp.retries ?? 0) : 0,
          };
          render();
          return;
        }
        startAfter = Math.max(afterEventId, postTail);
      }

      const MAX_FOLLOWUP_CYCLES = 4;
      let nextAfter = startAfter;
      for (let cycle = 0; cycle < MAX_FOLLOWUP_CYCLES; cycle++) {
        const handledVersion = target.demandVersion;
        target.forceVerifyTail = false;
        const runTarget = maxNullableEventId(
          target.targetEventId,
          getSnapshotLiveEventId(expectedSwarmId, expectedWorkerName, turnId) || null,
        );
        const res = await executeBoundedTurnCatchUp(ctrl, {
          turnId,
          startAfterId: Math.max(nextAfter, currentInlineTurnTailId(turnId)),
          targetEventId: runTarget,
          maxBatches: MAX_INLINE_CATCHUP_BATCHES,
          maxEvents: MAX_INLINE_TURN_EVENTS,
        });
        if (res.stale || !ctrl.isCurrent()) return;

        const postTail = Math.max(nextAfter, currentInlineTurnTailId(turnId));
        const postTarget = maxNullableEventId(
          target.targetEventId,
          getSnapshotLiveEventId(expectedSwarmId, expectedWorkerName, turnId) || null,
        );
        if (!res.completed) {
          if (inlinePendingCatchUp?.turnId === turnId) {
            inlinePendingCatchUp = {
              ...inlinePendingCatchUp,
              targetEventId: maxNullableEventId(inlinePendingCatchUp.targetEventId, postTarget),
            };
          }
          break;
        }
        const lagBehindTarget = postTarget !== null && postTail < postTarget;
        const needFollowUp =
          lagBehindTarget ||
          (target.demandVersion > handledVersion && target.forceVerifyTail && postTarget === null);
        if (!needFollowUp) break;
        if (collapsed || cycle === MAX_FOLLOWUP_CYCLES - 1) {
          inlinePendingCatchUp = {
            turnId,
            afterEventId: postTail,
            targetEventId: postTarget,
            retries: 0,
          };
          break;
        }
        nextAfter = postTail;
      }

      if (target.expectedWorkerState) lastInlineWorkerState = target.expectedWorkerState;
      render();
      ensureInlineCatchUpScheduled();
    } finally {
      if (inlineTurnEventsInFlightTarget === target) {
        inlineTurnEventsInFlightTarget = null;
      }
    }
  })();

  inlineTurnEventsInFlightTarget = target;
  return target.promise;
}

async function loadDetail(
  id: string,
  name: string,
  opts: { detailKey?: string | null; expectedBindEpoch?: number; expectedPollEpoch?: number } = {},
): Promise<void> {
  const expectedBind = opts.expectedBindEpoch ?? bindEpoch;
  const expectedPoll = opts.expectedPollEpoch ?? inlineScheduler.currentEpoch;
  const preSummaryWorker = snapshot?.workers.find((w) => w.name === name) ?? null;
  const resolvedDetailKey =
    opts.detailKey !== undefined
      ? opts.detailKey
      : snapshot && preSummaryWorker
        ? computeWorkerDetailKey(snapshot, preSummaryWorker)
        : null;

  if (
    !inlineDisposed &&
    !isInlineHidden() &&
    inlineDetailInFlightTarget &&
    inlineDetailInFlightTarget.swarmId === id &&
    inlineDetailInFlightTarget.name === name &&
    inlineDetailInFlightTarget.detailKey === resolvedDetailKey &&
    inlineDetailInFlightTarget.bindEpoch === expectedBind &&
    inlineDetailInFlightTarget.pollEpoch === expectedPoll
  ) {
    return inlineDetailInFlightTarget.promise;
  }

  const request = ++detailRequest;
  const query = new URLSearchParams({ swarm_id: id, name });
  inlineDetailInFlight = true;
  const target: NonNullable<typeof inlineDetailInFlightTarget> = {
    swarmId: id,
    name,
    detailKey: resolvedDetailKey,
    bindEpoch: expectedBind,
    pollEpoch: expectedPoll,
    promise: Promise.resolve(),
  };
  target.promise = (async () => {
    try {
      const next = await call<WorkerDetailPayload>("app_get_worker_detail", { swarm_id: id, name }, `/api/worker?${query}`);
      if (
        inlineDisposed ||
        request !== detailRequest ||
        expectedBind !== bindEpoch ||
        expectedPoll !== inlineScheduler.currentEpoch ||
        id !== swarmId ||
        expanded !== name ||
        isInlineHidden()
      ) {
        if (
          !inlineDisposed &&
          request === detailRequest &&
          expectedBind === bindEpoch &&
          id === swarmId &&
          expanded === name &&
          !collapsed &&
          isInlineHidden()
        ) {
          inlineDetailInterruptedByHide = true;
        }
        return;
      }
      if (
        inlinePendingDetailRetry &&
        inlinePendingDetailRetry.swarmId === id &&
        inlinePendingDetailRetry.workerName === name
      ) {
        inlinePendingDetailRetry = null;
      }
      inlineDetailInterruptedByHide = false;
      error = "";
      const prevDetail = detail;
      const prevState = lastInlineWorkerState;
      const summaryWorker = snapshot?.workers.find((w) => w.name === name) ?? next.worker;
      lastInlineDetailKey = resolvedDetailKey;
      lastInlineWorkerState = summaryWorker.state;

      const nextTurnId = next.turns[0]?.id ?? null;
      const sameTurn = Boolean(
        nextTurnId &&
          inlineTurnEventsTurnId === nextTurnId &&
          prevDetail?.worker.name === name,
      );
      if (!sameTurn && inlinePendingCatchUp && inlinePendingCatchUp.turnId !== nextTurnId) {
        inlinePendingCatchUp = null;
      }
      detail = {
        ...next,
        latest_turn_events: sameTurn ? inlineTurnEvents : next.latest_turn_events.slice(-MAX_INLINE_TURN_EVENTS),
      };
      if (nextTurnId) {
        const matchingInFlight =
          inlineTurnEventsInFlightTarget &&
          inlineTurnEventsInFlightTarget.swarmId === id &&
          inlineTurnEventsInFlightTarget.name === name &&
          inlineTurnEventsInFlightTarget.turnId === nextTurnId &&
          inlineTurnEventsInFlightTarget.bindEpoch === expectedBind &&
          inlineTurnEventsInFlightTarget.pollEpoch === expectedPoll
            ? inlineTurnEventsInFlightTarget
            : null;
        if (!sameTurn && !matchingInFlight) {
          ++turnEventsRequest;
          inlineTurnEventsInFlightTarget = null;
        }
        const catchUpPlan = planDetailPostSyncCatchUp({
          worker: summaryWorker,
          detail: next,
          selectedTurnId: nextTurnId,
          previousTailId: sameTurn ? (inlineTurnEvents.at(-1)?.id ?? 0) : 0,
          forceResetTurn: !sameTurn,
          previousWorkerState: prevState,
        });
        if (catchUpPlan.useDetailEvents) {
          if (!sameTurn) {
            inlineTurnEvents = next.latest_turn_events.slice(-MAX_INLINE_TURN_EVENTS);
          } else {
            const existingTail = inlineTurnEvents.at(-1)?.id ?? 0;
            const freshFromDetail = next.latest_turn_events.filter(
              (ev) => ev.turn_id === nextTurnId && ev.id > existingTail,
            );
            if (freshFromDetail.length > 0) {
              inlineTurnEvents = [...inlineTurnEvents, ...freshFromDetail].slice(-MAX_INLINE_TURN_EVENTS);
            }
          }
          inlineTurnEventsTurnId = nextTurnId;
        }
        detail = { ...next, latest_turn_events: inlineTurnEvents };
        if (request === detailRequest) {
          inlineDetailInFlight = false;
        }
        if (inlineDetailInFlightTarget === target) {
          inlineDetailInFlightTarget = null;
        }
        render();
        if (catchUpPlan.catchUpAfterId !== null) {
          const startAfter = Math.max(catchUpPlan.catchUpAfterId, currentInlineTurnTailId(nextTurnId));
          const postTargetId = maxNullableEventId(
            catchUpPlan.targetEventId,
            inlineLiveEventId(summaryWorker, nextTurnId) || null,
          );
          await fetchInlineTurnEventsDelta(nextTurnId, startAfter, {
            isCatchUp: true,
            targetEventId: postTargetId,
            forceVerifyTail: postTargetId === null,
            expectedBindEpoch: expectedBind,
            expectedPollEpoch: expectedPoll,
            expectedSwarmId: id,
            expectedWorkerName: name,
            expectedWorkerState: summaryWorker.state,
          });
        } else if (!matchingInFlight && inlinePendingCatchUp?.turnId === nextTurnId) {
          inlinePendingCatchUp = null;
        }
      } else {
        inlineTurnEvents = [];
        inlineTurnEventsTurnId = null;
        inlinePendingCatchUp = null;
        inlineTurnEventsInFlightTarget = null;
        ++turnEventsRequest;
        detail = { ...next, latest_turn_events: inlineTurnEvents };
        if (request === detailRequest) {
          inlineDetailInFlight = false;
        }
        if (inlineDetailInFlightTarget === target) {
          inlineDetailInFlightTarget = null;
        }
      }
      render();
      ensureInlineCatchUpScheduled();
      return;
    } catch (err) {
      if (
        inlineDisposed ||
        request !== detailRequest ||
        expectedBind !== bindEpoch ||
        expectedPoll !== inlineScheduler.currentEpoch ||
        id !== swarmId ||
        expanded !== name ||
        isInlineHidden()
      ) {
        if (
          !inlineDisposed &&
          request === detailRequest &&
          expectedBind === bindEpoch &&
          id === swarmId &&
          expanded === name &&
          !collapsed &&
          isInlineHidden()
        ) {
          inlineDetailInterruptedByHide = true;
        }
        return;
      }
      inlinePendingDetailRetry = recordPendingDetailRetry(inlinePendingDetailRetry, {
        swarmId: id,
        workerName: name,
        detailKey: resolvedDetailKey,
      });
      error = err instanceof Error ? err.message : String(err);
      render();
      ensureInlineCatchUpScheduled();
      return;
    } finally {
      if (request === detailRequest) {
        inlineDetailInFlight = false;
      }
      if (inlineDetailInFlightTarget === target) {
        inlineDetailInFlightTarget = null;
      }
    }
  })();

  inlineDetailInFlightTarget = target;
  return target.promise;
}

function toggleWorker(name: string): void {
  if (!swarmId) return;
  selected = name;
  expanded = expanded === name ? null : name;
  resetInlineDetailState();
  error = "";
  render();
  if (expanded) void loadDetail(swarmId, expanded);
}

async function openSidebar(): Promise<void> {
  const id = swarmId;
  if (!id || showGuide && !snapshot?.ui_focus?.workbench_alive) {
    showGuide = !showGuide;
    render();
    return;
  }
  if (sidebarBusy) return;
  sidebarBusy = true;
  error = "";
  try {
    const focus = await call<UiFocusState>("app_focus_worker", {
      swarm_id: id, ...(selected ? { worker_name: selected } : {}), tab: "detail",
    }, "/api/focus", "POST");
    if (id !== swarmId) return;
    lastFocusSeq = Math.max(lastFocusSeq, focus.seq);
    showGuide = !focus.workbench_alive;
    if (snapshot) snapshot = { ...snapshot, ui_focus: focus };
  } catch (err) {
    if (id === swarmId) error = err instanceof Error ? err.message : String(err);
  } finally {
    sidebarBusy = false;
    drainPendingFocus();
    render();
  }
}

function legacyWorkBuddyConnectionMessage(): string {
  return getLanguage() === "en"
    ? "This card uses an older WorkBuddy connection. Refresh the plugin connection, then open the task from a new card."
    : "这张卡片使用旧的 WorkBuddy 连接。请刷新插件连接，再从新卡片打开此任务。";
}

function openWorkBuddySidebar(workerName?: string): void {
  if (!app) return;
  const state: WorkBuddyPanelState = {
    get swarmId() { return swarmId; },
    get bindEpoch() { return bindEpoch; },
    get selected() { return selected; },
    set selected(value) { selected = value; },
    get sidebarBusy() { return sidebarBusy; },
    set sidebarBusy(value) { sidebarBusy = value; },
    get readBlocked() { return workBuddyReadBlocked; },
    set readBlocked(value) { workBuddyReadBlocked = value; },
    get showGuide() { return showGuide; },
    set showGuide(value) { showGuide = value; },
    get error() { return error; },
    set error(value) { error = value; },
    get lastFocusSeq() { return lastFocusSeq; },
    set lastFocusSeq(value) { lastFocusSeq = value; },
  };
  void openWorkBuddyPanelViaTool(state, {
    openPanelTool: async (args) => {
      const result = await app!.callServerTool({ name: "poly_swarm_open", arguments: { ...args } });
      if (result.isError) {
        throw new Error(result.content.find((item) => item.type === "text")?.text ?? "Unable to open the WorkBuddy panel.");
      }
      return (result.structuredContent ?? {}) as { ui_focus?: UiFocusState };
    },
    applyFocus: (focus) => {
      if (snapshot) snapshot = { ...snapshot, ui_focus: focus };
    },
    drainPendingFocus,
    render,
    legacyBlockedMessage: legacyWorkBuddyConnectionMessage,
  }, { workerName, tab: "detail" });
}

function applyWorkBuddyHostContext(context: {
  workbuddy?: unknown;
  containerDimensions?: { height?: number; maxHeight?: number; width?: number; maxWidth?: number };
} | undefined): void {
  const hostName = app?.getHostVersion?.()?.name ?? "";
  workBuddyHost ||= Boolean(context?.workbuddy) || /^WorkBuddy\b/i.test(hostName);
  if (!workBuddyHost) return;
  const root = document.documentElement;
  root.dataset.host = "workbuddy";
  const maxHeight = context?.containerDimensions?.maxHeight;
  if (typeof maxHeight === "number" && Number.isFinite(maxHeight) && maxHeight > 0) {
    root.style?.setProperty("--workbuddy-inline-max-height", `${maxHeight}px`);
  } else {
    root.style?.removeProperty("--workbuddy-inline-max-height");
  }
}

/** Dedicated path for approval badges: always focus the clicked member, even if a focus call is in flight. */
function focusApprovalWorker(name: string): void {
  if (workBuddyHost) {
    selected = name;
    if (sidebarBusy) {
      if (swarmId) pendingFocusWorker = { swarmId, bindEpoch, worker: name };
      return;
    }
    openWorkBuddySidebar(name);
    return;
  }
  const state: InlineFocusState = {
    get swarmId() { return swarmId; },
    set swarmId(value) { swarmId = value; },
    get bindEpoch() { return bindEpoch; },
    set bindEpoch(value) { bindEpoch = value; },
    get selected() { return selected; },
    set selected(value) { selected = value; },
    get sidebarBusy() { return sidebarBusy; },
    set sidebarBusy(value) { sidebarBusy = value; },
    get pendingFocusWorker() { return pendingFocusWorker; },
    set pendingFocusWorker(value) { pendingFocusWorker = value; },
    get showGuide() { return showGuide; },
    set showGuide(value) { showGuide = value; },
    get workbenchAlive() { return Boolean(snapshot?.ui_focus?.workbench_alive); },
    get hasWorkbenchUrl() { return Boolean(workbenchUrl); },
  };
  const io: InlineFocusIO = {
    focus: async (worker) => {
      const id = swarmId;
      const reqEpoch = bindEpoch;
      if (!id) throw new Error("no swarm");
      const focus = await call<UiFocusState>("app_focus_worker", {
        swarm_id: id, worker_name: worker, tab: "detail",
      }, "/api/focus", "POST");
      // A stale response from a previous binding must not pollute focus state.
      if (bindEpoch !== reqEpoch || id !== swarmId) throw new Error("swarm changed");
      lastFocusSeq = Math.max(lastFocusSeq, focus.seq);
      if (snapshot) snapshot = { ...snapshot, ui_focus: focus };
      return focus;
    },
    openWorkbench: () => { void openWorkbench(); },
    render: () => render(),
  };
  void runApprovalFocus(name, state, io);
}

function hostDisplayState(): HostFullscreenState {
  return {
    get hostFullscreen() { return hostFullscreen; },
    set hostFullscreen(value) { hostFullscreen = value; },
    get fullscreenAllowedEpoch() { return fullscreenAllowedEpoch; },
    set fullscreenAllowedEpoch(value) { fullscreenAllowedEpoch = value; },
    get bindEpoch() { return bindEpoch; },
  };
}

/** Replay a queued badge click after a focus/open request settles, if it still belongs here. */
function drainPendingFocus(): void {
  drainQueuedFocus({
    get swarmId() { return swarmId; },
    get bindEpoch() { return bindEpoch; },
    get pendingFocusWorker() { return pendingFocusWorker; },
    set pendingFocusWorker(value) { pendingFocusWorker = value; },
  }, (worker) => focusApprovalWorker(worker));
}

function canOpenWorkbench(): boolean {
  return __POLY_SWARM_EMBED_WORKBENCH__
    ? app?.getHostContext()?.availableDisplayModes?.includes("fullscreen") === true
    : Boolean(app?.getHostCapabilities()?.openLinks);
}

function syncWorkbenchDisplay(): void {
  // Single choke point: an unowned or stale fullscreen state can never expand the workbench.
  const id = app && workbenchUrl && isWorkbenchExpansionAuthorized(hostDisplayState()) ? swarmId : null;
  if (id === displayedSwarm) return;
  const inline = document.getElementById("root");
  const workbench = document.getElementById("inline-workbench");
  const inlineStyle = document.querySelector<HTMLStyleElement>("#inline-style");
  const workbenchStyle = document.querySelector<HTMLStyleElement>("#workbench-style");
  if (!inline || !workbench || !inlineStyle || !workbenchStyle) return;
  const prevDisplayed = displayedSwarm;
  if (id && !prevDisplayed) {
    markHiddenDetailIfInterrupted();
  }
  displayedSwarm = id;
  inline.hidden = Boolean(id);
  workbench.hidden = !id;
  inlineStyle.media = id ? "not all" : "all";
  workbenchStyle.media = id ? "all" : "not all";
  syncElapsedTimer();
  const client = app;
  if (id) {
    inlineScheduler.setHidden(true);
    if (client) {
      void import("./app.js").then((mod) => {
        workbenchBridge = mod;
        if (!inlineDisposed && displayedSwarm === id) {
          void mod.openEmbeddedWorkbench({ app: client, rootId: workbench.id, swarmId: id }).catch(mod.reportDashboardError);
        }
      }).catch((err: unknown) => {
        workbench.textContent = String(err);
      });
    }
  } else if (prevDisplayed !== null) {
    workbenchBridge?.setEmbeddedWorkbenchHidden(true);
    if (!inlineDisposed && !(typeof document !== "undefined" && document.visibilityState === "hidden")) {
      resumeInlineFromHidden();
    }
  }
}

async function openWorkbench(): Promise<void> {
  if (!app || !workbenchUrl || sidebarBusy) return;
  if (!canOpenWorkbench()) {
    showWorkbenchLink = true;
    render();
    document.getElementById("inline-workbench-url")?.focus();
    return;
  }
  const id = swarmId;
  let requestEpoch: number | null = null;
  sidebarBusy = true;
  render();
  try {
    if (__POLY_SWARM_EMBED_WORKBENCH__) {
      requestEpoch = bindEpoch;
      fullscreenInFlight = true;
      const result = await app.requestDisplayMode({ mode: "fullscreen" }, { timeout: 5000 });
      expandFailed = !confirmFullscreenRequest(hostDisplayState(), requestEpoch, result.mode);
    } else {
      const result = await app.openLink({ url: workbenchUrl }, { timeout: 5000 });
      if (id === swarmId) expandFailed = result.isError === true;
    }
  } catch {
    if (requestEpoch === null ? id === swarmId : bindEpoch === requestEpoch) expandFailed = true;
  } finally {
    if (requestEpoch !== null && bindEpoch === requestEpoch) fullscreenInFlight = false;
    if ((requestEpoch === null || bindEpoch === requestEpoch) && id === swarmId && expandFailed) {
      showWorkbenchLink = true;
    }
    sidebarBusy = false;
    drainPendingFocus();
    render();
  }
}

function renderBack(w: WorkerSummary, snap: DashboardSnapshot): string {
  const turn = detail?.turns[0] ?? w.latest_turn;
  const output = turn?.output_text?.trim();
  const err = w.last_error || turn?.error_message;
  const mentionLabels = buildMentionLabelMap(snap.workers, snap.staff_roster);
  const events = coalesceEvents(detail?.latest_turn_events ?? [])
    .filter((ev) => ["thought", "tool_call", "tool_result", "error"].includes(ev.kind)).slice(-4);
  return `<div class="badge-back">
    <div class="badge-meta"><span>${esc(w.workspace_mode)}${w.worktree_branch ? ` · ${esc(w.worktree_branch)}` : ""}</span>
      <span>${esc(compact(w.usage.total_tokens))} tokens · ${cost(w.usage)}</span></div>
    ${err ? `<div class="inline-error">${esc(err.slice(0, 480))}</div>` : ""}
    ${output ? `<div class="drawer-output md-body">${renderMarkdown(output.length > 520 ? `${output.slice(0, 520)}…` : output, { mentionLabels })}</div>` : ""}
    ${events.map((ev) => `<div class="drawer-event">${esc(ev.title ?? ev.kind)} · ${esc(ev.content.replace(/\s+/g, " ").slice(0, 140))}</div>`).join("")}
    ${!detail && !error ? `<div class="badge-meta">${words("正在加载工牌详情…", "Loading badge details…")}</div>` : ""}
    ${detail && !err && !output && !events.length ? `<div class="badge-meta">${label("noRecords")}</div>` : ""}
  </div>`;
}

function renderWorker(w: WorkerSummary, snap: DashboardSnapshot, dups: ReadonlySet<string>): string {
  const defaults = snap.effective_defaults?.[w.backend];
  const model = w.model || defaults?.model || "CLI";
  const effort = w.effort || defaults?.effort;
  const isOpen = expanded === w.name;
  const isActive = selected === w.name;
  const cooling = (snap.backends.find((b) => b.backend === w.backend)?.cooldown_until ?? 0) > Date.now();
  const displayName = workerHeadingLabel(w, snap.staff_roster, dups);
  const seatTitle = workerTitleWithSeat(w, snap.staff_roster);
  const staffAvatar = workerAvatarId(w, snap.staff_roster);
  return `<div class="node-group ${isOpen ? "is-open" : ""}">
    <button type="button" class="node-row${isActive ? " active" : ""}" data-action="worker" data-worker="${esc(w.name)}" title="${esc(seatTitle)}" aria-expanded="${isOpen}">
      ${renderEmployeeAvatarSvg({ backend: w.backend, avatar: staffAvatar, model, name: workerDisplayName(w, snap.staff_roster), role: w.role, size: 36, animated: getPreferences().animatedAvatars })}
      <span class="node-copy"><span class="node-title"><strong>${esc(displayName)}</strong>${w.needs_handoff ? `<span class="node-state st-warn">${label("reassigning")}</span>` : ""}</span>
        <span class="node-model" title="${esc(model)}">${esc(w.identity_id ?? w.role)} · ${esc(w.backend)} · ${esc(model)}${effort ? ` / ${esc(effort)}` : ""}</span></span>
      <span class="node-state st-${cooling ? "warn" : esc(w.state)}">${label(cooling ? "cooling" : statusKeys[w.state])}${w.state === "working" ? ` <span data-elapsed="${esc(w.name)}"></span>` : ""}</span>
      <span aria-hidden="true">${isOpen ? "⌃" : "›"}</span>
    </button>
    ${renderInlineApprovalBadge(w, snap.staff_roster)}
    ${isOpen ? renderBack(w, snap) : ""}
  </div>`;
}

function tickElapsed(): void {
  const workers = new Map(snapshot?.workers.map((w) => [w.name, w]));
  document.querySelectorAll<HTMLElement>("[data-elapsed]").forEach((el) => {
    const worker = workers.get(el.dataset.elapsed ?? "");
    if (worker) el.textContent = elapsed(worker);
  });
}

function pillMetaText(workers: WorkerSummary[], snap: DashboardSnapshot | null): string {
  const workingCount = workers.filter((w) => w.state === "working").length + (snap ? runningNativeMembers(snap).length : 0);
  if (workingCount > 0) return `${esc(workingCount)} ${words("运行中", "running")}`;
  if (snap?.swarm?.status === "done") return words("已完成", "completed");
  if (snap && nativeMembers(snap).length) return words("待命中", "Idle");
  return `${esc(compact(snap?.usage_totals.total_tokens ?? 0))} tokens`;
}

function renderCollapsedPill(
  workers: WorkerSummary[],
  snap: DashboardSnapshot | null,
  sidebarHtml: string,
): string {
  const children = snap ? nativeMembers(snap) : [];
  const count = workers.length + children.length;
  const extraCount = Math.max(0, count - 4);
  const stack = workers
    .slice(0, 4)
    .map((w) =>
      renderEmployeeAvatarSvg({
        backend: w.backend,
        avatar: workerAvatarId(w, snap?.staff_roster),
        model: w.model,
        name: workerDisplayName(w, snap?.staff_roster),
        role: w.role,
        size: 24,
        animated: false,
      }),
    )
    .join("") + children.slice(0, Math.max(0, 4 - workers.length)).map((x) => renderEmployeeAvatarSvg({
      backend: x.host === "antigravity" || x.host === "gemini-app" ? "agy" : x.host, model: x.actual_model, name: x.name, size: 24, animated: false,
    })).join("");
  return `<div class="team-pill-bar${inlineMode === "recap" ? " is-recap" : ""}">
    <button type="button" class="team-pill-toggle" data-action="collapse" aria-expanded="false">
      <span class="pill-avatar-stack" aria-hidden="true">${stack}${extraCount > 0 ? `<span class="pill-avatar-more">+${esc(extraCount)}</span>` : ""}</span>
      <span class="pill-count">${esc(count)} ${words("位团队成员", "team members")}</span>
      <span class="pill-meta">${pillMetaText(workers, snap)}</span>
      <span class="pill-chevron" aria-hidden="true">⌄</span>
    </button>
    ${sidebarHtml ? `<div class="pill-actions">${sidebarHtml}</div>` : ""}
  </div>`;
}

function render(): void {
  if (__POLY_SWARM_EMBED_WORKBENCH__) syncWorkbenchDisplay();
  const root = document.getElementById("root");
  if (!root) return;
  const snap = snapshot;
  const workers = snap?.workers ?? [];
  const memberCount = workers.length + (snap ? nativeMembers(snap).length : 0);
  const task = snap && projectTeamTaskCard(snap);
  const groupMembers = task?.template === "reviewed_change" && inlineMode !== "recap";
  const previousMembers = groupMembers ? root.querySelectorAll<HTMLDetailsElement>(".task-members")[0] : undefined;
  const previousSummary = previousMembers?.firstElementChild;
  const languageButton = `<button type="button" class="inline-btn" data-action="language" ${preferenceBusy ? "disabled" : ""} aria-label="${label("language")}">${getLanguage() === "en" ? "EN / 中" : "中 / EN"}</button>`;
  const alive = snap?.ui_focus?.workbench_alive === true;
  const link = workbenchUrl ?? (!app && swarmId ? `/codex?swarm_id=${encodeURIComponent(swarmId)}` : null);
  const openLabel = words("打开工作台", "Open workbench");
  const canOpenWorkBuddyPanel = workBuddyHost && isValidWorkBuddySwarmId(swarmId) && Boolean(app);
  const linkHtml = link ? `<a class="inline-btn" href="${esc(link)}" target="_blank" rel="noopener">${openLabel} ↗</a>` : "";
  const sidebar = canOpenWorkBuddyPanel
    ? `<button type="button" data-action="open-workbuddy-sidebar" class="inline-btn" ${sidebarBusy ? "disabled" : ""}>${words(alive ? "定位侧栏" : "打开侧栏", alive ? "Focus sidebar" : "Open sidebar")}</button>`
    : link
    ? app
      ? `<button type="button" data-action="open-workbench" class="inline-btn" aria-expanded="${showWorkbenchLink}" ${sidebarBusy ? "disabled" : ""}>${canOpenWorkbench() ? `${openLabel} ↗` : words("查看工作台链接", "Show workbench link")}</button>`
      : linkHtml
    : app ? `<button type="button" data-action="sidebar" class="inline-btn" ${alive ? "" : `aria-expanded="${showGuide}"`}>${alive ? words("定位已打开的侧栏", "Focus open sidebar") : words("侧栏打开指引", "Sidebar help")}</button>` : "";
  const guide = app && link && showWorkbenchLink
    ? `<div class="inline-notice">
      ${expandFailed ? words("宿主未能展开工作台。", "The host could not expand the workbench.") : ""}
      <label for="inline-workbench-url">${words("可复制此工作组链接；如需在 Codex 右侧查看，请在聊天中发送「在右侧打开这个工作台」并附上链接。", "Copy this team's link. To view it on the right in Codex, ask the chat to open the workbench on the right and include the link.")}</label>
      <input id="inline-workbench-url" class="inline-workbench-url" type="url" value="${esc(link)}" readonly>
    </div>`
    : !workBuddyHost && !link && app && showGuide && !alive
      ? `<p class="inline-notice">${words("请使用宿主卡片的 Open in side pane，或从侧栏 + → Poly Swarm 打开。", "Choose Open in side pane on the host card, or use + → Poly Swarm in the sidebar.")}</p>` : "";
  const markup = staticReceipt?.schedule && (staticReceipt.isError || ["preview", "preparing"].includes(staticReceipt.status))
    ? `<header class="inline-header"><div class="badge-brand">${renderBrandLogoSvg(26)}<strong>${label("task.title")}</strong></div>${languageButton}</header>${renderScheduleReceipt(staticReceipt)}`
    : staticReceipt
    ? `<header class="inline-header">
    <div class="badge-brand">${renderBrandLogoSvg(26)}<div><strong>Poly Swarm</strong>
      <div class="badge-meta">${esc(staticReceipt.status)}</div></div></div>
    <div class="inline-tools">${languageButton}</div></header>
    ${staticReceipt.isError ? `<p class="inline-error" role="alert">${esc(staticReceipt.message)}</p>` : `<div class="inline-notice">${esc(staticReceipt.message)}</div>`}`
    : collapsed && memberCount && !groupMembers
    ? `${renderCollapsedPill(workers, snap, sidebar)}
      ${snap ? renderNativeExecutions(snap, { compact: true }) : ""}
      ${task ? renderTeamTask(task) : ""}
      ${guide}
      ${error ? `<p class="inline-error" role="alert">${esc(error)}</p>` : ""}`
    : `<header class="inline-header">
    <div class="badge-brand">${renderBrandLogoSvg(26)}<div><strong>${task ? label("task.title") : esc(snap?.swarm?.title ?? "Poly Swarm")}</strong>
      <div class="badge-meta">${snap?.swarm ? !workers.length && memberCount ? `${memberCount} ${words("位团队成员", "team members")}` : `${esc(workers.length)} ${words("外部 CLI 席位", "external CLI seats")} · ${esc(compact(snap.usage_totals.total_tokens))} CLI tokens · ${cost(snap.usage_totals)}` : label(snap ? "noProject" : "inlineLoading")}</div></div></div>
    <div class="inline-tools">${sidebar}${languageButton}
      ${memberCount && !groupMembers ? `<button type="button" class="inline-btn" data-action="collapse" aria-expanded="true">${words("收起成员 ⌃", "Hide team ⌃")}</button>` : ""}</div></header>
    ${task ? renderTeamTask(task) : ""}
    ${guide}
    ${workers.length && snap ? (() => {
      const dups = duplicateWorkerDisplayNames(workers, snap.staff_roster);
      const nodes = `<div class="nodes-card">${workers.map((w) => renderWorker(w, snap, dups)).join("")}</div>`;
      return groupMembers ? `<details class="task-members" data-wave="${esc(snap.swarm?.id)}"${previousMembers?.dataset.wave === snap.swarm?.id && previousMembers?.open ? " open" : ""}><summary>${label("employees")} · ${esc(workers.length)}</summary>${nodes}</details>` : nodes;
    })() : ""}
    ${snap ? renderNativeExecutions(snap, { compact: true }) : ""}
    ${error ? `<p class="inline-error" role="alert">${esc(error)}</p>` : ""}`;
  if (markup === previousMarkup) {
    syncElapsedTimer();
    return;
  }
  const active = document.activeElement instanceof HTMLButtonElement && root.contains(document.activeElement) ? document.activeElement.dataset : null;
  const restoreAction = active?.action;
  const restoreWorker = active?.worker;
  const restoreMembers = previousSummary && document.activeElement === previousSummary;
  previousMarkup = markup;
  root.innerHTML = markup;
  if (restoreAction) [...root.querySelectorAll<HTMLButtonElement>("button[data-action]")]
    .find((btn) => btn.dataset.action === restoreAction && btn.dataset.worker === restoreWorker)?.focus({ preventScroll: true });
  if (restoreMembers) root.querySelectorAll<HTMLElement>(".task-members > summary")[0]?.focus({ preventScroll: true });
  tickElapsed();
  syncElapsedTimer();
}

function renderAcceptance(items?: readonly string[]): string {
  return items?.length ? `<div><strong>${label("task.acceptance")}</strong><ul>${items.map((item) => `<li>${esc(item)}</li>`).join("")}</ul></div>` : "";
}

function renderScheduleReceipt(receipt: InlineStaticReceipt): string {
  const status = receipt.isError ? "failed" : receipt.status === "preparing" ? "preparing" : "preview";
  const description = status === "failed" ? "task.preparation_failed" : status === "preparing" ? "task.preparing" : "task.previewHint";
  const title = status === "preview" ? label("task.preview") : label(status === "failed" ? "error" : "task.title");
  return `<section class="task-card" data-status="${status}" aria-label="${title}">
    <h2>${receipt.goal ? esc(receipt.goal) : title}</h2>
    <div ${receipt.isError ? 'role="alert"' : 'role="status"'}><strong>${label(description)}</strong>
    ${receipt.message ? `<p class="task-note">${esc(receipt.message)}</p>` : ""}</div>
    ${renderAcceptance(receipt.acceptance)}
  </section>`;
}

function renderTeamTask(task: NonNullable<ReturnType<typeof projectTeamTaskCard>>): string {
  const { evidence } = task;
  return `<section class="task-card${task.needsAttention ? " task-attention" : ""}" aria-label="${label("task.title")}">
    <h2>${esc(task.goal || t("task.title"))}</h2>
    <div><strong class="node-state${task.needsAttention ? " st-warn" : ""}">${label("task." + task.stage)}</strong> · ${label("task.next")}: ${esc(task.nextText)}
    ${task.reasonKey ? `<p class="task-note">${label(task.reasonKey)}</p>` : ""}</div>
    ${renderAcceptance(task.acceptance)}
    ${evidence ? `<div><strong>${label("task.evidence")}</strong> · ${esc(evidence.worker_name ?? "")} ${esc(evidence.seqLabel ?? "")} ${evidence.sha ? `<code title="${esc(evidence.sha)}">${esc(evidence.shortSha)}</code>` : ""}</div>` : ""}
  </section>`;
}

function disposeInline(): void {
  inlineDisposed = true;
  cachedInlineActionToken = null;
  workBuddyHost = false;
  workBuddyReadBlocked = false;
  inlineScheduler.dispose();
  if (elapsedTimer !== null) {
    window.clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
  if (inlineResizeObserver) {
    inlineResizeObserver.disconnect();
    inlineResizeObserver = null;
  }
  if (visibilityListener) {
    document.removeEventListener("visibilitychange", visibilityListener);
    visibilityListener = null;
  }
  if (mediaQueryList && mediaListener) {
    mediaQueryList.removeEventListener("change", mediaListener);
  }
  mediaQueryList = null;
  mediaListener = null;
  inlineDetailInFlight = false;
  inlineDetailInFlightTarget = null;
  inlineTurnEventsInFlightTarget = null;
  inlineDetailInterruptedByHide = false;
  bindEpoch += 1;
  detailRequest += 1;
  turnEventsRequest += 1;
  workbenchBridge?.disposeEmbeddedWorkbench();
}

async function loadSnapshot(): Promise<void> {
  if (isInlinePollingSuppressed()) return;
  await inlineScheduler.trigger({ fromPoll: false, skipNoopRender: true });
}

async function main(injectedMcpApp?: App | null): Promise<void> {
  inlineDisposed = false;
  consumeInlineActionTokenFromHash();
  const browser = readBrowserWorkbench();
  const query = new URLSearchParams(window.location.search);
  if (query.get("collapsed") === "1" || query.get("mode") === "recap") {
    collapsed = true;
    inlineMode = "recap";
  }
  bindSwarm(browser.swarmId);
  if (!visibilityListener) {
    visibilityListener = () => {
      if (inlineDisposed) return;
      const hidden = isInlineHidden();
      syncElapsedTimer();
      if (hidden) {
        markHiddenDetailIfInterrupted();
        inlineScheduler.setHidden(true);
      } else {
        resumeInlineFromHidden();
      }
    };
    document.addEventListener("visibilitychange", visibilityListener);
  }
  const root = document.getElementById("root");
  root?.addEventListener("focusin", (event) => {
    if (event.target instanceof HTMLInputElement && event.target.id === "inline-workbench-url") event.target.select();
  });
  root?.addEventListener("click", (event) => {
    const target = (event.target as Element | null)?.closest<HTMLElement>("[data-action]");
    if (!target) return;
    const focusWorker = inlineApprovalFocusWorker(target.dataset.action, target.dataset.worker);
    if (focusWorker) {
      focusApprovalWorker(focusWorker);
      return;
    }
    const btn = target as HTMLButtonElement;
    if (btn.dataset.action === "worker" && btn.dataset.worker) toggleWorker(btn.dataset.worker);
    if (btn.dataset.action === "sidebar") void openSidebar();
    if (btn.dataset.action === "open-workbuddy-sidebar") openWorkBuddySidebar();
    if (btn.dataset.action === "open-workbench") void openWorkbench();
    if (btn.dataset.action === "collapse") {
      userToggledCollapse = true;
      collapsed = !collapsed;
      if (collapsed) {
        inlineDetailInterruptedByHide = false;
      }
      render();
      syncElapsedTimer();
      if (collapsed) {
        if (!inlineScheduler.isInFlight && inlineScheduler.hasTimer) {
          inlineScheduler.scheduleNext();
        }
      } else if (expanded && swarmId) {
        if (snapshot) {
          void syncExpandedInlineWorker(snapshot, hasInlinePendingDetailRetry(swarmId, expanded))
            .finally(() => ensureInlineCatchUpScheduled());
        } else if (!detail) {
          void loadDetail(swarmId, expanded);
        } else {
          ensureInlineCatchUpScheduled();
        }
      } else {
        ensureInlineCatchUpScheduled();
      }
    }
    if (btn.dataset.action === "language") void toggleLanguage();
  });
  const frame = browser.isMcp ? null : window.frameElement as HTMLElement | null;
  if (frame && root) {
    inlineResizeObserver = new ResizeObserver(() => {
      frame.style.height = `min(230px, 36dvh, ${Math.ceil(root.getBoundingClientRect().height)}px)`;
    });
    inlineResizeObserver.observe(root);
  }
  applyPreferences();
  if (!mediaListener) {
    mediaQueryList = window.matchMedia("(prefers-color-scheme: light)") ?? null;
    mediaListener = () => applyPreferences(hostTheme);
    mediaQueryList?.addEventListener("change", mediaListener);
  }

  if (browser.isMcp) {
    const client = injectedMcpApp ?? new App({ name: "Poly Swarm Nodes", version: "0.6.0" }, __POLY_SWARM_EMBED_WORKBENCH__ ? {
      availableDisplayModes: ["inline", "fullscreen"],
    } : {});
    app = client;
    let scheduleInput: Pick<InlineStaticReceipt, "goal" | "acceptance"> | null = null;
    client.ontoolinput = ({ arguments: args }) => {
      const classified = classifyInlineToolInput(args);
      if (classified.isScheduleInput) {
        const schedule = args?.schedule as { brief?: unknown; acceptance?: unknown } | null;
        scheduleInput = {
          goal: typeof args?.title === "string" && args.title.trim() ? args.title.trim()
            : typeof schedule?.brief === "string" ? schedule.brief : undefined,
          acceptance: scheduleAcceptance(schedule?.acceptance),
        };
        hydrationBlocked = true;
        staticReceipt = null;
        inlineScheduler.bumpEpoch();
        return;
      }
      scheduleInput = null;
      hydrationBlocked = false;
      staticReceipt = null;
      const prevSwarmId = swarmId;
      if (classified.bindSwarmId) bindSwarm(classified.bindSwarmId);
      if (classified.focusWorker) selected = classified.focusWorker;
      if (classified.collapsed !== null && !userToggledCollapse) {
        collapsed = classified.collapsed;
        render();
      }
      if (classified.allowSchedulePoll && swarmId !== prevSwarmId && inlineConnected && !isInlineHidden() && !isInlinePollingSuppressed()) {
        inlineScheduler.scheduleNext();
      }
    };
    client.ontoolresult = (result) => {
      const decision = classifyInlineToolResult(result as {
        isError?: boolean;
        content?: Array<{ type?: string; text?: string }>;
        structuredContent?: Record<string, unknown>;
      });
      if (decision.kind === "static_receipt") {
        hydrationBlocked = true;
        staticReceipt = decision.receipt.schedule || scheduleInput ? {
          ...decision.receipt, ...scheduleInput, schedule: true,
          acceptance: decision.receipt.acceptance ?? scheduleInput?.acceptance,
        } : decision.receipt;
        scheduleInput = null;
        bindEpoch += 1;
        inlineScheduler.bumpEpoch();
        swarmId = null;
        snapshot = null;
        selected = expanded = null;
        resetInlineDetailState();
        error = "";
        syncElapsedTimer();
        if (!isInlineHidden()) render();
        return;
      }
      scheduleInput = null;
      hydrationBlocked = false;
      staticReceipt = null;
      if (decision.kind === "snapshot") {
        if (decision.inlineMode === "recap") inlineMode = "recap";
        if (typeof decision.defaultCollapsed === "boolean" && !userToggledCollapse) {
          collapsed = decision.defaultCollapsed;
        }
        applySnapshot(decision.snapshot);
        if (!isInlineHidden()) render();
        if (decision.shouldReloadImmediately) void loadSnapshot();
        else inlineScheduler.scheduleNext();
        return;
      }
      if (decision.kind === "verify_dispatched") {
        hydrationBlocked = true;
        staticReceipt = decision.receipt;
        bindEpoch += 1;
        inlineScheduler.bumpEpoch();
        swarmId = null;
        snapshot = null;
        selected = expanded = null;
        resetInlineDetailState();
        error = "";
        syncElapsedTimer();
        if (!isInlineHidden()) render();
        void verifyDispatchedSwarm(
          decision.swarmId,
          decision.workbenchUrl,
          bindEpoch,
          inlineScheduler.currentEpoch,
        );
        return;
      }
      if (decision.inlineMode === "recap") inlineMode = "recap";
      if (typeof decision.defaultCollapsed === "boolean" && !userToggledCollapse) {
        collapsed = decision.defaultCollapsed;
      }
      if (!isInlinePollingSuppressed()) {
        void loadSnapshot();
      }
    };
    client.ontoolcancelled = () => {
      if (inlineConnected && !isInlineHidden() && !isInlinePollingSuppressed()) {
        inlineScheduler.scheduleNext();
      }
    };
    client.onhostcontextchanged = (ctx) => {
      applyWorkBuddyHostContext({ ...client?.getHostContext(), ...ctx });
      applyHostDisplayMode(hostDisplayState(), ctx.displayMode);
      hostTheme = ctx.theme ?? hostTheme;
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
      applyPreferences(hostTheme);
      render();
    };
    client.onteardown = async () => {
      disposeInline();
      return {};
    };
    await client.connect();
    inlineConnected = true;
    const ctx = client.getHostContext();
    applyWorkBuddyHostContext(ctx);
    // Initialization must pass the same ownership gate; a stale host state cannot expand B.
    applyHostDisplayMode(hostDisplayState(), ctx?.displayMode);
    hostTheme = ctx?.theme ?? hostTheme;
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    applyPreferences(hostTheme);
  }
  render();
  if (shouldAutoHydrateOnConnect({ isMcp: browser.isMcp, swarmId, hydrationBlocked })) {
    await loadSnapshot();
    inlineScheduler.scheduleNext();
  }
  syncElapsedTimer();
}

export async function bootInlineUiForTest(injectedMcpApp?: App | null): Promise<void> {
  disposeInline();
  inlineDisposed = false;
  inlineConnected = false;
  app = null;
  hostTheme = undefined;
  snapshot = null;
  swarmId = null;
  selected = null;
  expanded = null;
  collapsed = false;
  userToggledCollapse = false;
  inlineMode = "dispatch";
  showGuide = false;
  workbenchUrl = null;
  showWorkbenchLink = false;
  expandFailed = false;
  hostFullscreen = false;
  displayedSwarm = null;
  sidebarBusy = false;
  pendingFocusWorker = null;
  fullscreenAllowedEpoch = null;
  fullscreenInFlight = false;
  lastFocusSeq = 0;
  error = "";
  previousMarkup = "";
  preferenceBusy = false;
  hydrationBlocked = false;
  staticReceipt = null;
  inlineScheduler = buildInlineScheduler();
  resetInlineDetailState();
  await main(injectedMcpApp);
}

export function disposeInlineUiForTest(): void {
  disposeInline();
}

export function getInlineUiTestState(): {
  detail: WorkerDetailPayload | null;
  turnEvents: WorkerEvent[];
  pendingDetailRetry: PendingDetailRetry | null;
  pendingCatchUp: PendingCatchUp | null;
  hasTimer: boolean;
  isInFlight: boolean;
  collapsed: boolean;
  expanded: string | null;
  inFlightDetailActive: boolean;
  inFlightTurnEventsActive: boolean;
  hydrationBlocked: boolean;
  staticReceipt: InlineStaticReceipt | null;
  swarmId: string | null;
  bindEpoch: number;
  pollEpoch: number;
} {
  return {
    detail,
    turnEvents: inlineTurnEvents,
    pendingDetailRetry: inlinePendingDetailRetry,
    pendingCatchUp: inlinePendingCatchUp,
    hasTimer: inlineScheduler.hasTimer,
    isInFlight: inlineScheduler.isInFlight,
    collapsed,
    expanded,
    inFlightDetailActive: inlineDetailInFlightTarget !== null,
    inFlightTurnEventsActive: inlineTurnEventsInFlightTarget !== null,
    hydrationBlocked,
    staticReceipt,
    swarmId,
    bindEpoch,
    pollEpoch: inlineScheduler.currentEpoch,
  };
}

if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  !(globalThis as { __POLY_SWARM_DEFER_INLINE_BOOT__?: boolean }).__POLY_SWARM_DEFER_INLINE_BOOT__
) {
  void main().catch((err) => {
    error = err instanceof Error ? err.message : String(err);
    render();
  });
}
