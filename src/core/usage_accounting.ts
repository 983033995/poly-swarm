import type { BackendId, UsageAccuracy } from "../shared/types.js";
import type { UsageSnapshotFrame } from "./adapters/base.js";
import { normalizeUsageRow } from "./pricing.js";

const INCLUSIVE_CACHE_SET = new Set<BackendId>(["codex", "trae", "codebuddy"]);

export type UsageAccountingMode =
  | "direct"
  | "total_only"
  | "cumulative_initial"
  | "cumulative_delta"
  | "cumulative_reset"
  | "missing_frame_diagnostic";

export type SnapshotBaselineReason =
  | "new_session_or_no_baseline"
  | "cumulative_delta"
  | "counter_reset";

export interface CumulativeVector {
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  total_tokens: number | null;
  cost_usd: number | null;
}

export interface SnapshotDiffStep {
  snapshot: UsageSnapshotFrame;
  sessionId: string | null;
  reason: SnapshotBaselineReason;
  unattributedTotalOnly?: boolean;
  delta: {
    input_tokens: number;
    output_tokens: number;
    reasoning_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    total_tokens: number | null;
    effective_total_tokens: number;
    cost_usd: number | null;
  };
  nextBaseline: CumulativeVector;
}

export interface CumulativeFoldResult {
  steps: SnapshotDiffStep[];
  totalDelta: {
    input_tokens: number;
    output_tokens: number;
    reasoning_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    source_total_tokens: number | null;
    effective_total_tokens: number;
    breakdown_available: boolean;
    cost_usd: number | null;
  };
  finalBaselineBySession: Map<string, CumulativeVector>;
  accountingMode: "cumulative_initial" | "cumulative_delta" | "cumulative_reset";
}

export interface ResolvedTurnAccounting {
  accounting_mode: UsageAccountingMode;
  accuracy: UsageAccuracy;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  source_total_tokens: number | null;
  breakdown_available: boolean;
  cost_usd: number | null;
  steps: SnapshotDiffStep[];
  settled_event_needed: boolean;
  diagnostic_missing_frame: boolean;
  diagnostic_estimated_usage: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
  } | null;
}

const COMPONENT_KEYS = [
  "input_tokens",
  "output_tokens",
  "reasoning_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
] as const;

const ALL_COMPARE_KEYS = [
  ...COMPONENT_KEYS,
  "total_tokens",
] as const;

export function nonEmptyId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function optNonNeg(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, value);
}

function nonNeg(value: number | null | undefined): number {
  return optNonNeg(value) ?? 0;
}

export function vectorFromSnapshot(snapshot: UsageSnapshotFrame): CumulativeVector {
  return {
    input_tokens: optNonNeg(snapshot.input_tokens),
    output_tokens: optNonNeg(snapshot.output_tokens),
    reasoning_tokens: optNonNeg(snapshot.reasoning_tokens),
    cache_read_tokens: optNonNeg(snapshot.cache_read_tokens),
    cache_write_tokens: optNonNeg(snapshot.cache_write_tokens),
    total_tokens: optNonNeg(snapshot.total_tokens),
    cost_usd:
      typeof snapshot.cost_usd === "number" && Number.isFinite(snapshot.cost_usd)
        ? Math.max(0, snapshot.cost_usd)
        : null,
  };
}

/**
 * Decides whether an incoming `turn.completed` frame within the SAME logical turn
 * should supersede the current snapshot. Rejects duplicates and out-of-order stale
 * frames (lower `vendorSeq` or strictly smaller cumulative counters without a
 * confirmed next logical-turn boundary).
 */
