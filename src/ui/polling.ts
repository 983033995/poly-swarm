import type {
  DashboardSnapshot,
  WorkerDetailPayload,
  WorkerEvent,
  WorkerState,
  WorkerSummary,
  WorkspaceDiffResult,
} from "../shared/types.js";

export const POLL_ACTIVE_WORKING_MS = 2_500;
export const POLL_ACTIVE_IDLE_MS = 10_000;
export const POLL_TERMINAL_REOPENABLE_MS = 30_000;
export const POLL_GLOBAL_MS = 30_000;
export const POLL_NO_SWARM_MS = 10_000;
export const POLL_INTERACTION_DEFER_MS = 1_200;

export const DETAIL_EVENT_PAGE_SIZE = 500;
export const MAX_CHAT_EVENT_PAGES = 4;
export const MAX_CHAT_EVENTS_PER_TURN = 1000;
export const MAX_CHAT_EVENTS_TOTAL = 2000;
export const MAX_CHAT_CACHE_BYTES = 2 * 1024 * 1024;
export const MAX_LIVE_TURN_EVENTS = 1000;
export const MAX_PENDING_CATCHUP_RETRIES = 6;

export interface PollDelayOptions {
  hidden: boolean;
  surface: "workbench" | "inline" | "global";
  readOnlyArchive?: boolean;
  inlineMode?: "dispatch" | "recap";
  hasPendingCatchUp?: boolean;
}

const { max, min, floor } = Math;

/**
 * Compute the next adaptive poll interval in milliseconds, or `null` when polling
 * should pause (hidden) or stop (read-only archive / unrecoverable terminal state).
 */
export function nextPollDelay(
  snapshot: DashboardSnapshot | null,
  options: PollDelayOptions,
): number | null {
  if (options.hidden || options.readOnlyArchive) return null;
  if (options.surface === "global") {
    return snapshot ? POLL_GLOBAL_MS : POLL_NO_SWARM_MS;
  }
  if (!snapshot) return POLL_NO_SWARM_MS;
  if (!snapshot.swarm) {
    return options.surface === "inline" ? POLL_TERMINAL_REOPENABLE_MS : POLL_NO_SWARM_MS;
  }
  if (options.hasPendingCatchUp) {
    return POLL_ACTIVE_WORKING_MS;
  }
  if (snapshot.swarm.status === "archived") return null;
  const hasWorkingWorker = snapshot.workers.some((w) => w.state === "working") ||
    snapshot.native?.executions.some((x) => x.origin !== "main" && x.state === "running");
  const hasPendingApproval =
    (snapshot.pending_approval_count ?? 0) > 0 ||
    snapshot.pending_approvals?.some((a) => a.status === "pending") ||
    snapshot.workers.some((w) => (w.pending_approval_count ?? 0) > 0);
  if (snapshot.swarm.closing_state === "closing" || hasWorkingWorker || hasPendingApproval) {
    return POLL_ACTIVE_WORKING_MS;
  }
  if (options.inlineMode === "recap" && snapshot.swarm.status !== "active" && !snapshot.projected) {
    return null;
  }
  if (snapshot.swarm.status === "done") {
    return POLL_TERMINAL_REOPENABLE_MS;
  }
  return POLL_ACTIVE_IDLE_MS;
}

/** Fast 32-bit FNV-1a hex digest to detect text mutations without retaining full patch strings. */
export function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

const hashOrZero = (text: string) => (text ? fnv1aHex(text) : "0");
const joinCsv = (items?: readonly string[]) => (items ?? []).join(",");
const joinColon = (parts: readonly unknown[]) => parts.join(":");
const bit = (v: unknown) => (v ? 1 : 0);
const tailId = (events: readonly WorkerEvent[]) => events.at(-1)?.id ?? 0;
const strLen = (s?: string | null) => s?.length ?? 0;
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const liveEventId = (worker: WorkerSummary | null | undefined, turnId: string | null) =>
  turnId && worker?.latest_event?.turn_id === turnId ? worker.latest_event.id : 0;

/** Compact structural + hashed patch signal for `computeRenderDigest` without copying full patches. */
export function compactDiffDigest(diff: WorkspaceDiffResult | null | undefined): string {
  if (!diff) return "";
  const patch = diff.patch_preview ?? "";
  const mergedPatch = diff.merged_patch_preview ?? "";
  return joinColon([
    diff.mode ?? "live",
    diff.branch,
    diff.target_branch,
    diff.head_sha,
    bit(diff.dirty),
    joinCsv(diff.files),
    joinCsv(diff.dirty_files),
    diff.stat,
    bit(diff.truncated),
    patch.length,
    hashOrZero(patch),
    diff.merged_count ?? 0,
    diff.merged_stat,
    joinCsv(diff.merged_files),
    bit(diff.merged_truncated),
    mergedPatch.length,
    hashOrZero(mergedPatch),
  ]);
}

/**
 * Stable semantic key for gating full `app_get_worker_detail` fetches.
 * Deliberately excludes `latest_event` so streaming live events only trigger `app_get_turn_events`.
 */
export function computeWorkerDetailKey(
  snapshot: DashboardSnapshot,
  worker: WorkerSummary,
): string {
  const approvals = (snapshot.pending_approvals ?? [])
    .filter((a) => a.worker_name === worker.name)
    .map((a) => joinColon([a.id, a.status, a.decision, a.resolved_at ?? 0]))
    .join(",");
  const del = snapshot.deliverables?.[worker.name];
  const delSig = joinColon(
    del
      ? [
          del.deliverable_id,
          del.revision_no ?? 0,
          del.lifecycle_state,
          del.merged_count ?? 0,
          del.head_sha,
          del.dirty === null ? "?" : bit(del.dirty),
          joinCsv(del.dirty_files),
          bit(del.sha_matches),
          bit(del.stale),
          bit(del.worktree_exists !== false),
          del.latest_review?.seq ?? 0,
          del.reviewed_sha,
        ]
      : [worker.deliverable_state, worker.merged_count ?? 0],
  );
  const lt = worker.latest_turn;

  return [
    snapshot.swarm?.id,
    worker.id,
    worker.name,
    worker.state,
    worker.last_error,
    worker.seat_state,
    worker.replaced_by,
    worker.assignment_state,
    worker.assignment_verdict,
    worker.usage.turns,
    lt?.id,
    lt?.status,
    lt?.ended_at ?? 0,
    lt?.error_kind,
    lt?.error_message,
    worker.pending_approval_count ?? 0,
    approvals,
    delSig,
  ].join("|");
}

