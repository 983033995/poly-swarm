import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DashboardSnapshot } from "../src/shared/types.js";
import type { NativeExecution, NativeHostOverview, NativeMessage, NativeSnapshot } from "../src/shared/native.js";
import { mergeNativeMessages } from "../src/ui/native_chat.js";
import { nextPollDelay, POLL_ACTIVE_WORKING_MS, POLL_ACTIVE_IDLE_MS } from "../src/ui/polling.js";
import { mergeNativeWindow, nativeBoardActivity, renderNativeDetail, runningNativeMembers, beginNativeAction, canManageNativeExecution, endNativeAction, hasNativeStopRequest, renderNativeExecutions, renderNativeOverview } from "../src/ui/native_view.js";

function execution(overrides: Partial<NativeExecution> = {}): NativeExecution {
  return {
    id: "exec-1", agent_id: "agent-1", parent_agent_id: "root", name: "Engineer",
    staff_id: null, origin: "delegated", host: "codex", state: "running", source: "host_hook",
    requested_model: "requested-model", actual_model: "actual-model", started_at: 1000, updated_at: 2000,
    ended_at: null,
    usage: { known_tokens: 1200, reported_tokens: 1200, inclusive_tokens: 4200, accuracy: "exact",
      credits: 3, reported_cost_usd: 0.125, reported_credits: 7 },
    tool_calls: 4, model_requests: 2,
    events: [{ agent_id: "agent-1", event_id: "evt-1", kind: "tool_completed", tool: "read_file",
      name: "<img src=x onerror=alert(1)>", status: "done", source: "host_hook", created_at: 1900,
      summary: "<script>alert(1)</script>" }],
    controls: [],
    ...overrides,
  };
}

function snapshot(native: NativeSnapshot, status = "active"): DashboardSnapshot {
  return { swarm: { status }, native } as unknown as DashboardSnapshot;
}

function nativeSnapshot(overrides: Partial<NativeSnapshot> = {}): NativeSnapshot {
  return {
    host: "codex", can_manage: true, observing: true,
    executions: [execution()],
    totals: { executions: 1, known_tokens: 1200, unknown_exec_count: 0, exact_exec_count: 1, reported_tokens: 1200 },
    truncated: false,
    ...overrides,
  };
}