export function shouldAcceptLogicalTurnUpdate(
  current: UsageSnapshotFrame | null,
  incoming: UsageSnapshotFrame,
): boolean {
  if (!current) return true;

  if (
    typeof incoming.vendorSeq === "number" &&
    Number.isFinite(incoming.vendorSeq) &&
    typeof current.vendorSeq === "number" &&
    Number.isFinite(current.vendorSeq)
  ) {
    if (incoming.vendorSeq < current.vendorSeq) return false;
    if (incoming.vendorSeq > current.vendorSeq) return true;
    return false;
  }

  let anyGreater = false;
  let anyLess = false;
  let hasNewField = false;

  for (const key of ALL_COMPARE_KEYS) {
    const inc = optNonNeg(incoming[key]);
    const cur = optNonNeg(current[key]);
    if (inc !== null && cur !== null) {
      if (inc > cur) anyGreater = true;
      else if (inc < cur) anyLess = true;
    } else if (inc !== null && cur === null) {
      hasNewField = true;
    }
  }

  if (anyLess) return false;
  return anyGreater || hasNewField;
}

/**
 * Collapses duplicate / out-of-order frames belonging to the same logical turn
 * and returns credible `thread_cumulative` snapshots ordered by logical turn.
 */
export function canonicalizeThreadCumulativeSnapshots(
  snapshots: readonly UsageSnapshotFrame[],
): UsageSnapshotFrame[] {
  const buckets = new Map<string, { order: number; firstArrival: number; snapshot: UsageSnapshotFrame }>();

  snapshots.forEach((raw, idx) => {
    if (raw.scope !== "thread_cumulative" || raw.accuracy === "estimated") return;
    const vendorTurnId = nonEmptyId(raw.vendorTurnId);
    const hasLogicalIdx = typeof raw.logicalTurnIndex === "number" && Number.isFinite(raw.logicalTurnIndex);
    const key = vendorTurnId
      ? `vendor:${vendorTurnId}`
      : hasLogicalIdx
        ? `logical:${raw.logicalTurnIndex}`
        : "logical:1";
    const order = hasLogicalIdx ? Number(raw.logicalTurnIndex) : idx + 1;
    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, { order, firstArrival: idx, snapshot: raw });
    } else if (shouldAcceptLogicalTurnUpdate(existing.snapshot, raw)) {
      existing.snapshot = raw;
    }
  });

  return [...buckets.values()]
    .sort((a, b) => a.order - b.order || a.snapshot.seq - b.snapshot.seq || a.firstArrival - b.firstArrival)
    .map((entry) => entry.snapshot);
}

function effectiveComponentsTotal(vec: CumulativeVector, backend: BackendId): number {
  return normalizeUsageRow({
    backend,
    input_tokens: vec.input_tokens ?? 0,
    output_tokens: vec.output_tokens ?? 0,
    reasoning_tokens: vec.reasoning_tokens ?? 0,
    cache_read_tokens: vec.cache_read_tokens ?? 0,
    cache_write_tokens: vec.cache_write_tokens ?? 0,
    total_tokens: null,
  }).effective_total_tokens;
}

function effectiveCumulativeTotal(vec: CumulativeVector, backend: BackendId): number {
  const fromComponents = effectiveComponentsTotal(vec, backend);
  const rawTotal =
    vec.total_tokens !== null && Number.isFinite(vec.total_tokens) ? Math.max(0, vec.total_tokens) : 0;
  return Math.max(rawTotal, fromComponents);
}

function mergeNonNullBaseline(prev: CumulativeVector, curr: CumulativeVector): CumulativeVector {
  return {
    input_tokens: curr.input_tokens !== null ? curr.input_tokens : prev.input_tokens,
    output_tokens: curr.output_tokens !== null ? curr.output_tokens : prev.output_tokens,
    reasoning_tokens: curr.reasoning_tokens !== null ? curr.reasoning_tokens : prev.reasoning_tokens,
    cache_read_tokens: curr.cache_read_tokens !== null ? curr.cache_read_tokens : prev.cache_read_tokens,
    cache_write_tokens: curr.cache_write_tokens !== null ? curr.cache_write_tokens : prev.cache_write_tokens,
    total_tokens: curr.total_tokens !== null ? curr.total_tokens : prev.total_tokens,
    cost_usd: curr.cost_usd !== null ? curr.cost_usd : prev.cost_usd,
  };
}