export interface PendingCatchUp {
  turnId: string;
  afterEventId: number;
  targetEventId: number | null;
  retries?: number;
}

export interface PendingDetailRetry {
  swarmId: string;
  workerName: string;
  detailKey: string | null;
  retries: number;
  exhausted?: boolean;
}

/**
 * Record one failed inline detail-fetch attempt under `maxRetries` (`MAX_PENDING_CATCHUP_RETRIES`).
 * Once consecutive failures reach the cap, returns `exhausted: true` so polling stops retrying that
 * stale detail key while allowing any independent turn-event catch-up to finish.
 */
export function recordPendingDetailRetry(
  current: PendingDetailRetry | null,
  target: { swarmId: string; workerName: string; detailKey: string | null },
  maxRetries = MAX_PENDING_CATCHUP_RETRIES,
): PendingDetailRetry {
  const sameTarget =
    current &&
    current.swarmId === target.swarmId &&
    current.workerName === target.workerName &&
    (current.detailKey === target.detailKey || target.detailKey === null || current.detailKey === null);
  const nextRetries = (sameTarget ? current.retries : 0) + 1;
  const exhausted = nextRetries >= maxRetries;
  return {
    swarmId: target.swarmId,
    workerName: target.workerName,
    detailKey: target.detailKey ?? (sameTarget ? current.detailKey : null),
    retries: exhausted ? maxRetries : nextRetries,
    exhausted,
  };
}

export interface WorkerDetailSyncInput {
  snapshot: DashboardSnapshot | null;
  selectedWorkerName: string | null;
  detailVisible: boolean;
  currentDetail: WorkerDetailPayload | null;
  currentSwarmId: string | null;
  lastSyncedDetailKey: string | null;
  previousWorkerState: WorkerState | null;
  selectedTurnId: string | null;
  knownTurnEventTailId: number;
  forceDetail?: boolean;
  exhaustedDetailKey?: string | null;
  pendingCatchUp?: PendingCatchUp | null;
  turnEventsTurnId?: string | null;
  turnFullLoadInFlightTurnId?: string | null;
}

export interface WorkerDetailSyncPlan {
  fetchDetail: boolean;
  detailKey: string | null;
  fetchTurnEvents: boolean;
  reloadTurnEvents: boolean;
  turnId: string | null;
  afterEventId: number;
  isCatchUp: boolean;
  nextWorkerState: WorkerState | null;
}

const buildSyncPlan = (
  fetchDetail = false,
  detailKey: string | null = null,
  fetchTurnEvents = false,
  reloadTurnEvents = false,
  turnId: string | null = null,
  afterEventId = 0,
  isCatchUp = false,
  nextWorkerState: WorkerState | null = null,
): WorkerDetailSyncPlan => ({
  fetchDetail,
  detailKey,
  fetchTurnEvents,
  reloadTurnEvents,
  turnId,
  afterEventId,
  isCatchUp,
  nextWorkerState,
});

/**
 * Decide whether the selected worker needs a full `app_get_worker_detail`, a lightweight
 * incremental `app_get_turn_events` poll/catch-up, or neither.
 */
export function planWorkerDetailSync(input: WorkerDetailSyncInput): WorkerDetailSyncPlan {
  const {
    snapshot: snap,
    selectedWorkerName,
    selectedTurnId,
    knownTurnEventTailId,
    forceDetail,
    exhaustedDetailKey,
    turnEventsTurnId,
  } = input;
  if (!input.detailVisible || !snap?.swarm || !selectedWorkerName) {
    return buildSyncPlan();
  }
  const worker = snap.workers.find((w) => w.name === selectedWorkerName);
  if (!worker) return buildSyncPlan();

  const swarmId = snap.swarm.id;
  const detailKey = computeWorkerDetailKey(snap, worker);
  const cd = input.currentDetail;
  const scopeMismatch =
    !cd ||
    cd.worker.name !== worker.name ||
    cd.worker.swarm_id !== swarmId ||
    input.currentSwarmId !== swarmId;
  const detailExhausted = Boolean(!forceDetail && exhaustedDetailKey && exhaustedDetailKey === detailKey);
  const fetchDetail =
    !detailExhausted &&
    (Boolean(forceDetail) || scopeMismatch || detailKey !== input.lastSyncedDetailKey);

  const liveTurnId = worker.latest_turn?.id ?? null;
  const trackingLiveTurn = Boolean(liveTurnId && (!selectedTurnId || selectedTurnId === liveTurnId));
  const fullLoadActive = Boolean(liveTurnId && input.turnFullLoadInFlightTurnId === liveTurnId);
  const turnBufferReady = turnEventsTurnId === undefined || turnEventsTurnId === liveTurnId;
  const isWorking = worker.state === "working";
  const workingToIdle = input.previousWorkerState === "working" && !isWorking;
  const pc = input.pendingCatchUp;
  const hasPendingCatchUp = Boolean(liveTurnId && pc && pc.turnId === liveTurnId);
  const hasNewerLiveEvent = liveEventId(worker, liveTurnId) > knownTurnEventTailId;

  let fetchTurnEvents = false;
  let reloadTurnEvents = false;
  let isCatchUp = false;
  if (!fetchDetail && trackingLiveTurn && !fullLoadActive) {
    if (!turnBufferReady) {
      if (!detailExhausted) {
        fetchTurnEvents = true;
        reloadTurnEvents = true;
        isCatchUp = !isWorking;
      }
    } else if (hasPendingCatchUp) {
      fetchTurnEvents = true;
      isCatchUp = true;
    } else if (hasNewerLiveEvent && (isWorking || workingToIdle)) {
      fetchTurnEvents = true;
      isCatchUp = !isWorking;
    }
  }

  const afterEventId =
    fetchTurnEvents && !reloadTurnEvents
      ? max(knownTurnEventTailId, hasPendingCatchUp ? pc!.afterEventId : 0)
      : 0;

  return buildSyncPlan(
    fetchDetail,
    detailKey,
    fetchTurnEvents,
    reloadTurnEvents,
    fetchTurnEvents ? liveTurnId : null,
    afterEventId,
    isCatchUp,
    worker.state,
  );
}

const buildPostSyncPlan = (
  useDetailEvents: boolean,
  catchUpAfterId: number | null = null,
  targetEventId: number | null = null,
) => ({ useDetailEvents, catchUpAfterId, targetEventId });

/**
 * Determine how `state.turnEvents` should reconcile with a freshly fetched `WorkerDetailPayload`,
 * avoiding truncating streamed events above the 500-row detail cap and scheduling bounded
 * tail catch-up when a turn ends or initially opens beyond the detail window.
 */