describe("native execution workbench UI", () => {
  const message = (row_id: number, overrides: Partial<NativeMessage> = {}): NativeMessage => ({
    row_id, event_id: `event-${row_id}`, turn_id: "turn-1", kind: "reply", source: "self_report",
    created_at: 1000 + row_id, text: `reply-${row_id}`, ...overrides,
  });

  it("keeps replies pending until independently confirmed for WorkBuddy and Gemini App", () => {
    for (const host of ["workbuddy", "gemini-app"] as const) {
      for (const [state, label] of [["running", /执行结果待确认|Awaiting the task result/],
        ["failed", /本次执行失败|The task failed/], ["unconfirmed", /缺少宿主执行结果|not verified/]] as const) {
        const x = execution({ state, host, source: "self_report", events: [], message_count: 1 });
        const snap = snapshot(nativeSnapshot({ host, executions: [x] }), state === "running" ? "active" : "done");
        const html = renderNativeDetail(snap, x.id, true, false, { mode: "chat", page: { messages: [message(8)], next_before: null } });
        assert.match(html, label);
        assert.match(html, /reply-8/);
        assert.doesNotMatch(html, /native-state-completed/);
        assert.ok(!nativeBoardActivity(snap).some(entry => entry.category === "result"));
      }
    }
  });

  it("shows CLI-style safe conversation bubbles, source, related board post and per-turn trace in archives", () => {
    const x = execution({ state: "completed", message_count: 5 });
    x.events = [
      { ...x.events[0]!, turn_id: "turn-1", summary: undefined, tool: "read_code" },
      { ...x.events[0]!, turn_id: "turn-2", summary: undefined, tool: "other_activity", event_id: "evt-2" },
    ];
    const snap = snapshot(nativeSnapshot({ executions: [x] }), "done");
    const page = { next_before: 1, messages: [
      message(1, { source: "host_hook", text: "**answer** <img src=x>" }),
      message(2, { kind: "task", text: "check <script>" + "a".repeat(260) + "prompt-end" }),
      message(3, { kind: "final", text: "**answer** <img src=x>", trigger_seq: 31 }),
      message(4, { turn_id: "turn-2", kind: "follow_up", text: "additional evidence" }),
      message(5, { turn_id: "turn-2", text: "**answer** <img src=x>" }),
    ] };
    const chat = { mode: "chat" as const, page };
    const html = renderNativeDetail(snap, x.id, true, false, chat);
    assert.ok(html.indexOf("check &lt;script&gt;") < html.indexOf("<strong>answer</strong>"));
    assert.equal(html.match(/<strong>answer<\/strong>/g)?.length, 2);
    assert.equal(html.match(/data-native-turn=/g)?.length, 2);
    assert.match(html, /Codex Hook \+ (主 Agent 回报|host report)/);
    assert.match(html, /最终回复|Final reply/);
    assert.match(html, /data-message-id="1"/);
    assert.doesNotMatch(html, /data-message-id="3"|prompt-end|<img src=x>|<script>|native-stop|data-action="native-message"|read_code/);
    assert.match(html, /data-action="scroll-seq" data-seq="31"/);
    assert.match(html, /data-action="older-native-messages"/);
    assert.match(html, /data-mode="trace" data-turn="turn-1"/);
    assert.match(html, /additional evidence/);
    const expanded = renderNativeDetail(snap, x.id, true, false, chat,
      new Set(["native:exec-1:2", "native:exec-1:1", "native-activity:exec-1:turn-1"]));
    assert.match(expanded, /prompt-end/);
    assert.match(expanded, /read_code/);
    assert.doesNotMatch(expanded, /other_activity/);
    assert.equal(expanded.match(/<strong>answer<\/strong>/g)?.length, 1);
    const trace = renderNativeDetail(snap, x.id, true, false, { ...chat, mode: "trace", traceTurn: "turn-1" });
    assert.match(trace, /read_code/);
    assert.match(trace, /查看全部轮次|All turns/);
    assert.doesNotMatch(trace, /other_activity|additional evidence|<strong>answer/);
  });

  it("does not infer receipt or a reply turn from message order; refreshes linked turns without reloading text", () => {
    const x = execution();
    const snap = snapshot(nativeSnapshot({ executions: [x] }));
    const page = { next_before: null, messages: [
      message(1, { source: "workbench", event_id: "ctrl", turn_id: null, kind: "follow_up", text: "next question", control_state: "requested" }),
      message(2),
    ] };
    const render = () => renderNativeDetail(snap, x.id, false, false, { mode: "chat", page });
    const pending = render();
    assert.match(pending, /未关联轮次|no linked turn/);
    assert.match(pending, /未确认接收|awaiting host receipt/);
    assert.doesNotMatch(pending, /data-turn="ctrl"|本轮暂无可见回复|No visible reply/);
    x.controls = [{ id: "ctrl", state: "acknowledged", turn_id: "turn-1", kind: "message", created_at: 1001 }];
    const linked = render();
    assert.match(linked, /未确认已读|read status unknown/);
    assert.doesNotMatch(linked, /未关联轮次|no linked turn|没有本轮任务原文|No task text/);
    assert.equal(linked.match(/class="chat-turn"/g)?.length, 1);
  });

  it("labels summary-only history, missing text and failures separately, and gates automatic capture", () => {
    const x = execution();
    x.events = [{ ...x.events[0]!, source: "self_report", kind: "started", summary: "brief <script>" }];
    const snap = snapshot(nativeSnapshot({ executions: [x], capture_replies: false }));
    const legacy = renderNativeDetail(snap, x.id, false, false);
    assert.match(legacy, /不是对话原文|not verbatim/);
    assert.match(legacy, /brief &lt;script&gt;/);
    assert.doesNotMatch(legacy, /<script>|chat-prompt-bubble|chat-reply-card/);
    const failed = renderNativeDetail(snap, x.id, false, false, { mode: "chat", failed: true });
    assert.match(failed, /retry-native-messages/);
    assert.doesNotMatch(failed, /未记录会话原文|No conversation text/);
    const partial = renderNativeDetail(snap, x.id, false, false, { mode: "chat", page: { messages: [message(1)], next_before: null } });
    assert.match(partial, /没有本轮任务原文|No task text/);
    const panel = () => renderNativeExecutions(snap, { controls: true, overviewOnly: true });
    assert.match(panel(), /native-capture-toggle" aria-pressed="false"/);
    snap.native!.observing = false;
    assert.doesNotMatch(panel(), /native-capture-toggle/);
    snap.native!.observing = true;
    snap.native!.host = "antigravity";
    assert.doesNotMatch(panel(), /native-capture-toggle/);
  });

  it("merges only continuous conversation windows, retaining a usable cursor after a disjoint refresh", () => {
    const page = (start: number, next_before: number | null = start) => ({ messages: [message(start), message(start + 1)], next_before });
    const older = mergeNativeMessages(page(3), page(1, null), 3);
    const refreshed = mergeNativeMessages(older, page(4));
    assert.deepEqual(refreshed.messages.map((m) => m.row_id), [1, 2, 3, 4, 5]);
    assert.equal(refreshed.next_before, null);
    assert.deepEqual(mergeNativeMessages(refreshed, page(9)), page(9));
    assert.throws(() => mergeNativeMessages(page(3), page(2), 3), /cursor/);
    assert.throws(() => mergeNativeMessages(page(3), page(1), 4), /cursor/);
  });

  it("shows native activity, host source, usage precision, and escapes event text", () => {
    const html = renderNativeExecutions(snapshot(nativeSnapshot()), { controls: true });
    assert.match(html, /Host native agents|宿主原生 Agent/);
    assert.match(html, /Hook/);
    assert.match(html, /1\.2k tokens/i);
    assert.match(html, /7 self-reported credits|7 自报积分/);
    assert.match(html, /Self-reported cost|自报费用/);
    assert.match(html, /self-reported credits|自报积分/);
    assert.match(html, /inclusive reference|含子累计（对照）/i);
    assert.doesNotMatch(html, /includes children|含子 Agent/);
    assert.match(html, /Requested model|请求模型/);
    assert.match(html, /requested-model/);
    assert.match(html, /Actual model|实际模型/);
    assert.match(html, /actual-model/);
    assert.match(html, /Poly Swarm delegated|Poly Swarm 委派/);
    assert.match(html, /tool_completed|工具完成/);
    assert.match(html, /native-event-source/);
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, /&lt;script&gt;alert/);
    assert.match(html, /native-stop/);
    assert.match(html, /native-message/);
    assert.match(html, /id="native-message-exec-1"/);
  });

  it("does not expose controls for discovered, finished, historic, or unmanaged executions", () => {
    const discovered = execution({ origin: "observed" });
    const ordinary = snapshot(nativeSnapshot({ executions: [discovered] }));
    assert.equal(canManageNativeExecution(ordinary, discovered), false);
    assert.doesNotMatch(renderNativeExecutions(ordinary, { controls: true }), /native-stop/);

    const finished = execution({ state: "completed" });
    assert.equal(canManageNativeExecution(snapshot(nativeSnapshot({ executions: [finished] })), finished), false);
    assert.equal(canManageNativeExecution(snapshot(nativeSnapshot(), "done"), execution()), false);
    assert.equal(canManageNativeExecution(snapshot(nativeSnapshot({ can_manage: false }),), execution()), false);
    assert.equal(canManageNativeExecution(snapshot(nativeSnapshot()), execution(), true), false);
  });

  it("does not offer automatic observation for WorkBuddy or render a fake stop result", () => {
    const run = execution({ host: "workbuddy", controls: [] });
    const html = renderNativeExecutions(snapshot(nativeSnapshot({ host: "workbuddy", executions: [run] })), { controls: true });
    assert.doesNotMatch(html, /native-observe-toggle/);
    assert.match(html, /native-stop/);
    assert.match(html, /state-running/);
    assert.doesNotMatch(html, /已中止|Aborted/);
  });

  it("shows Gemini App as a native seat without advertising observation or reply capture", () => {
    const child = execution({ host: "gemini-app", source: "self_report", events: [], message_count: 0 });
    const snap = snapshot(nativeSnapshot({ host: "gemini-app", observing: true, capture_replies: true, executions: [child] }));
    const html = renderNativeExecutions(snap, { controls: true });
    assert.match(html, /Gemini App/);
    assert.match(html, /same-name|Engineer/);
    assert.doesNotMatch(html, /native-observe-toggle|native-capture-toggle/);
  });

  it("keeps accepted control receipts visible after terminal state without claiming delivery or offering another stop", () => {
    const stoppedRequest = { id: "ctrl-stop", kind: "stop" as const, state: "acknowledged" as const, created_at: 2100 };
    const stillRunning = execution({ controls: [stoppedRequest] });
    const runningHtml = renderNativeExecutions(snapshot(nativeSnapshot({ executions: [stillRunning] })), { controls: true });
    assert.match(runningHtml, /Received; outcome pending|已接收，执行结果待确认/);
    assert.doesNotMatch(runningHtml, /data-action="native-stop"/);

    const done = execution({ state: "completed", ended_at: 3000, controls: [stoppedRequest] });
    assert.equal(hasNativeStopRequest(done), true);
    assert.equal(canManageNativeExecution(snapshot(nativeSnapshot({ executions: [done] })), done), false);
    const html = renderNativeExecutions(snapshot(nativeSnapshot({ executions: [done] })), { controls: true });
    assert.match(html, /Received · Completed|已接收 · 已完成/);
    assert.doesNotMatch(html, /outcome pending|执行结果待确认/);
    assert.doesNotMatch(html, /Delivered|已送达/);
    assert.doesNotMatch(html, /data-action="native-stop"/);
  });

  it("projects only child activity, without fake chat sequences or messages, and settles cancelled stops", () => {
    const x = execution({ state: "cancelled", event_count: 4, ended_at: 2200, controls: [
      { id: "cancel", kind: "stop", state: "acknowledged", created_at: 2000 },
    ] });
    const base = { agent_id: "agent-1", source: "self_report" as const, created_at: 2000 };
    x.events = [
      { ...base, kind: "started", summary: "first brief", event_id: "a" },
      { ...base, source: "host_hook", kind: "tool_started", tool: "collaborationsend_message", event_id: "b" },
      { ...base, source: "host_hook", kind: "tool_completed", tool: "collaborationsend_message", event_id: "c" },
      { ...base, kind: "cancelled", summary: "cancelled by host", event_id: "d" },
    ];
    x.highlights = [x.events[0]!];
    const snap = snapshot(nativeSnapshot({ executions: [x, execution({ id: "empty", agent_id: null }), execution({ id: "parent", origin: "main" })] }), "done");
    assert.equal(runningNativeMembers(snap).length, 0);
    const items = nativeBoardActivity(snap);
    assert.deepEqual(items.map((i) => i.category), ["brief", "update", "alert"]);
    assert.match(items[0]!.text, /first brief/);
    assert.match(items[1]!.text, /1 .*send_message/);
    assert.match(items[2]!.text, /cancelled by host/);
    assert.ok(items.every((i) => i.sender === "native:exec-1" && !("seq" in i)));
    const html = renderNativeDetail(snap, x.id, true, false);
    assert.match(html, /4 \/ 4/);
    assert.match(html, /已接收 · 已取消|Received · Cancelled/);
    assert.doesNotMatch(html, /执行结果待确认|outcome pending|data-action="native-stop"/);
  });

  it("uses whole-run message counts, exact digits and partial coverage independently of the visible tail", () => {
    const child = execution({ message_calls: { count: 12, last_at: 1700 }, events: [] });
    const snap = snapshot(nativeSnapshot({ executions: [child], totals: {
      executions: 1, known_tokens: 219189, unknown_exec_count: 0, exact_exec_count: 0, reported_tokens: null,
    } }));
    const messages = nativeBoardActivity(snap).filter((row) => row.category === "update");
    assert.equal(messages.length, 1);
    assert.equal(messages[0]!.created_at, 1700);
    assert.match(messages[0]!.text, /12 .*send_message/);
    const html = renderNativeExecutions(snap, { overviewOnly: true });
    assert.match(html, /219,189 tokens.*(部分|partial)/);
    assert.match(html, /2 (?:次请求|requests).*4 (?:次工具调用|tool calls)/);
    assert.doesNotMatch(renderNativeDetail(snap, child.id, true, false), /0 \/ 0/);
  });

  it("keeps expanded detail across overlapping tail refreshes without crossing wave or cursor gaps", () => {
    const event = (i: number) => ({ ...execution().events[0]!, row_id: i, event_id: `e${i}` });
    const view = (id: string, start: number) => {
      const snap = snapshot(nativeSnapshot({ executions: [execution({ next_before: start, event_count: start + 1,
        events: [event(start), event(start + 1)] })] }));
      snap.swarm!.id = id;
      return snap;
    };
    const tail = view("wave", 3);
    const expanded = mergeNativeWindow(tail, undefined, { id: "exec-1", before: 3, page: { events: [event(1), event(2)], next_before: null } });
    const refreshed = mergeNativeWindow(view("wave", 4), expanded);
    assert.deepEqual(refreshed.native!.executions[0]!.events.map((e) => e.row_id), [1, 2, 3, 4, 5]);
    assert.equal(refreshed.native!.executions[0]!.next_before, null);
    assert.equal(mergeNativeWindow(view("other", 3), expanded).native!.executions[0]!.events.length, 2);
    assert.equal(mergeNativeWindow(view("wave", 10), expanded).native!.executions[0]!.next_before, 10);
    assert.equal(tail.native!.executions[0]!.events.length, 2);
  });

  it("renders separate host usage with unknown values and external usage", () => {
    const overview: NativeHostOverview[] = [
      { host: "codex", status: "ok", executions: 2, known_tokens: 5000, unknown_exec_count: 1,
        exact_exec_count: 1, reported_tokens: 6000, external_tokens: 1200, external_estimated_turns: 1, external_turns: 2 },
      { host: "workbuddy", status: "legacy", executions: 1, known_tokens: null, unknown_exec_count: 1,
        exact_exec_count: 0, reported_tokens: null, external_tokens: null, external_estimated_turns: 0, external_turns: 0 },
      { host: "antigravity", status: "unavailable", executions: 0, known_tokens: null, unknown_exec_count: 0,
        exact_exec_count: 0, reported_tokens: null, external_tokens: null, external_estimated_turns: 0, external_turns: 0 },
    ];
    overview.push({ ...overview[0]!, host: "gemini-app" });
    const html = renderNativeOverview({ native_overview: overview } as unknown as DashboardSnapshot);
    assert.match(html, /Gemini App/);
    assert.match(html, /Cross-host agent usage|跨宿主/);
    assert.match(html, /legacy|旧版数据/);
    assert.match(html, /Unavailable|不可用/);
    assert.match(html, /1\.2k tokens/i);
    assert.match(html, /usage unknown|用量未知/);
    assert.match(html, /External|外部/);
    assert.match(html, /not zero|不按零计/);
    assert.match(html, /estimated turns|估算轮次/);
    assert.match(html, /known tokens|已知 tokens/);
  });

  it("uses fast refresh for active child runs but does not count the parent tool log", () => {
    const parent = execution({ name: "root-log", origin: "main" });
    const snap = { ...snapshot(nativeSnapshot({ executions: [parent, execution()] })), workers: [] };
    const options = { surface: "workbench" as const, hidden: false };
    assert.equal(nextPollDelay(snap, options), POLL_ACTIVE_WORKING_MS);
    const card = renderNativeExecutions(snap, { compact: true });
    assert.match(card, /Engineer/);
    assert.doesNotMatch(card, /root-log/);
    snap.native!.executions = [parent];
    assert.equal(nextPollDelay(snap, options), POLL_ACTIVE_IDLE_MS);
  });

  it("rejects duplicate in-flight actions for the same execution", () => {
    assert.equal(beginNativeAction("wave-1:exec-1"), true);
    assert.equal(beginNativeAction("wave-1:exec-1"), false);
    endNativeAction("wave-1:exec-1");
    assert.equal(beginNativeAction("wave-1:exec-1"), true);
    endNativeAction("wave-1:exec-1");
  });

  it("keeps observation available for an empty active wave and hides it when unmanaged", () => {
    const active = nativeSnapshot({ executions: [], totals: { executions: 0, known_tokens: null, unknown_exec_count: 0,
      exact_exec_count: 0, reported_tokens: null } });
    const html = renderNativeExecutions(snapshot(active), { controls: true });
    assert.match(html, /native-observe-toggle/);
    assert.match(html, /Waiting for native agent events|等待宿主原生 Agent/);
    const unmanaged = renderNativeExecutions(snapshot({ ...active, can_manage: false }), { controls: true });
    assert.match(unmanaged, /Waiting for native agent events|等待宿主原生 Agent/);
    assert.doesNotMatch(unmanaged, /native-observe-toggle/);
  });
});