/**
 * Vector-differences a credible `thread_cumulative` snapshot against the previous
 * baseline on the same scope + session. If any comparable counter decreases on a
 * confirmed logical turn, the entire vector resets cleanly to the current frame.
 * When components transition from missing (`null`) to available after a total-only
 * or partial baseline, the net increment is bounded by the cumulative total delta
 * so prior billed totals are never double-counted.
 */
export function diffCumulativeStep(
  prev: CumulativeVector | null,
  curr: UsageSnapshotFrame,
  sessionId: string | null = null,
  backend: BackendId = curr.backend ?? "codex",
): SnapshotDiffStep {
  const currVec = vectorFromSnapshot(curr);

  if (!prev) {
    const deltaComponents = {
      input_tokens: nonNeg(currVec.input_tokens),
      output_tokens: nonNeg(currVec.output_tokens),
      reasoning_tokens: nonNeg(currVec.reasoning_tokens),
      cache_read_tokens: nonNeg(currVec.cache_read_tokens),
      cache_write_tokens: nonNeg(currVec.cache_write_tokens),
    };
    const norm = normalizeUsageRow({
      backend,
      ...deltaComponents,
      total_tokens: currVec.total_tokens,
    });
    return {
      snapshot: curr,
      sessionId,
      reason: "new_session_or_no_baseline",
      unattributedTotalOnly: !norm.breakdown_available && norm.effective_total_tokens > 0,
      delta: {
        ...deltaComponents,
        total_tokens: currVec.total_tokens,
        effective_total_tokens: norm.effective_total_tokens,
        cost_usd: currVec.cost_usd,
      },
      nextBaseline: currVec,
    };
  }

  let comparableCount = 0;
  let decreased = false;
  for (const key of COMPONENT_KEYS) {
    const p = prev[key];
    const c = currVec[key];
    if (p !== null && c !== null) {
      comparableCount += 1;
      if (c < p) {
        decreased = true;
        break;
      }
    }
  }
  const prevEffectiveTotal = effectiveCumulativeTotal(prev, backend);
  const currEffectiveTotal = effectiveCumulativeTotal(currVec, backend);
  const canJudgeTotalReset =
    currVec.total_tokens !== null ||
    (currVec.input_tokens !== null && currVec.output_tokens !== null);
  if (
    !decreased &&
    comparableCount === 0 &&
    canJudgeTotalReset &&
    prevEffectiveTotal > 0 &&
    currEffectiveTotal < prevEffectiveTotal
  ) {
    decreased = true;
  }

  if (decreased) {
    const deltaComponents = {
      input_tokens: nonNeg(currVec.input_tokens),
      output_tokens: nonNeg(currVec.output_tokens),
      reasoning_tokens: nonNeg(currVec.reasoning_tokens),
      cache_read_tokens: nonNeg(currVec.cache_read_tokens),
      cache_write_tokens: nonNeg(currVec.cache_write_tokens),
    };
    const norm = normalizeUsageRow({
      backend,
      ...deltaComponents,
      total_tokens: currVec.total_tokens,
    });
    return {
      snapshot: curr,
      sessionId,
      reason: "counter_reset",
      unattributedTotalOnly: !norm.breakdown_available && norm.effective_total_tokens > 0,
      delta: {
        ...deltaComponents,
        total_tokens: currVec.total_tokens,
        effective_total_tokens: norm.effective_total_tokens,
        cost_usd: currVec.cost_usd,
      },
      nextBaseline: currVec,
    };
  }

  const rawNextBaseline = mergeNonNullBaseline(prev, currVec);
  const nextEffectiveTotal = effectiveCumulativeTotal(rawNextBaseline, backend);
  const highWaterTotal = Math.max(
    rawNextBaseline.total_tokens ?? 0,
    currVec.total_tokens ?? 0,
    prevEffectiveTotal,
    nextEffectiveTotal,
  );
  const conservedTotal =
    rawNextBaseline.total_tokens !== null || currVec.total_tokens !== null || highWaterTotal > 0
      ? highWaterTotal
      : null;
  const nextBaseline: CumulativeVector = {
    ...rawNextBaseline,
    total_tokens: conservedTotal,
  };
  const deltaComponents = {
    input_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
  };
  const newlyKeys: Array<(typeof COMPONENT_KEYS)[number]> = [];

  for (const key of COMPONENT_KEYS) {
    const p = prev[key];
    const c = currVec[key];
    if (c !== null && p !== null) {
      deltaComponents[key] = c - p;
    } else if (c !== null) {
      deltaComponents[key] = c;
      newlyKeys.push(key);
    } else {
      deltaComponents[key] = 0;
    }
  }

  const prevTotalRef = Math.max(prev.total_tokens ?? 0, prevEffectiveTotal);
  const deltaTotal: number | null =
    currVec.total_tokens !== null ? Math.max(0, currVec.total_tokens - prevTotalRef) : null;

  let deltaCost: number | null = null;
  if (currVec.cost_usd !== null && prev.cost_usd !== null && currVec.cost_usd >= prev.cost_usd) {
    deltaCost = Number((currVec.cost_usd - prev.cost_usd).toFixed(8));
  } else if (currVec.cost_usd !== null) {
    deltaCost = currVec.cost_usd;
  }

  const currIsTotalOnly =
    !COMPONENT_KEYS.some((key) => currVec[key] !== null) && currVec.total_tokens !== null;
  if (currIsTotalOnly) {
    if (currEffectiveTotal > prevEffectiveTotal) {
      const effectiveDelta = currEffectiveTotal - prevEffectiveTotal;
      return {
        snapshot: curr,
        sessionId,
        reason: "cumulative_delta",
        unattributedTotalOnly: true,
        delta: {
          ...deltaComponents,
          total_tokens: deltaTotal,
          effective_total_tokens: effectiveDelta,
          cost_usd: deltaCost,
        },
        nextBaseline: {
          input_tokens: null,
          output_tokens: null,
          reasoning_tokens: null,
          cache_read_tokens: null,
          cache_write_tokens: null,
          total_tokens: currEffectiveTotal,
          cost_usd: nextBaseline.cost_usd,
        },
      };
    }

    // Total-only frame did not advance beyond previous cumulative baseline (<= prevEffectiveTotal):
    // emit zero delta and preserve existing per-component baseline.
    return {
      snapshot: curr,
      sessionId,
      reason: "cumulative_delta",
      unattributedTotalOnly: false,
      delta: {
        ...deltaComponents,
        total_tokens: 0,
        effective_total_tokens: 0,
        cost_usd: deltaCost,
      },
      nextBaseline,
    };
  }

  const netDeltaCap = Math.max(0, nextEffectiveTotal - prevEffectiveTotal);
  const prevComponentTotal = effectiveComponentsTotal(prev, backend);
  const nextComponentTotal = effectiveComponentsTotal(rawNextBaseline, backend);
  let unattributedTotalOnly = false;
  if (newlyKeys.length > 0 || prevEffectiveTotal > prevComponentTotal) {
    const isInclusive = INCLUSIVE_CACHE_SET.has(backend);

    if (comparableCount === 0) {
      // Previous baseline had no overlapping component breakdown (e.g. total-only or alternating subfields).
      // Charge strictly the merged high-water advance (nextEffectiveTotal - prevEffectiveTotal)
      // while retaining the merged baseline and conserved high-water total_tokens.
      for (const key of COMPONENT_KEYS) {
        deltaComponents[key] = 0;
      }
      const effectiveDelta = netDeltaCap;
      unattributedTotalOnly = effectiveDelta > 0;
      return {
        snapshot: curr,
        sessionId,
        reason: "cumulative_delta",
        unattributedTotalOnly,
        delta: {
          ...deltaComponents,
          total_tokens: effectiveDelta > 0 ? (deltaTotal ?? effectiveDelta) : deltaTotal,
          effective_total_tokens: effectiveDelta,
          cost_usd: deltaCost,
        },
        nextBaseline,
      };
    }

    // Some components were already tracked while others transitioned from null -> non-null
    // or a prior high-water total ceiling exceeded tracked component sum.
    const knownDeltaComponents = {
      input_tokens: prev.input_tokens !== null && currVec.input_tokens !== null ? currVec.input_tokens - prev.input_tokens : 0,
      output_tokens: prev.output_tokens !== null && currVec.output_tokens !== null ? currVec.output_tokens - prev.output_tokens : 0,
      reasoning_tokens: prev.reasoning_tokens !== null && currVec.reasoning_tokens !== null ? currVec.reasoning_tokens - prev.reasoning_tokens : 0,
      cache_read_tokens: prev.cache_read_tokens !== null && currVec.cache_read_tokens !== null ? currVec.cache_read_tokens - prev.cache_read_tokens : 0,
      cache_write_tokens: prev.cache_write_tokens !== null && currVec.cache_write_tokens !== null ? currVec.cache_write_tokens - prev.cache_write_tokens : 0,
    };
    const knownNorm = normalizeUsageRow({ backend, ...knownDeltaComponents });
    let remainingBudget = Math.max(0, netDeltaCap - knownNorm.effective_total_tokens);

    if (knownNorm.effective_total_tokens > netDeltaCap) {
      let knownBudget = netDeltaCap;
      for (const key of COMPONENT_KEYS) {
        if (newlyKeys.includes(key) || (key === "cache_read_tokens" && isInclusive)) {
          continue;
        }
        const allowed = Math.min(deltaComponents[key], knownBudget);
        deltaComponents[key] = allowed;
        knownBudget -= allowed;
      }
      if (!newlyKeys.includes("cache_read_tokens") && isInclusive) {
        deltaComponents.cache_read_tokens = Math.min(deltaComponents.cache_read_tokens, deltaComponents.input_tokens);
      }
      remainingBudget = 0;
    }

    for (const key of newlyKeys) {
      if (key === "cache_read_tokens" && isInclusive) {
        continue;
      }
      const allowed = Math.min(deltaComponents[key], remainingBudget);
      deltaComponents[key] = allowed;
      remainingBudget -= allowed;
    }

    if (newlyKeys.includes("cache_read_tokens") && isInclusive) {
      deltaComponents.cache_read_tokens = Math.min(deltaComponents.cache_read_tokens, deltaComponents.input_tokens);
    }
  }

  const stepNorm = normalizeUsageRow({
    backend,
    ...deltaComponents,
    total_tokens: deltaTotal,
  });

  if (
    stepNorm.effective_total_tokens < netDeltaCap &&
    currVec.total_tokens !== null &&
    nextEffectiveTotal > nextComponentTotal
  ) {
    return {
      snapshot: curr,
      sessionId,
      reason: "cumulative_delta",
      unattributedTotalOnly: netDeltaCap > 0,
      delta: {
        input_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        total_tokens: deltaTotal ?? netDeltaCap,
        effective_total_tokens: netDeltaCap,
        cost_usd: deltaCost,
      },
      nextBaseline,
    };
  }

  return {
    snapshot: curr,
    sessionId,
    reason: "cumulative_delta",
    unattributedTotalOnly,
    delta: {
      ...deltaComponents,
      total_tokens: deltaTotal,
      effective_total_tokens: stepNorm.effective_total_tokens,
      cost_usd: deltaCost,
    },
    nextBaseline,
  };
}