export function planDetailPostSyncCatchUp(input: {
  worker: WorkerSummary | null;
  detail: WorkerDetailPayload;
  selectedTurnId: string | null;
  previousTailId: number;
  forceResetTurn: boolean;
  previousWorkerState: WorkerState | null;
}): {
  useDetailEvents: boolean;
  catchUpAfterId: number | null;
  targetEventId: number | null;
} {
  const { previousTailId, selectedTurnId } = input;
  const latestTurnId = input.detail.turns[0]?.id ?? null;
  if (!latestTurnId || selectedTurnId !== latestTurnId) {
    return buildPostSyncPlan(false);
  }
  const detailEvents = input.detail.latest_turn_events;
  const detailTailId = tailId(detailEvents);
  const latestRecordedId = liveEventId(input.worker, latestTurnId);
  const detailReachedEnd = detailEvents.length < DETAIL_EVENT_PAGE_SIZE && latestRecordedId <= detailTailId;
  const workingToIdle =
    input.previousWorkerState === "working" && input.worker?.state !== "working";
  const maybeTarget = latestRecordedId > detailTailId ? latestRecordedId : null;

  const force = input.forceResetTurn || previousTailId === 0;
  if (force || detailTailId >= previousTailId) {
    const shouldCatchUp =
      !detailReachedEnd &&
      detailTailId > 0 &&
      (!force || workingToIdle || input.worker?.state !== "working" || maybeTarget !== null);
    return buildPostSyncPlan(
      true,
      shouldCatchUp ? detailTailId : null,
      shouldCatchUp ? maybeTarget : null,
    );
  }

  return latestRecordedId > previousTailId
    ? buildPostSyncPlan(false, previousTailId, latestRecordedId)
    : buildPostSyncPlan(false);
}

export interface ChatEventPageEntry {
  events: WorkerEvent[];
  loading: boolean;
  complete: boolean;
  reachedEnd?: boolean;
  windowed?: boolean;
  truncated?: boolean;
}

export interface ChatEventCacheLimits {
  maxPages: number;
  maxEventsPerTurn: number;
  maxEventsTotal: number;
  maxTotalBytes: number;
  pageSize: number;
}

export const DEFAULT_CHAT_CACHE_LIMITS: ChatEventCacheLimits = {
  maxPages: MAX_CHAT_EVENT_PAGES,
  maxEventsPerTurn: MAX_CHAT_EVENTS_PER_TURN,
  maxEventsTotal: MAX_CHAT_EVENTS_TOTAL,
  maxTotalBytes: MAX_CHAT_CACHE_BYTES,
  pageSize: DETAIL_EVENT_PAGE_SIZE,
};

/** Estimate heap footprint of a `WorkerEvent` in bytes (UTF-16 strings + record overhead). */
export function estimateEventBytes(event: WorkerEvent): number {
  return 128 + (strLen(event.content) + strLen(event.title) + strLen(event.meta_json)) * 2;
}

function sumEventsBytes(events: readonly WorkerEvent[]): number {
  let bytes = 0;
  for (const ev of events) bytes += estimateEventBytes(ev);
  return bytes;
}

function cacheTotals(
  pages: ReadonlyMap<string, ChatEventPageEntry>,
  excludeTurnId?: string,
): [number, number] {
  let events = 0;
  let bytes = 0;
  for (const [key, entry] of pages.entries()) {
    if (key === excludeTurnId) continue;
    events += entry.events.length;
    bytes += sumEventsBytes(entry.events);
  }
  return [events, bytes];
}

/** Clear both `chatEventPages` and cursor tracking when switching worker or swarm. */
export function clearChatEventCache(
  pages: Map<string, ChatEventPageEntry>,
  cursors: Map<string, number>,
): void {
  pages.clear();
  cursors.clear();
}

/** Clip a string to at most `maxChars`, appending a truncation marker when space allows. */
function clipFieldToChars(value: string | null, maxChars: number): string | null {
  if (value == null || value.length <= maxChars) return value ?? null;
  if (maxChars <= 0) return "";
  const marker = "...[truncated]";
  return maxChars <= marker.length
    ? marker.slice(0, maxChars)
    : `${value.slice(0, maxChars - marker.length)}${marker}`;
}

/**
 * Return a shallow copy of `event` trimmed to fit within `maxBytes` according to
 * `estimateEventBytes`, preserving `id`, `turn_id`, `seq_in_turn`, `kind`, and timestamps.
 */
export function clipEventToByteBudget(event: WorkerEvent, maxBytes: number): WorkerEvent {
  if (estimateEventBytes(event) <= maxBytes) return event;
  const budgetChars = max(0, floor((maxBytes - 128) / 2));
  const titleLen = strLen(event.title);
  const contentLen = strLen(event.content);
  const metaLen = strLen(event.meta_json);
  const titleBudget = min(
    titleLen,
    budgetChars,
    contentLen + metaLen === 0 ? budgetChars : max(32, min(200, floor(budgetChars / 4))),
  );
  const title = clipFieldToChars(event.title, titleBudget);
  const afterTitle = max(0, budgetChars - strLen(title));
  const reserveMeta = metaLen > 0 ? min(metaLen, contentLen === 0 ? afterTitle : floor(afterTitle * 0.25)) : 0;
  const content = clipFieldToChars(event.content, max(0, afterTitle - reserveMeta)) ?? "";
  const meta_json = clipFieldToChars(event.meta_json, max(0, afterTitle - content.length));
  return { ...event, title, content, meta_json };
}

function evictForActiveTurnBudget(
  pages: Map<string, ChatEventPageEntry>,
  cursors: Map<string, number>,
  turnId: string,
  incomingEventsCount: number,
  incomingBytes: number,
  limits: ChatEventCacheLimits,
): [number, number] {
  const active = pages.get(turnId);
  if (active) {
    pages.delete(turnId);
    pages.set(turnId, active);
  }

  const evictInactive = () => {
    for (const key of pages.keys()) {
      if (key === turnId) continue;
      pages.delete(key);
      cursors.delete(key);
      return true;
    }
    return false;
  };

  while (pages.size > limits.maxPages && evictInactive());

  let [otherEvents, otherBytes] = cacheTotals(pages, turnId);
  const currentEvents = active?.events.length ?? 0;
  const currentBytes = active ? sumEventsBytes(active.events) : 0;
  while (
    (otherEvents + currentEvents + incomingEventsCount > limits.maxEventsTotal ||
      otherBytes + currentBytes + incomingBytes > limits.maxTotalBytes) &&
    evictInactive()
  ) {
    [otherEvents, otherBytes] = cacheTotals(pages, turnId);
  }

  return [
    max(1, min(limits.maxEventsPerTurn, limits.maxEventsTotal - otherEvents)),
    max(0, limits.maxTotalBytes - otherBytes),
  ];
}

