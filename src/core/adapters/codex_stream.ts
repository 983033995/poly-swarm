import {
  extractTextContent,
  numVal,
  safeJsonParse,
  strVal,
  type NormalizedEvent,
  type StreamTurnTracker,
  type UsageSnapshotFrame,
} from "./base.js";
import { accumulateUsage, handleGenericJsonLine } from "./json_helpers.js";
import {
  foldThreadCumulativeSnapshots,
  nonEmptyId,
  shouldAcceptLogicalTurnUpdate,
} from "../usage_accounting.js";

interface CodexStreamState {
  activeTurnId?: string | null;
  logicalTurnIndex: number;
  hasTurnBoundarySinceCompleted: boolean;
  usedBoundaryWithoutVendorId: boolean;
  frameSeq: number;
  logicalTurns: Map<string, { order: number; snapshot: UsageSnapshotFrame }>;
  vendorTurnOrder: Map<string, number>;
}

const STREAM_STATES = new WeakMap<StreamTurnTracker, CodexStreamState>();

function getStreamState(tracker: StreamTurnTracker): CodexStreamState {
  let state = STREAM_STATES.get(tracker);
  if (!state) {
    state = {
      logicalTurnIndex: 0,
      hasTurnBoundarySinceCompleted: false,
      usedBoundaryWithoutVendorId: false,
      frameSeq: 0,
      logicalTurns: new Map(),
      vendorTurnOrder: new Map(),
    };
    STREAM_STATES.set(tracker, state);
  }
  return state;
}

function extractVendorTurnId(obj: Record<string, unknown>): string | null {
  const turnObj = obj.turn && typeof obj.turn === "object" && !Array.isArray(obj.turn)
    ? (obj.turn as Record<string, unknown>)
    : undefined;
  return nonEmptyId(strVal(obj.turn_id) ?? strVal(obj.turnId) ?? (turnObj ? strVal(turnObj.id) : null));
}