export function foldThreadCumulativeSnapshots(params: {
  snapshots: readonly UsageSnapshotFrame[];
  resolveSessionId: (snapshot: UsageSnapshotFrame) => string | null;
  loadBaseline: (sessionId: string) => CumulativeVector | null;
  backend?: BackendId;
}): CumulativeFoldResult {
  const canonical = canonicalizeThreadCumulativeSnapshots(params.snapshots);
  const activeBaselines = new Map<string, CumulativeVector | null>();
  const finalBaselineBySession = new Map<string, CumulativeVector>();
  const steps: SnapshotDiffStep[] = [];

  let inputSum = 0;
  let outputSum = 0;
  let reasoningSum = 0;
  let cacheReadSum = 0;
  let cacheWriteSum = 0;
  let sourceTotalSum: number | null = null;
  let effectiveTotalSum = 0;
  let costSum: number | null = null;
  let sawReset = false;
  let sawDelta = false;
  let hasUnattributedTransition = false;

  for (const snap of canonical) {
    const sid = params.resolveSessionId(snap);
    let prev: CumulativeVector | null = null;
    if (sid !== null) {
      if (activeBaselines.has(sid)) {
        prev = activeBaselines.get(sid) ?? null;
      } else {
        prev = params.loadBaseline(sid);
      }
    }
    const step = diffCumulativeStep(prev, snap, sid, params.backend ?? snap.backend ?? "codex");
    steps.push(step);
    if (sid !== null) {
      activeBaselines.set(sid, step.nextBaseline);
      finalBaselineBySession.set(sid, step.nextBaseline);
    }

    inputSum += step.delta.input_tokens;
    outputSum += step.delta.output_tokens;
    reasoningSum += step.delta.reasoning_tokens;
    cacheReadSum += step.delta.cache_read_tokens;
    cacheWriteSum += step.delta.cache_write_tokens;
    effectiveTotalSum += step.delta.effective_total_tokens;
    if (step.delta.total_tokens !== null) {
      sourceTotalSum = (sourceTotalSum ?? 0) + step.delta.total_tokens;
    }
    if (step.delta.cost_usd !== null) {
      costSum = Number(((costSum ?? 0) + step.delta.cost_usd).toFixed(8));
    }
    if (step.unattributedTotalOnly) hasUnattributedTransition = true;
    if (step.reason === "counter_reset") sawReset = true;
    else if (step.reason === "cumulative_delta") sawDelta = true;
  }

  const backend = params.backend ?? canonical[0]?.backend ?? "codex";
  const componentNorm = normalizeUsageRow({
    backend,
    input_tokens: inputSum,
    output_tokens: outputSum,
    reasoning_tokens: reasoningSum,
    cache_read_tokens: cacheReadSum,
    cache_write_tokens: cacheWriteSum,
    total_tokens: sourceTotalSum,
  });

  const keepComponents =
    !hasUnattributedTransition ||
    (inputSum + outputSum + reasoningSum + cacheReadSum + cacheWriteSum === 0);
  const breakdownAvailable = keepComponents ? componentNorm.breakdown_available : false;

  return {
    steps,
    totalDelta: {
      input_tokens: keepComponents ? inputSum : 0,
      output_tokens: keepComponents ? outputSum : 0,
      reasoning_tokens: keepComponents ? reasoningSum : 0,
      cache_read_tokens: keepComponents ? cacheReadSum : 0,
      cache_write_tokens: keepComponents ? cacheWriteSum : 0,
      source_total_tokens: sourceTotalSum,
      effective_total_tokens: keepComponents ? componentNorm.effective_total_tokens : effectiveTotalSum,
      breakdown_available: breakdownAvailable,
      cost_usd: costSum,
    },
    finalBaselineBySession,
    accountingMode: sawReset ? "cumulative_reset" : sawDelta ? "cumulative_delta" : "cumulative_initial",
  };
}