function enforcePageWindowBudget(
  events: readonly WorkerEvent[],
  allowedEvents: number,
  allowedBytes: number,
): [WorkerEvent[], boolean, boolean] {
  const retained = [...events];
  let totalBytes = sumEventsBytes(retained);
  let windowed = false;
  let clipped = false;
  while (
    retained.length > 1 &&
    (retained.length > allowedEvents || totalBytes > allowedBytes)
  ) {
    totalBytes -= estimateEventBytes(retained.shift()!);
    windowed = true;
  }
  if (retained.length === 1 && totalBytes > allowedBytes) {
    retained[0] = clipEventToByteBudget(retained[0]!, max(256, allowedBytes));
    clipped = true;
  }
  return [retained, windowed, clipped];
}

function budgetAndWindow(
  pages: Map<string, ChatEventPageEntry>,
  cursors: Map<string, number>,
  turnId: string,
  source: readonly WorkerEvent[],
  incoming: readonly WorkerEvent[],
  limits: ChatEventCacheLimits,
): [number, number, WorkerEvent[], boolean, boolean] {
  const [allowedEvents, allowedBytes] = evictForActiveTurnBudget(
    pages,
    cursors,
    turnId,
    incoming.length,
    sumEventsBytes(incoming),
    limits,
  );
  const [events, windowed, clipped] = enforcePageWindowBudget(source, allowedEvents, allowedBytes);
  return [allowedEvents, allowedBytes, events, windowed, clipped];
}

/**
 * Seed or validate a turn's `ChatEventPage` BEFORE storing it in `chatEventPages` or sending
 * any page RPC, guaranteeing cache count/byte limits hold even if subsequent fetches return `[]` or fail.
 */
export function seedChatEventPage(
  pages: Map<string, ChatEventPageEntry>,
  cursors: Map<string, number>,
  turnId: string,
  initialEvents: readonly WorkerEvent[],
  limits: ChatEventCacheLimits = DEFAULT_CHAT_CACHE_LIMITS,
): ChatEventPageEntry {
  const existing = pages.get(turnId);
  if (existing) {
    const [, , events, windowed, clipped] = budgetAndWindow(
      pages,
      cursors,
      turnId,
      existing.events,
      [],
      limits,
    );
    existing.events = events;
    if (windowed) existing.windowed = true;
    if (clipped) existing.truncated = true;
    if (existing.windowed || existing.truncated) existing.complete = false;
    if (!cursors.has(turnId)) cursors.set(turnId, tailId(events));
    return existing;
  }

  const page: ChatEventPageEntry = {
    events: [],
    loading: false,
    complete: false,
    reachedEnd: false,
    windowed: false,
    truncated: false,
  };
  pages.set(turnId, page);
  const rawTailId = tailId(initialEvents);
  const [, , events, windowed, clipped] = budgetAndWindow(
    pages,
    cursors,
    turnId,
    initialEvents,
    initialEvents,
    limits,
  );
  page.events = events;
  page.windowed = windowed;
  page.truncated = clipped;
  cursors.set(turnId, max(cursors.get(turnId) ?? 0, rawTailId, tailId(events)));
  return page;
}

/**
 * Append one fetched batch into a turn's `ChatEventPage` under strict entry, event-count,
 * and byte limits. Preserves a valid forward cursor, distinguishes reaching server end
 * (`reachedEnd`) from bounded/truncated completeness (`complete`), and enforces limits on empty batches too.
 */
export function applyChatEventBatch(
  pages: Map<string, ChatEventPageEntry>,
  cursors: Map<string, number>,
  turnId: string,
  page: ChatEventPageEntry,
  batch: readonly WorkerEvent[],
  limits: ChatEventCacheLimits = DEFAULT_CHAT_CACHE_LIMITS,
): {
  cursor: number;
  complete: boolean;
  reachedEnd: boolean;
  hitLimit: boolean;
} {
  const prevCursor = cursors.get(turnId) ?? tailId(page.events);
  const fresh = batch.filter((ev) => ev.id > prevCursor);

  const [allowedEvents, allowedBytes, retained, preWindowed, preClipped] = budgetAndWindow(
    pages,
    cursors,
    turnId,
    page.events,
    fresh,
    limits,
  );
  let preExistingCount = retained.length;
  let retainedBytes = sumEventsBytes(retained);
  let slidPreExisting = preWindowed;
  let clippedAny = preClipped;
  let truncatedMidBatch = false;
  let hitLimit = preWindowed || preClipped;
  const singleEventBudgetBytes = max(256, allowedBytes);
  const fitsNext = (bytes: number) =>
    retained.length + 1 <= allowedEvents && retainedBytes + bytes <= allowedBytes;

  for (let nextEv of fresh) {
    let nextEvBytes = estimateEventBytes(nextEv);

    while (preExistingCount > 0 && !fitsNext(nextEvBytes)) {
      retainedBytes -= estimateEventBytes(retained.shift()!);
      preExistingCount -= 1;
      slidPreExisting = true;
      hitLimit = true;
    }

    if (!fitsNext(nextEvBytes)) {
      if (retained.length === 0 && nextEvBytes > allowedBytes) {
        nextEv = clipEventToByteBudget(nextEv, singleEventBudgetBytes);
        nextEvBytes = estimateEventBytes(nextEv);
        clippedAny = true;
        hitLimit = true;
      } else {
        truncatedMidBatch = true;
        hitLimit = true;
        break;
      }
    }

    retained.push(nextEv);
    retainedBytes += nextEvBytes;

    if (retained.length >= allowedEvents || retainedBytes >= allowedBytes) hitLimit = true;
  }

  page.events = retained;
  const cursor = max(prevCursor, tailId(retained));
  cursors.set(turnId, cursor);

  page.reachedEnd = !truncatedMidBatch && batch.length < limits.pageSize;
  page.windowed = Boolean(page.windowed || slidPreExisting);
  page.truncated = Boolean(page.truncated || truncatedMidBatch || clippedAny);
  const complete = page.reachedEnd && !page.windowed && !page.truncated;
  page.complete = complete;
  return { cursor, complete, reachedEnd: page.reachedEnd, hitLimit };
}

