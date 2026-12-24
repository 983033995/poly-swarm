import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { NativeEvent, NativeExecution, NativeSnapshot, NativeUsage } from "../src/shared/native.js";
import { NATIVE_EDGE_ID_PREFIX, NATIVE_NODE_ID_PREFIX, withNativeGraph } from "../src/shared/native_graph.js";
import type { DispatchGraph } from "../src/shared/types.js";
import { layoutDispatchGraph, projectDispatchReplay, renderDispatchGraphSvg } from "../src/ui/graph_view.js";
import { formatNativeEventText, nativeEventLabel, renderFlowTimeline, selectTimelineEvents } from "../src/ui/flow_timeline.js";
import { getPreferences, hydratePreferences } from "../src/ui/i18n.js";

const usage: NativeUsage = {
  known_tokens: null,
  reported_tokens: null,
  inclusive_tokens: null,
  accuracy: "unknown",
};

function nativeEvent(
  eventId: string,
  kind: NativeEvent["kind"],
  createdAt: number,
  details: Partial<NativeEvent> & { row_id?: number } = {},
): NativeEvent & { row_id?: number } {
  return {
    agent_id: "agent",
    event_id: eventId,
    kind,
    source: "host_hook",
    created_at: createdAt,
    ...details,
  };
}

function nativeExecution(
  id: string,
  agentId: string | null,
  parentAgentId: string | null,
  overrides: Partial<NativeExecution> = {},
): NativeExecution {
  return {
    id,
    agent_id: agentId,
    parent_agent_id: parentAgentId,
    name: "same-name",
    staff_id: null,
    origin: "delegated",
    host: "codex",
    state: "running",
    source: "host_hook",
    requested_model: "gpt-test",
    actual_model: "gpt-test",
    started_at: 100,
    updated_at: 100,
    ended_at: null,
    usage,
    tool_calls: 0,
    model_requests: 0,
    events: [],
    controls: [],
    ...overrides,
  };
}

function snapshot(executions: NativeExecution[]): NativeSnapshot {
  return {
    host: "codex",
    can_manage: false,
    observing: true,
    executions,
    totals: { executions: executions.length, known_tokens: null, unknown_exec_count: executions.length, exact_exec_count: 0, reported_tokens: null },
    truncated: false,
  };
}

it("does not treat a reply as a confirmed result for WorkBuddy or Gemini App", () => {
  for (const host of ["workbuddy", "gemini-app"] as const) {
    const x = nativeExecution("mail", "child", null, { host, state: "failed", source: "self_report", events: [
      nativeEvent("reply", "progress", 10, { status: "awaiting_host", source: "self_report" }),
      nativeEvent("result", "completed", 20, { status: "host_completed", source: "self_report" }),
      nativeEvent("correction", "failed", 30, { source: "self_report" }),
    ] });
    const graph = withNativeGraph({ ...baseGraph(), timeline: [] }, { ...snapshot([x]), host });
    assert.deepEqual([1, 2, 3].map(n => projectDispatchReplay(graph, n).nodes.find(node => node.kind === "native")?.native_state),
      ["unconfirmed", "completed", "failed"]);
    assert.match(nativeEventLabel(graph.timeline[0]!), /执行结果待核实|outcome unverified/);
  }
});

it("labels Gemini App executions distinctly in the native graph", () => {
  const x = nativeExecution("gemini-child", "agent-g", null, { host: "gemini-app", name: "Gemini researcher" });
  const graph = withNativeGraph(baseGraph(), snapshot([x]));
  const node = graph.nodes.find((item) => item.id === `${NATIVE_NODE_ID_PREFIX}gemini-child`)!;
  const edge = graph.edges.find((item) => item.id === `${NATIVE_EDGE_ID_PREFIX}gemini-child`)!;
  assert.equal(node.label, "Gemini researcher · Gemini App");
  assert.match(String(edge.label), /Gemini App/);
});

function baseGraph(): DispatchGraph {
  return {
    swarm_id: "sw-native",
    title: "Native graph fixture",
    backfilled: false,
    nodes: [
      { id: "coordinator", label: "Coordinator", kind: "coordinator", layer: 0, is_planned_only: false, state: "active" },
      { id: "same-name", label: "@same-name", kind: "worker", layer: 1, is_planned_only: false, state: "working" },
    ],
    edges: [
      { id: "external-dispatch", from: "coordinator", to: "same-name", kind: "dispatch", mode: "actual", count: 1 },
    ],
    timeline: [
      { id: 1, swarm_id: "sw-native", from_node: "coordinator", to_node: "same-name", kind: "dispatch", seq: 1, turn_id: null, label: "assigned", meta_json: null, created_at: 50 },
    ],
    summary: {
      worker_count: 1,
      planned_only_count: 0,
      actual_edge_count: 1,
      planned_edge_count: 0,
      review_pass_count: 0,
      review_fail_count: 0,
      pending_review_count: 0,
      fallback_count: 0,
      merge_count: 0,
    },
    generated_at: 200,
  };
}