/**
 * Pure turn accounting settlement shared by DB finalization and tests.
 * Only `codex` + `headless_cli` + credible `thread_cumulative` snapshots enter
 * cross-turn differencing; all other backends and fallback estimates stay isolated.
 */
export function resolveTurnAccounting(params: {
  backend: BackendId;
  protocol: "headless_cli" | "app_server" | "acp";
  usage: {
    accuracy: UsageAccuracy;
    input_tokens: number;
    output_tokens: number;
    reasoning_tokens?: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
    total_tokens?: number;
    cost_usd?: number | null;
  };
  snapshots?: readonly UsageSnapshotFrame[] | null;
  sessionIdUsed?: string | null;
  sessionIdReturned?: string | null;
  loadBaseline: (sessionId: string) => CumulativeVector | null;
}): ResolvedTurnAccounting {
  const isCodexHeadless = params.backend === "codex" && params.protocol === "headless_cli";
  const canonicalSnapshots = isCodexHeadless
    ? canonicalizeThreadCumulativeSnapshots(params.snapshots ?? [])
    : [];

  if (canonicalSnapshots.length > 0) {
    const fold = foldThreadCumulativeSnapshots({
      snapshots: canonicalSnapshots,
      resolveSessionId: (snap) =>
        nonEmptyId(params.sessionIdReturned) ?? nonEmptyId(snap.threadId) ?? nonEmptyId(params.sessionIdUsed),
      loadBaseline: params.loadBaseline,
      backend: params.backend,
    });
    const d = fold.totalDelta;
    return {
      accounting_mode: fold.accountingMode,
      accuracy: "exact",
      input_tokens: d.input_tokens,
      output_tokens: d.output_tokens,
      reasoning_tokens: d.reasoning_tokens,
      cache_read_tokens: d.cache_read_tokens,
      cache_write_tokens: d.cache_write_tokens,
      total_tokens: d.effective_total_tokens,
      source_total_tokens: d.source_total_tokens,
      breakdown_available: d.breakdown_available,
      cost_usd: d.cost_usd !== null ? d.cost_usd : (params.usage.cost_usd ?? null),
      steps: fold.steps,
      settled_event_needed: true,
      diagnostic_missing_frame: false,
      diagnostic_estimated_usage: null,
    };
  }

  const usedSid = nonEmptyId(params.sessionIdUsed);
  const returnedSid = nonEmptyId(params.sessionIdReturned);
  const checkSid = returnedSid ?? usedSid;
  const hasPriorBaseline = checkSid !== null && params.loadBaseline(checkSid) !== null;
  if (
    isCodexHeadless &&
    params.usage.accuracy === "estimated" &&
    (hasPriorBaseline || usedSid !== null)
  ) {
    const estInput = nonNeg(params.usage.input_tokens);
    const estOutput = nonNeg(params.usage.output_tokens);
    const estTotal =
      typeof params.usage.total_tokens === "number" && Number.isFinite(params.usage.total_tokens)
        ? Math.max(0, params.usage.total_tokens)
        : estInput + estOutput;
    return {
      accounting_mode: "missing_frame_diagnostic",
      accuracy: "estimated",
      input_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 0,
      source_total_tokens: estTotal,
      breakdown_available: false,
      cost_usd: null,
      steps: [],
      settled_event_needed: false,
      diagnostic_missing_frame: true,
      diagnostic_estimated_usage: {
        input_tokens: estInput,
        output_tokens: estOutput,
        total_tokens: estTotal,
      },
    };
  }

  const input = nonNeg(params.usage.input_tokens);
  const output = nonNeg(params.usage.output_tokens);
  const reasoning = nonNeg(params.usage.reasoning_tokens);
  const cacheRead = nonNeg(params.usage.cache_read_tokens);
  const cacheWrite = nonNeg(params.usage.cache_write_tokens);
  const sourceTotal = optNonNeg(params.usage.total_tokens);
  const norm = normalizeUsageRow({
    backend: params.backend,
    input_tokens: input,
    output_tokens: output,
    reasoning_tokens: reasoning,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    total_tokens: sourceTotal,
  });

  return {
    accounting_mode: norm.breakdown_available ? "direct" : "total_only",
    accuracy: params.usage.accuracy,
    input_tokens: input,
    output_tokens: output,
    reasoning_tokens: reasoning,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    total_tokens: norm.effective_total_tokens,
    source_total_tokens: sourceTotal,
    breakdown_available: norm.breakdown_available,
    cost_usd: params.usage.cost_usd ?? null,
    steps: [],
    settled_event_needed: norm.effective_total_tokens > 0 || params.usage.accuracy !== "estimated",
    diagnostic_missing_frame: false,
    diagnostic_estimated_usage: null,
  };
}