export interface PollSchedulerTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

export interface RefreshRequestOptions {
  fromPoll?: boolean;
  forceDetail?: boolean;
  bypassDefer?: boolean;
  skipNoopRender?: boolean;
}

export interface PollRunContext {
  epoch: number;
  fromPoll: boolean;
  forceDetail: boolean;
  skipNoopRender: boolean;
}

export interface PollSchedulerOptions<T> {
  timers?: PollSchedulerTimers;
  isHidden: () => boolean;
  shouldDeferPoll?: () => boolean;
  deferDelayMs?: number;
  getDelay: () => number | null;
  fetch: (ctx: PollRunContext) => Promise<T>;
  isCurrent: (value: T, ctx: PollRunContext) => boolean;
  apply: (value: T, ctx: PollRunContext) => Promise<void> | void;
  onError?: (err: unknown, ctx: PollRunContext) => void;
}

export interface PollScheduler {
  trigger(opts?: RefreshRequestOptions): Promise<void>;
  scheduleNext(): void;
  setHidden(
    hidden: boolean,
    opts?: Pick<RefreshRequestOptions, "forceDetail" | "skipNoopRender">,
  ): void;
  bumpEpoch(): void;
  dispose(): void;
  readonly currentEpoch: number;
  readonly isInFlight: boolean;
  readonly hasTimer: boolean;
}

/**
 * Re-arm a poll scheduler after an epoch-bumped transition completes, aborts, or fails:
 * trigger a detail-forced refresh if scope switched, otherwise reschedule the regular cadence.
 */
export function resumeSchedulerAfterTransition(
  scheduler: Pick<PollScheduler, "trigger" | "scheduleNext">,
  switchedScope: boolean,
): void {
  if (switchedScope) {
    void scheduler.trigger({ bypassDefer: true, forceDetail: true, skipNoopRender: false });
    return;
  }
  scheduler.scheduleNext();
}

/**
 * Single-flight, cancellable `setTimeout` poll coordinator shared by workbench and inline views.
 * - Never runs overlapping refreshes; coalesces bursts into at most one trailing refresh.
 * - Schedules the next timer only after the active run settles.
 * - Cancels pending timers and invalidates in-flight responses via `epoch` when hidden or switched.
 */
const FLAG_FROM_POLL = 1;
const FLAG_FORCE_DETAIL = 2;
const FLAG_BYPASS_DEFER = 4;
const FLAG_SKIP_NOOP = 8;
const FLAG_FROM_RESUME = 16;