describe("native execution dispatch graph projection", () => {
  it("links exact native parents, keeps name collisions isolated, and roots missing parents at coordinator", () => {
    const executions = [
      nativeExecution("main", "main-agent", null, { origin: "main", name: "main", events: [nativeEvent("main-evt", "started", 1)] }),
      nativeExecution("parent", "agent-a", "main-agent", { events: [nativeEvent("p1", "started", 110), nativeEvent("p2", "progress", 120)] }),
      nativeExecution("child", "agent-b", "agent-a", { events: [nativeEvent("c1", "tool_completed", 130, { tool: "read_file" })] }),
      nativeExecution("orphan", "agent-c", "missing-agent", { events: [nativeEvent("o1", "failed", 140)] }),
      nativeExecution("cancelled", "agent-d", null, { state: "cancelled", events: [nativeEvent("d1", "cancelled", 150)] }),
      nativeExecution("quiet", "agent-e", null, { state: "reserved" }),
      nativeExecution("ambiguous-child", "agent-f", "duplicate-parent-agent"),
      nativeExecution("duplicate-parent-1", "duplicate-parent-agent", null),
      nativeExecution("duplicate-parent-2", "duplicate-parent-agent", null),
      nativeExecution("   ", "agent-empty", null),
    ];

    const graph = withNativeGraph(baseGraph(), snapshot(executions));
    const nativeNodes = graph.nodes.filter((node) => node.kind === "native");
    assert.equal(nativeNodes.length, 8, "main and empty-ID executions are omitted; eventless real seats remain visible");
    const parentId = `${NATIVE_NODE_ID_PREFIX}parent`;
    const childId = `${NATIVE_NODE_ID_PREFIX}child`;
    assert.notEqual(graph.nodes.find((node) => node.id === "same-name")?.id, parentId);
    assert.equal(graph.nodes.find((node) => node.id === parentId)?.label, "same-name · Codex");
    assert.equal(graph.nodes.find((node) => node.id === childId)?.layer, 2);
    assert.equal(graph.nodes.find((node) => node.id === `${NATIVE_NODE_ID_PREFIX}parent`)?.layer, 1);
    assert.equal(graph.nodes.find((node) => node.id === `${NATIVE_NODE_ID_PREFIX}cancelled`)?.state, "stopped");
    assert.equal(graph.nodes.find((node) => node.id === `${NATIVE_NODE_ID_PREFIX}cancelled`)?.native_state, "cancelled");
    assert.equal(graph.nodes.find((node) => node.id === `${NATIVE_NODE_ID_PREFIX}quiet`)?.state, "waiting");

    const nativeRoutes = graph.edges.filter((edge) => edge.id.startsWith(NATIVE_EDGE_ID_PREFIX)).map(({ from, to }) => [from, to]);
    assert.equal(nativeRoutes.length, 8);
    assert.ok(nativeRoutes.some(([from, to]) => from === parentId && to === childId));
    assert.ok(nativeRoutes.some(([from, to]) => from === "coordinator" && to === `${NATIVE_NODE_ID_PREFIX}orphan`));
    assert.ok(nativeRoutes.some(([from, to]) => from === "coordinator" && to === `${NATIVE_NODE_ID_PREFIX}ambiguous-child`), "ambiguous exact parent IDs fall back to coordinator");
    assert.equal(graph.timeline.filter((event) => event.native_kind).length, 5);
    const parentEvents = selectTimelineEvents(graph.timeline, { filter: "native", actor: parentId, milestones: false }).selected;
    assert.ok(parentEvents.length && parentEvents.every(({ event }) => event.to_node === parentId));
    assert.equal(graph.timeline.some((event) => event.native_execution_id === "main"), false);
    assert.equal(graph.summary.worker_count, 1, "native seats do not become schedulable workers");
  });

  it("keeps 36 host events on two delegation lines and replaces native projections idempotently", () => {
    const eventsFor = (agentId: string, base: number) => Array.from({ length: 18 }, (_, i) =>
      nativeEvent(`${agentId}-${i}`, i === 0 ? "started" : "tool_completed", 100 + i, { row_id: base + i + 1, tool: "read_file" }),
    );
    const input = snapshot([
      nativeExecution("one", "one-agent", null, { events: eventsFor("one-agent", 101) }),
      nativeExecution("two", "two-agent", null, { events: eventsFor("two-agent", 201) }),
    ]);
    const first = withNativeGraph(baseGraph(), input);
    const nativeTimeline = first.timeline.filter((event) => event.native_kind);
    const nativeEdges = first.edges.filter((edge) => edge.id.startsWith(NATIVE_EDGE_ID_PREFIX));
    assert.equal(nativeTimeline.length, 36);
    assert.match(nativeEventLabel(nativeTimeline[0]!), /same-name/);
    assert.match(nativeEventLabel({ ...nativeTimeline[0]!, native_source: "self_report" }), /主会话回报|Host report/);
    assert.equal(nativeEdges.length, 2);
    assert.equal(first.summary.native_count, 2);
    assert.equal(first.summary.actual_edge_count, 3);
    assert.deepEqual(nativeTimeline.slice(0, 2).map((event) => event.id), [-102, -202]);
    assert.equal(selectTimelineEvents(first.timeline, { filter: "native", actor: null, milestones: false }).selected.length, 36);

    const replay = projectDispatchReplay(first, first.timeline.length);
    const replayNativeEdges = replay.edges.filter((edge) => edge.id.startsWith(NATIVE_EDGE_ID_PREFIX));
    assert.equal(replayNativeEdges.length, 2);
    assert.deepEqual(replayNativeEdges.map((edge) => edge.count), [1, 1]);
    assert.equal(layoutDispatchGraph(first, "all").edges.length, 3, "two native links plus the existing external link");

    const second = withNativeGraph(first, input);
    assert.deepEqual(second.summary, first.summary);
    assert.deepEqual(second.nodes, first.nodes);
    assert.deepEqual(second.edges, first.edges);
    assert.deepEqual(second.timeline, first.timeline);

    const refreshed = withNativeGraph(first, snapshot([
      nativeExecution("one", "one-agent", null, { events: eventsFor("one-agent", 101).slice(0, 2) }),
    ]));
    assert.equal(refreshed.timeline.filter((event) => event.native_kind).length, 2, "a refreshed snapshot replaces stale native events");
    assert.deepEqual(refreshed.edges.filter((edge) => edge.id.startsWith(NATIVE_EDGE_ID_PREFIX)).map((edge) => edge.to), [`${NATIVE_NODE_ID_PREFIX}one`]);

    const withoutNative = withNativeGraph(first);
    assert.equal(withoutNative.nodes.some((node) => node.kind === "native"), false);
    assert.equal(withoutNative.edges.some((edge) => edge.id.startsWith(NATIVE_EDGE_ID_PREFIX)), false);
    assert.equal(withoutNative.timeline.some((event) => event.native_kind), false);
  });

  it("deduplicates repeated events, uses stable negative fallback IDs, and never copies summaries", () => {
    const duplicate = nativeEvent("same-event", "tool_started", 123, { tool: "<script>", summary: "private summary" });
    const input = snapshot([nativeExecution("fallback", "fallback-agent", null, {
      events: [duplicate, { ...duplicate }, { ...duplicate, source: "self_report" }],
    })]);
    const first = withNativeGraph(baseGraph(), input);
    const event = first.timeline.find((row) => row.native_kind === "tool_started")!;
    assert.equal(first.timeline.filter((row) => row.native_event_id === "same-event").length, 2, "same-source duplicates collapse, separate schema sources remain distinct");
    assert.ok(event.id < 0);
    assert.equal(first.timeline.some((row) => JSON.stringify(row).includes("private summary")), false);
    assert.equal(withNativeGraph(baseGraph(), input).timeline.find((row) => row.native_kind === "tool_started")?.id, event.id);

    const text = formatNativeEventText(duplicate);
    assert.match(text.zh, /开始工具调用/);
    assert.match(text.en, /Tool started/);
    const currentLanguageText = nativeEventLabel(event);
    assert.ok(currentLanguageText.includes("script"));
    assert.ok(currentLanguageText.includes("开始工具调用") || currentLanguageText.includes("Tool started"));
    const timelineSnapshot = { dispatch_graph: first, workers: [], staff_roster: [] };
    const timelineOptions = { filter: "native" as const, actor: null, milestones: false, replayCount: null, playing: false, highlightedId: null };
    const originalPreferences = getPreferences();
    let html = "";
    let englishHtml = "";
    try {
      hydratePreferences({ ...originalPreferences, language: "zh-CN" });
      html = renderFlowTimeline(timelineSnapshot, timelineOptions, true);
      hydratePreferences({ ...originalPreferences, language: "en" });
      englishHtml = renderFlowTimeline(timelineSnapshot, timelineOptions, true);
    } finally {
      hydratePreferences(originalPreferences);
    }
    assert.ok(html.includes("&lt;script&gt;"));
    assert.equal(html.includes("<script>"), false);
    assert.ok(html.includes('data-action="open-native-detail" data-native-id="fallback"'));
    assert.ok(html.includes("查看原生执行"));
    assert.ok(html.includes('data-filter="native"'));
    assert.ok(html.includes("原生 Agent"));
    assert.ok(englishHtml.includes("Native agents"));
    assert.ok(englishHtml.includes("View native run"));
    assert.ok(englishHtml.includes('data-filter="native"'));
    assert.deepEqual(selectTimelineEvents(first.timeline, { filter: "native", actor: null, milestones: false }).selected.map((item) => item.event.native_kind), ["tool_started", "tool_started"]);

    const svg = renderDispatchGraphSvg(first);
    assert.ok(svg.includes("native:fallback"));
    assert.ok(svg.includes("Native agent") || svg.includes("原生 Agent"));
  });

  it("routes failures and disconnects to risk filters and reveals native terminal state only during replay", () => {
    const input = snapshot([
      nativeExecution("complete", "complete-agent", null, {
        name: "complete", state: "completed",
        usage: { known_tokens: 500, reported_tokens: null, inclusive_tokens: null, accuracy: "exact" },
        events: [nativeEvent("start", "started", 110, { row_id: 10 }), nativeEvent("done", "completed", 120, { row_id: 11 })],
      }),
      nativeExecution("failure", "failure-agent", null, { events: [nativeEvent("fail", "failed", 130)] }),
      nativeExecution("disconnect", "disconnect-agent", null, { events: [nativeEvent("lost", "disconnected", 140)] }),
      nativeExecution("anon-id", "secret-agent-id", null, { name: "", events: [nativeEvent("anon-start", "started", 150)] }),
    ]);
    const graph = withNativeGraph(baseGraph(), input);
    const risk = selectTimelineEvents(graph.timeline, { filter: "alert", actor: null, milestones: false }).selected;
    assert.deepEqual(risk.map(({ event }) => event.native_kind), ["failed", "disconnected"]);
    assert.equal(selectTimelineEvents(graph.timeline, { filter: "native", actor: null, milestones: false }).selected.length, 5);

    const completedNode = graph.nodes.find((node) => node.id === `${NATIVE_NODE_ID_PREFIX}complete`)!;
    assert.equal(completedNode.label, "complete · Codex");
    assert.equal(completedNode.state, "completed");
    assert.equal(completedNode.total_tokens, 500);
    const unnamed = graph.nodes.find((node) => node.id === `${NATIVE_NODE_ID_PREFIX}anon-id`)!;
    assert.equal(unnamed.label, "Native agent · Codex");
    assert.equal(unnamed.label.includes("secret-agent-id"), false);
    assert.equal(formatNativeEventText(nativeEvent("anon", "started", 150, { agent_id: "secret-agent-id" })).en.includes("secret-agent-id"), false);

    const beforeAny = projectDispatchReplay(graph, 0).nodes.find((node) => node.id === completedNode.id)!;
    assert.equal(beforeAny.state, "planned");
    assert.equal(beforeAny.native_state, undefined);
    assert.equal(beforeAny.total_tokens, undefined);

    // The base graph has one earlier formal event, then native start and completion.
    const afterStart = projectDispatchReplay(graph, 2).nodes.find((node) => node.id === completedNode.id)!;
    assert.equal(afterStart.state, "running");
    assert.equal(afterStart.native_state, "running");
    assert.equal(afterStart.total_tokens, undefined);
    const afterCompletion = projectDispatchReplay(graph, 3).nodes.find((node) => node.id === completedNode.id)!;
    assert.equal(afterCompletion.state, "completed");
    assert.equal(afterCompletion.native_state, "completed");
    assert.equal(afterCompletion.total_tokens, undefined);
  });
});