export function handleCodexStyleJsonLine(
  backend: "codex" | "trae",
  line: string,
  tracker: StreamTurnTracker,
  emit: (ev: NormalizedEvent) => void,
): void {
  const obj = safeJsonParse(line);
  if (!obj) {
    tracker.replyStart = undefined;
    tracker.finalReply = null;
    tracker.textParts.push(line);
    emit({ kind: "text", content: line });
    return;
  }

  const state = getStreamState(tracker);
  const type = (strVal(obj.type) ?? "").toLowerCase();
  const threadId = strVal(obj.thread_id) ?? strVal(obj.threadId);
  if (threadId && tracker.sessionId && threadId !== tracker.sessionId) {
    emit({ kind: "system", title: "Other thread", content: "Event excluded from current thread evidence." });
    return;
  }
  const vendorTurnId = extractVendorTurnId(obj);
  const otherTurn = state.activeTurnId && vendorTurnId && vendorTurnId !== state.activeTurnId;
  if (otherTurn && type !== "turn.started" && type !== "turn.completed") {
    emit({ kind: "system", title: "Other turn", content: "Event excluded from current turn evidence." });
    return;
  }
  // A previous turn's late completion is accounting only, even after our verdict was sealed.
  if (type !== "result" && type !== "final" && !(otherTurn && type === "turn.completed")) tracker.finalReply = null;

  if (backend === "codex" && type !== "turn.completed") {
    tracker.replyStart = undefined;
    tracker.finalReply = null;
  }
  if (type === "thread.started") {
    if (threadId) tracker.sessionId = threadId;
    const m = strVal(obj.model);
    if (m) tracker.actualModel = m;
    emit({ kind: "system", title: "thread.started", content: threadId ?? "started" });
    return;
  }

  if (type === "turn.started") {
    const m = strVal(obj.model);
    if (m) tracker.actualModel = m;
    state.logicalTurnIndex += 1;
    state.hasTurnBoundarySinceCompleted = true;
    state.usedBoundaryWithoutVendorId = false;
    state.activeTurnId = vendorTurnId;
    if (vendorTurnId && !state.vendorTurnOrder.has(vendorTurnId)) {
      state.vendorTurnOrder.set(vendorTurnId, state.logicalTurnIndex);
    }
    emit({ kind: "system", title: "turn.started", content: "turn started" });
    return;
  }

  if (type === "item.started" || type === "item.completed") {
    const item = (obj.item ?? {}) as Record<string, unknown>;
    const itemType = (strVal(item.type) ?? "").toLowerCase();

    if (itemType === "error") {
      const msg = strVal(item.message) ?? JSON.stringify(item);
      emit({ kind: "system", title: `${backend}.notice`, content: msg.slice(0, 1200) });
      return;
    }

    if (itemType === "reasoning") {
      const text = extractTextContent(item.text ?? item.summary);
      if (text) emit({ kind: "thought", title: "Reasoning", content: text });
      return;
    }

    if (itemType === "command_execution" || itemType === "mcp_tool_call" || itemType === "file_change") {
      if (itemType === "file_change") {
        tracker.hadFileChange = true;
      }
      if (type === "item.started") {
        tracker.toolCallsCount += 1;
        const label = strVal(item.command) ?? strVal(item.tool) ?? itemType;
        emit({
          kind: "tool_call",
          title: itemType,
          content: label.slice(0, 2000),
          meta: { callId: strVal(item.id) ?? strVal(item.call_id) ?? undefined },
        });
      } else {
        const out =
          strVal(item.aggregated_output) ??
          strVal(item.output) ??
          JSON.stringify(item.changes ?? item.result ?? item);
        emit({
          kind: "tool_result",
          title: itemType,
          content: out.slice(0, 2000),
          meta: {
            callId: strVal(item.id) ?? strVal(item.call_id) ?? undefined,
            status: strVal(item.status) ?? (itemType === "file_change" ? "completed" : undefined),
            exitCode: typeof item.exit_code === "number" ? item.exit_code : undefined,
          },
        });
      }
      return;
    }

    if (itemType === "agent_message") {
      const text = extractTextContent(item.text ?? item.content);
      if (text) {
        if (backend === "codex" && type === "item.completed" && (!item.phase || item.phase === "final_answer")) {
          tracker.replyStart = tracker.textParts.length;
        }
        tracker.textParts.push(text);
        emit({ kind: "text", content: text });
      }
      return;
    }
  }

  if (type === "turn.completed") {
    // A late usage snapshot is still accounted for, but must not finalize a
    // newer turn's message or change that turn's actual model.
    if (backend === "codex" && !otherTurn) {
      tracker.finalReply = tracker.replyStart == null ? null : tracker.textParts[tracker.replyStart] ?? null;
    }
    const m = strVal(obj.model);
    if (m && !otherTurn) tracker.actualModel = m;
    const frameThreadId = strVal(obj.thread_id) ?? strVal(obj.threadId) ?? strVal(obj.session_id);
    if (frameThreadId && !tracker.sessionId) {
      tracker.sessionId = frameThreadId;
    }

    const u = (obj.usage ?? {}) as Record<string, unknown>;
    const rawInput = numVal(u.input_tokens) ?? numVal(u.inputTokens);
    const rawCacheRead =
      numVal(u.cached_input_tokens) ?? numVal(u.cache_read_tokens) ?? numVal(u.cache_read_input_tokens);
    const rawCacheWrite = numVal(u.cache_write_tokens) ?? numVal(u.cache_creation_input_tokens);
    const rawOutput = numVal(u.output_tokens) ?? numVal(u.outputTokens);
    const rawReasoning = numVal(u.reasoning_tokens) ?? numVal(u.thinking_tokens);
    const rawTotal = numVal(u.total_tokens) ?? numVal(u.totalTokens);
    const rawCost = numVal(obj.cost_usd) ?? numVal(u.cost_usd);

    state.frameSeq += 1;
    const vendorSeq = numVal(obj.seq) ?? numVal(obj.frame_seq) ?? numVal(obj.sequence) ?? numVal(obj.event_seq);

    if (backend === "trae") {
      const input = rawInput ?? 0;
      const cacheRead = rawCacheRead ?? 0;
      const output = rawOutput ?? 0;
      tracker.usageSnapshots.push({
        scope: "turn_delta",
        backend: "trae",
        threadId: frameThreadId ?? tracker.sessionId ?? null,
        seq: state.frameSeq,
        vendorSeq,
        vendorTurnId,
        accuracy: "exact",
        input_tokens: rawInput,
        output_tokens: rawOutput,
        reasoning_tokens: rawReasoning,
        cache_read_tokens: rawCacheRead,
        cache_write_tokens: rawCacheWrite,
        total_tokens: rawTotal,
        cost_usd: rawCost,
      });
      tracker.usage = accumulateUsage(tracker.usage, {
        accuracy: "exact",
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cacheRead,
        total_tokens: input + output,
      });
      emit({
        kind: "usage",
        title: "TRAE Usage",
        content: `in=${input} cached=${cacheRead} out=${output}`,
        meta: tracker.usage as unknown as Record<string, unknown>,
      });
      return;
    }

    let order: number;
    let bucketKey: string;
    if (vendorTurnId) {
      const knownOrder = state.vendorTurnOrder.get(vendorTurnId);
      if (knownOrder !== undefined) {
        order = knownOrder;
      } else {
        if (state.hasTurnBoundarySinceCompleted && state.logicalTurnIndex > 0 && !state.usedBoundaryWithoutVendorId) {
          order = state.logicalTurnIndex;
        } else {
          state.logicalTurnIndex += 1;
          order = state.logicalTurnIndex;
        }
        state.vendorTurnOrder.set(vendorTurnId, order);
      }
      bucketKey = `vendor:${vendorTurnId}`;
    } else {
      if (state.logicalTurnIndex === 0) {
        state.logicalTurnIndex = 1;
      }
      order = state.logicalTurnIndex;
      state.usedBoundaryWithoutVendorId = true;
      bucketKey = `logical:${order}`;
    }
    state.hasTurnBoundarySinceCompleted = false;

    const frame: UsageSnapshotFrame = {
      scope: "thread_cumulative",
      backend: "codex",
      threadId: frameThreadId ?? tracker.sessionId ?? null,
      seq: state.frameSeq,
      vendorSeq,
      logicalTurnIndex: order,
      vendorTurnId,
      accuracy: "exact",
      input_tokens: rawInput,
      output_tokens: rawOutput,
      reasoning_tokens: rawReasoning,
      cache_read_tokens: rawCacheRead,
      cache_write_tokens: rawCacheWrite,
      total_tokens: rawTotal,
      cost_usd: rawCost,
    };

    const existing = state.logicalTurns.get(bucketKey);
    const accepted = shouldAcceptLogicalTurnUpdate(existing?.snapshot ?? null, frame);
    if (accepted) {
      state.logicalTurns.set(bucketKey, { order, snapshot: frame });
      const orderedSnapshots = [...state.logicalTurns.values()]
        .sort((a, b) => a.order - b.order || a.snapshot.seq - b.snapshot.seq)
        .map((entry) => entry.snapshot);
      tracker.usageSnapshots = orderedSnapshots;

      const folded = foldThreadCumulativeSnapshots({
        snapshots: orderedSnapshots,
        resolveSessionId: (s) => nonEmptyId(s.threadId) ?? nonEmptyId(tracker.sessionId) ?? "__in_process__",
        loadBaseline: () => null,
        backend: "codex",
      });
      const d = folded.totalDelta;
      tracker.usage = {
        accuracy: "exact",
        input_tokens: d.input_tokens,
        output_tokens: d.output_tokens,
        reasoning_tokens: d.reasoning_tokens,
        cache_read_tokens: d.cache_read_tokens,
        cache_write_tokens: d.cache_write_tokens,
        total_tokens: d.effective_total_tokens,
        cost_usd: d.cost_usd,
      };
    }

    emit({
      kind: "usage",
      title: "Codex Usage",
      content: `[thread_cumulative${accepted ? "" : " ignored_stale_or_duplicate"}] in=${rawInput ?? 0} cached=${rawCacheRead ?? 0} out=${rawOutput ?? 0}`,
      meta: {
        diagnostic: true,
        raw_vendor_frame: true,
        frame_scope: "thread_cumulative",
        accepted,
        seq: state.frameSeq,
        logical_turn_index: order,
        vendor_turn_id: vendorTurnId,
        thread_id: frame.threadId,
        input_tokens: rawInput,
        cache_read_tokens: rawCacheRead,
        output_tokens: rawOutput,
        reasoning_tokens: rawReasoning,
        cache_write_tokens: rawCacheWrite,
        total_tokens: rawTotal,
        cost_usd: rawCost,
      },
    });
    return;
  }

  if (type === "error" || type === "turn.failed") {
    const msg =
      strVal(obj.message) ??
      strVal((obj.error as Record<string, unknown> | undefined)?.message) ??
      line;
    tracker.lastErrorText = msg;
    tracker.hasFatalError = true;
    emit({ kind: "error", title: type, content: msg });
    return;
  }

  if (backend === "trae" && handleGenericJsonLine(line, tracker, emit)) return;
  emit({ kind: "raw", title: type || backend, content: line.slice(0, 1200) });
}