export function createPollScheduler<T>(options: PollSchedulerOptions<T>): PollScheduler {
  const RESOLVED = Promise.resolve();
  const timers: PollSchedulerTimers = options.timers ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  };

  // [flagsBitmask, retries] keeps all internal scheduler states zero-keyed in minified bundles.
  type PollState = [number, number];

  let epoch = 0;
  let disposed = false;
  let timerId: unknown = null;
  let inFlight: Promise<void> | null = null;
  let trailing: PollState | null = null;
  let pendingOnVisible: PollState | null = null;
  let pendingResumeRetry: PollState | null = null;
  let activeCycle: PollState | null = null;

  const isAlive = (runEpoch?: number) =>
    !disposed && !options.isHidden() && (runEpoch === undefined || runEpoch === epoch);

  const cancelTimer = () => {
    if (timerId !== null) {
      timers.clearTimeout(timerId);
      timerId = null;
    }
  };

  const mergeRetry = (cur: PollState | null, next: PollState | null): PollState | null => {
    if (!next) return cur;
    const base = cur ? cur[0] : FLAG_SKIP_NOOP;
    return [
      ((base | next[0]) & FLAG_FORCE_DETAIL) | (base & next[0] & FLAG_SKIP_NOOP),
      max(cur?.[1] ?? 0, next[1]),
    ];
  };

  const mergeResumeRetry = (req: PollState): PollState => {
    const p = pendingResumeRetry;
    if (!p) return req;
    pendingResumeRetry = null;
    return [
      (req[0] & FLAG_FROM_POLL) |
        ((req[0] | p[0]) & FLAG_FORCE_DETAIL) |
        FLAG_BYPASS_DEFER |
        (req[0] & p[0] & FLAG_SKIP_NOOP) |
        FLAG_FROM_RESUME,
      max(req[1], p[1]),
    ];
  };

  const scheduleDelay = (ms: number | null) => {
    cancelTimer();
    if (ms === null || !isAlive()) return;
    const scheduledEpoch = epoch;
    timerId = timers.setTimeout(() => {
      timerId = null;
      if (!isAlive(scheduledEpoch)) return;
      const resume = pendingResumeRetry;
      void queueOrRun(
        resume
          ? ((pendingResumeRetry = null),
            [resume[0] | FLAG_FROM_POLL | FLAG_BYPASS_DEFER | FLAG_FROM_RESUME, resume[1]])
          : [FLAG_FROM_POLL | FLAG_SKIP_NOOP, 0],
      );
    }, ms);
  };

  const shouldDefer = (flags: number): boolean => {
    if (!(flags & FLAG_FROM_POLL) || flags & FLAG_BYPASS_DEFER || !options.shouldDeferPoll?.()) {
      return false;
    }
    const baseDelay = options.getDelay();
    scheduleDelay(
      baseDelay === null ? null : min(baseDelay, options.deferDelayMs ?? POLL_INTERACTION_DEFER_MS),
    );
    return true;
  };

  const scheduleNext = () => {
    if (!isAlive()) {
      cancelTimer();
      return;
    }
    const delay = options.getDelay();
    scheduleDelay(
      pendingResumeRetry
        ? delay === null
          ? POLL_ACTIVE_WORKING_MS
          : min(delay, POLL_ACTIVE_WORKING_MS)
        : delay,
    );
  };

  const runCycle = async (initial: PollState) => {
    let next: PollState | null = initial;
    while (next && isAlive()) {
      const [flags, retries] = next;
      next = null;
      if (shouldDefer(flags)) break;

      const ctx: PollRunContext = {
        epoch,
        fromPoll: Boolean(flags & FLAG_FROM_POLL),
        forceDetail: Boolean(flags & FLAG_FORCE_DETAIL),
        skipNoopRender: Boolean(flags & FLAG_SKIP_NOOP),
      };
      activeCycle = [flags, retries];
      try {
        const value = await options.fetch(ctx);
        if (
          isAlive(ctx.epoch) &&
          (!ctx.fromPoll || (flags & FLAG_BYPASS_DEFER) || !options.shouldDeferPoll?.())
        ) {
          if (options.isCurrent(value, ctx)) await options.apply(value, ctx);
          if (flags & FLAG_FROM_RESUME) pendingResumeRetry = null;
        }
      } catch (err) {
        if (isAlive(ctx.epoch)) {
          if (flags & FLAG_FROM_RESUME) {
            const nextRetries = retries + 1;
            pendingResumeRetry =
              nextRetries < MAX_PENDING_CATCHUP_RETRIES
                ? [flags & (FLAG_FORCE_DETAIL | FLAG_SKIP_NOOP), nextRetries]
                : null;
          }
          options.onError?.(err, ctx);
        }
      } finally {
        activeCycle = null;
      }

      if (trailing && isAlive()) {
        next = mergeResumeRetry(trailing);
        trailing = null;
      }
    }
    inFlight = null;
    if (isAlive()) scheduleNext();
  };

  const queueOrRun = (norm: PollState): Promise<void> => {
    if (disposed) return RESOLVED;
    if (options.isHidden()) {
      cancelTimer();
      if (!(norm[0] & FLAG_FROM_POLL) || norm[0] & FLAG_FROM_RESUME) {
        pendingOnVisible = mergeRetry(pendingOnVisible, norm);
      }
      return RESOLVED;
    }
    if (inFlight) {
      trailing = trailing
        ? [
            (trailing[0] & norm[0] & (FLAG_FROM_POLL | FLAG_SKIP_NOOP)) |
              ((trailing[0] | norm[0]) & (FLAG_FORCE_DETAIL | FLAG_BYPASS_DEFER | FLAG_FROM_RESUME)),
            max(trailing[1], norm[1]),
          ]
        : norm;
      return inFlight;
    }
    const effective = mergeResumeRetry(norm);
    if (shouldDefer(effective[0])) return RESOLVED;
    cancelTimer();
    return (inFlight = runCycle(effective));
  };

  const trigger = (opts: RefreshRequestOptions = {}): Promise<void> =>
    queueOrRun([
      (opts.fromPoll ? FLAG_FROM_POLL : 0) |
        (opts.forceDetail ? FLAG_FORCE_DETAIL : 0) |
        (opts.bypassDefer ? FLAG_BYPASS_DEFER : 0) |
        ((opts.skipNoopRender ?? opts.fromPoll) ? FLAG_SKIP_NOOP : 0),
      0,
    ]);

  const bumpEpoch = () => {
    epoch += 1;
    cancelTimer();
    trailing = null;
    pendingResumeRetry = null;
  };

  const setHidden = (
    hidden: boolean,
    opts?: Pick<RefreshRequestOptions, "forceDetail" | "skipNoopRender">,
  ) => {
    if (disposed) return;
    if (hidden) {
      pendingOnVisible = mergeRetry(
        pendingOnVisible,
        mergeRetry(activeCycle, mergeRetry(trailing, pendingResumeRetry)),
      );
      pendingResumeRetry = null;
      bumpEpoch();
      return;
    }
    const queued = pendingOnVisible;
    pendingOnVisible = null;
    if (options.getDelay() !== null || queued || opts?.forceDetail) {
      void queueOrRun([
        FLAG_FROM_POLL |
          FLAG_BYPASS_DEFER |
          FLAG_FROM_RESUME |
          (opts?.forceDetail || (queued && queued[0] & FLAG_FORCE_DETAIL) ? FLAG_FORCE_DETAIL : 0) |
          ((opts?.skipNoopRender ?? (queued ? Boolean(queued[0] & FLAG_SKIP_NOOP) : true))
            ? FLAG_SKIP_NOOP
            : 0),
        queued?.[1] ?? 0,
      ]);
    }
  };

  const dispose = () => {
    disposed = true;
    bumpEpoch();
    pendingOnVisible = null;
  };

  return {
    trigger,
    scheduleNext,
    setHidden,
    bumpEpoch,
    dispose,
    get currentEpoch() {
      return epoch;
    },
    get isInFlight() {
      return inFlight !== null;
    },
    get hasTimer() {
      return timerId !== null;
    },
  };
}

export interface TurnCatchUpController {
  getTurnEvents(): WorkerEvent[];
  setTurnEvents(events: WorkerEvent[]): void;
  getTurnEventsTurnId(): string | null;
  setTurnEventsTurnId(turnId: string | null): void;
  getPendingCatchUp(): PendingCatchUp | null;
  setPendingCatchUp(next: PendingCatchUp | null): void;
  isCurrent(): boolean;
  fetchTurnEvents(turnId: string, afterEventId: number): Promise<{ events: WorkerEvent[] }>;
  onTraceProgress?(info: {
    turnId: string;
    reachedEnd: boolean;
    windowed: boolean;
    cursorId: number;
  }): void;
}

const catchUpOutcome = (completed = false, stale = false, failed = false) => ({
  completed,
  stale,
  failed,
});

const clearMatchingCatchUp = (
  ctrl: Pick<TurnCatchUpController, "getPendingCatchUp" | "setPendingCatchUp">,
  turnId: string,
) => {
  if (ctrl.getPendingCatchUp()?.turnId === turnId) ctrl.setPendingCatchUp(null);
};

const activeTailId = (
  ctrl: Pick<TurnCatchUpController, "getTurnEvents" | "getTurnEventsTurnId">,
  turnId: string,
) => (ctrl.getTurnEventsTurnId() === turnId ? tailId(ctrl.getTurnEvents()) : 0);

const emitTraceProgress = (
  ctrl: TurnCatchUpController,
  turnId: string,
  reachedEnd: boolean,
  windowed: boolean,
  cursorId: number,
) => ctrl.onTraceProgress?.({ turnId, reachedEnd, windowed, cursorId });

const setCtrlTurnEvents = (
  ctrl: Pick<TurnCatchUpController, "setTurnEvents" | "setTurnEventsTurnId">,
  turnId: string | null,
  events: WorkerEvent[],
) => {
  ctrl.setTurnEvents(events);
  ctrl.setTurnEventsTurnId(turnId);
};

function mergeTurnEventsToCtrl(
  ctrl: Pick<
    TurnCatchUpController,
    "getTurnEvents" | "setTurnEvents" | "getTurnEventsTurnId" | "setTurnEventsTurnId"
  >,
  turnId: string,
  incoming: readonly WorkerEvent[],
  maxEvents: number,
  reset = false,
  forceWrite = false,
): [WorkerEvent[], number, number, boolean] {
  const base = !reset && ctrl.getTurnEventsTurnId() === turnId ? ctrl.getTurnEvents() : [];
  const existingTail = tailId(base);
  const fresh = incoming.filter((ev) => ev.turn_id === turnId && ev.id > existingTail);
  const combined = fresh.length > 0 ? [...base, ...fresh] : base;
  const sliced = combined.slice(-maxEvents);
  if (reset || forceWrite || fresh.length > 0) setCtrlTurnEvents(ctrl, turnId, sliced);
  return [sliced, fresh.length, tailId(fresh), combined.length > maxEvents];
}

/**
 * Shared bounded tail catch-up runner for workbench and inline views:
 * fetches up to `maxBatches` incremental pages, keeps `pendingCatchUp` with a bounded retry
 * budget (`MAX_PENDING_CATCHUP_RETRIES`) on failure or batch cap, and clears it on end.
 */
export async function executeBoundedTurnCatchUp(
  ctrl: TurnCatchUpController,
  opts: {
    turnId: string;
    startAfterId: number;
    targetEventId: number | null;
    maxBatches: number;
    maxEvents: number;
    pageSize?: number;
  },
): Promise<{ completed: boolean; stale: boolean; failed: boolean }> {
  if (!ctrl.isCurrent()) return catchUpOutcome(false, true);
  const {
    turnId,
    targetEventId,
    maxBatches,
    maxEvents,
    pageSize = DETAIL_EVENT_PAGE_SIZE,
  } = opts;
  const prevPending = ctrl.getPendingCatchUp();
  const baseRetries = prevPending?.turnId === turnId ? (prevPending.retries ?? 0) : 0;
  let after = opts.startAfterId;
  const setPending = (retries: number) =>
    ctrl.setPendingCatchUp({ turnId, afterEventId: after, targetEventId, retries });
  setPending(baseRetries);

  let completed = false;
  let failed = false;
  try {
    for (let i = 0; i < maxBatches; i++) {
      const { events } = await ctrl.fetchTurnEvents(turnId, after);
      if (!ctrl.isCurrent()) return catchUpOutcome(false, true);

      const [, freshCount, freshTailId, windowed] = mergeTurnEventsToCtrl(
        ctrl,
        turnId,
        events,
        maxEvents,
      );
      if (freshCount > 0) after = freshTailId;

      const noMorePages = events.length < pageSize;
      emitTraceProgress(ctrl, turnId, noMorePages, windowed, after || tailId(ctrl.getTurnEvents()));

      if (noMorePages && (targetEventId === null || after >= targetEventId)) {
        completed = true;
        break;
      }
      if (noMorePages && freshCount === 0) break;
    }
  } catch (err) {
    failed = true;
    console.error("[poly-swarm ui] turn catch-up:", err);
  }

  if (!ctrl.isCurrent()) return catchUpOutcome(false, true, failed);
  if (completed) {
    clearMatchingCatchUp(ctrl, turnId);
    return catchUpOutcome(true);
  }

  const retries = baseRetries + 1;
  if (retries >= MAX_PENDING_CATCHUP_RETRIES) clearMatchingCatchUp(ctrl, turnId);
  else setPending(retries);
  return catchUpOutcome(false, false, failed);
}

/**
 * Reconcile fetched `WorkerDetailPayload.latest_turn_events` against already streamed turn events
 * and invoke bounded catch-up when a turn ends or opens past the 500-row detail window.
 */
export async function reconcilePostDetailTurnEvents(
  ctrl: TurnCatchUpController,
  opts: {
    worker: WorkerSummary | null;
    detail: WorkerDetailPayload;
    selectedTurnId: string | null;
    previousWorkerState: WorkerState | null;
    forceResetTurn: boolean;
    maxBatches: number;
    maxEvents: number;
    pageSize?: number;
  },
): Promise<{ completed: boolean; stale: boolean; failed: boolean } | null> {
  const {
    worker,
    detail,
    selectedTurnId: turnId,
    previousWorkerState,
    forceResetTurn,
    maxBatches,
    maxEvents,
    pageSize = DETAIL_EVENT_PAGE_SIZE,
  } = opts;
  const resetTurn = forceResetTurn || !(turnId && ctrl.getTurnEventsTurnId() === turnId);
  const previousTailId = resetTurn ? 0 : tailId(ctrl.getTurnEvents());
  const detailEvents = detail.latest_turn_events;

  const catchUp = planDetailPostSyncCatchUp({
    worker,
    detail,
    selectedTurnId: turnId,
    previousTailId,
    forceResetTurn: resetTurn,
    previousWorkerState,
  });

  if (catchUp.useDetailEvents && turnId) {
    const [sliced, , , windowed] = mergeTurnEventsToCtrl(
      ctrl,
      turnId,
      detailEvents,
      maxEvents,
      resetTurn,
      true,
    );
    const cursorId = tailId(sliced);
    emitTraceProgress(
      ctrl,
      turnId,
      detailEvents.length < pageSize && liveEventId(worker, turnId) <= cursorId,
      windowed,
      cursorId,
    );
  } else if (!turnId) {
    setCtrlTurnEvents(ctrl, null, []);
  }

  if (catchUp.catchUpAfterId !== null && turnId) {
    return await executeBoundedTurnCatchUp(ctrl, {
      turnId,
      startAfterId: max(catchUp.catchUpAfterId, activeTailId(ctrl, turnId)),
      targetEventId: catchUp.targetEventId,
      maxBatches,
      maxEvents,
      pageSize,
    });
  }

  if (turnId) clearMatchingCatchUp(ctrl, turnId);
  return null;
}

const fullLoadResult = (
  catchUpAfterId: number | null = null,
  targetEventId: number | null = null,
) => ({ catchUpAfterId, targetEventId });

/**
 * Inspect whether a settled full `refreshTurnEvents(turnId, false)` hit the page cap or lags
 * behind a concurrent terminal snapshot/detail transition that occurred while in flight.
 */
export function planPostFullLoadCatchUp(input: {
  worker: WorkerSummary | null;
  detail: WorkerDetailPayload | null;
  turnId: string;
  loadedEventsCount: number;
  loadedTailId: number;
  pageSize?: number;
}): { catchUpAfterId: number | null; targetEventId: number | null } {
  const { loadedTailId, turnId, worker, detail } = input;
  if (loadedTailId <= 0) return fullLoadResult();
  const pageSize = input.pageSize ?? DETAIL_EVENT_PAGE_SIZE;
  const isLiveTurn = worker?.latest_turn?.id === turnId;
  const detailTailId = detail?.turns[0]?.id === turnId ? tailId(detail.latest_turn_events) : 0;
  const knownLatestId = max(isLiveTurn ? liveEventId(worker, turnId) : 0, detailTailId);
  if (knownLatestId > loadedTailId) return fullLoadResult(loadedTailId, knownLatestId);
  const turnRecord =
    detail?.turns.find((t) => t.id === turnId) ?? (isLiveTurn ? (worker?.latest_turn ?? null) : null);
  const turnNotRunning = turnRecord ? turnRecord.status !== "running" : isLiveTurn && worker?.state !== "working";
  return isLiveTurn && turnNotRunning && input.loadedEventsCount >= pageSize
    ? fullLoadResult(loadedTailId)
    : fullLoadResult();
}

export interface ChatEventsLoadController<TPage extends ChatEventPageEntry = ChatEventPageEntry> {
  pages: Map<string, TPage>;
  cursors: Map<string, number>;
  isCurrent(page: TPage): boolean;
  fetchTurnEvents(turnId: string, afterEventId: number): Promise<{ events: WorkerEvent[] }>;
  onRender(): void;
  onError(message: string): void;
}

/**
 * Execute bounded chat pagination while ensuring the initial window is budgeted BEFORE entering
 * `pages`, and remains strictly within count/byte bounds if fetches return `[]` or fail.
 */
export async function executeChatEventsLoad<TPage extends ChatEventPageEntry>(
  ctrl: ChatEventsLoadController<TPage>,
  turnId: string,
  initialEvents: readonly WorkerEvent[],
  limits: ChatEventCacheLimits = DEFAULT_CHAT_CACHE_LIMITS,
  maxBatches = 4,
): Promise<TPage | null> {
  const { pages, cursors } = ctrl;
  if (pages.get(turnId)?.loading) return null;
  const page = seedChatEventPage(pages, cursors, turnId, initialEvents, limits) as TPage;
  page.loading = true;
  ctrl.onRender();
  try {
    for (let i = 0; i < maxBatches; i++) {
      const after = cursors.get(turnId) ?? tailId(page.events);
      const { events } = await ctrl.fetchTurnEvents(turnId, after);
      if (!ctrl.isCurrent(page)) return page;
      const result = applyChatEventBatch(
        pages,
        cursors,
        turnId,
        page,
        events.filter((ev) => ev.turn_id === turnId),
        limits,
      );
      if (result.hitLimit || result.reachedEnd) break;
    }
  } catch (err) {
    if (ctrl.isCurrent(page)) ctrl.onError(errMsg(err));
  } finally {
    page.loading = false;
    if (ctrl.isCurrent(page)) ctrl.onRender();
  }
  return page;
}

export interface TracePageStateLike {
  turnId: string;
  loading: boolean;
  reachedEnd: boolean;
  windowed: boolean;
  cursorId: number;
}

export interface TraceEventsNextPageController {
  getTurnEvents(): WorkerEvent[];
  setTurnEvents(events: WorkerEvent[]): void;
  getTurnEventsTurnId(): string | null;
  setTurnEventsTurnId(turnId: string | null): void;
  getTracePage(): TracePageStateLike | null;
  setTracePage(next: TracePageStateLike | null): void;
  isCurrent(page: TracePageStateLike): boolean;
  fetchTurnEvents(turnId: string, afterEventId: number): Promise<{ events: WorkerEvent[] }>;
  onRender(): void;
  onError(message: string): void;
}

/**
 * Load one bounded continuation page for the currently inspected trace turn, preserving a
 * monotonic cursor and windowing at `maxEvents` when `MAX_LIVE_TURN_EVENTS` is exceeded.
 */
export async function executeTraceEventsNextPage(
  ctrl: TraceEventsNextPageController,
  opts: {
    turnId: string;
    initialEvents?: readonly WorkerEvent[];
    maxEvents?: number;
    pageSize?: number;
  },
): Promise<TracePageStateLike | null> {
  const { turnId, initialEvents, maxEvents = MAX_LIVE_TURN_EVENTS, pageSize = DETAIL_EVENT_PAGE_SIZE } = opts;
  const existing = ctrl.getTracePage();
  const samePage = existing?.turnId === turnId ? existing : null;
  if (samePage?.loading) return null;

  if (ctrl.getTurnEventsTurnId() !== turnId && initialEvents) {
    mergeTurnEventsToCtrl(ctrl, turnId, initialEvents, maxEvents, true, true);
  }

  const prevCursor = max(tailId(ctrl.getTurnEvents()), samePage?.cursorId ?? 0);
  const priorWindowed = samePage?.windowed ?? false;
  const page: TracePageStateLike = {
    turnId,
    loading: true,
    reachedEnd: false,
    windowed: priorWindowed,
    cursorId: prevCursor,
  };
  ctrl.setTracePage(page);
  ctrl.onRender();

  const finish = (reachedEnd: boolean, windowed: boolean, cursorId: number) => {
    page.loading = false;
    page.reachedEnd = reachedEnd;
    page.windowed = windowed;
    page.cursorId = cursorId;
    ctrl.setTracePage(page);
  };

  try {
    const data = await ctrl.fetchTurnEvents(turnId, prevCursor);
    if (!ctrl.isCurrent(page)) return page;
    const [sliced, , , overflowed] = mergeTurnEventsToCtrl(
      ctrl,
      turnId,
      data.events,
      maxEvents,
      false,
      true,
    );
    finish(data.events.length < pageSize, priorWindowed || overflowed, max(prevCursor, tailId(sliced)));
  } catch (err) {
    if (ctrl.isCurrent(page)) {
      finish(page.reachedEnd, page.windowed, page.cursorId);
      ctrl.onError(errMsg(err));
    }
  } finally {
    if (ctrl.getTracePage() === page && page.loading) page.loading = false;
    if (ctrl.isCurrent(page)) ctrl.onRender();
  }
  return ctrl.getTracePage();
}

export interface ViewportObserverAdapter<TViewport> {
  isHidden(): boolean;
  getViewport(): TViewport | null;
  cleanup(): void;
  observe(viewport: TViewport): void;
}

/** Guard `ResizeObserver` subscription against hidden/collapsed render cycles. */
export function syncHiddenAwareViewportObserver<TViewport>(
  adapter: ViewportObserverAdapter<TViewport>,
): boolean {
  const vp = !adapter.isHidden() ? adapter.getViewport() : null;
  if (!vp) {
    adapter.cleanup();
    return false;
  }
  adapter.observe(vp);
  return true;
}
