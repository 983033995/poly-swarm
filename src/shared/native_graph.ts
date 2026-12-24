import { isNativeMember, nativeHostLabel, type NativeEvent, type NativeExecution, type NativeSnapshot } from "./native.js";
import type { DispatchEdgeRecord, DispatchGraph, DispatchGraphNode } from "./types.js";

export const NATIVE_NODE_ID_PREFIX = "native:";
export const NATIVE_EDGE_ID_PREFIX = "native-dispatch:";

function nodeState(state: NativeExecution["state"]): DispatchGraphNode["state"] {
  switch (state) {
    case "reserved": return "waiting";
    case "running": return "running";
    case "completed": return "completed";
    case "failed": return "failed";
    default: return "stopped";
  }
}

function isNativeNode(node: DispatchGraphNode): boolean {
  return node.kind === "native" || node.id.startsWith(NATIVE_NODE_ID_PREFIX);
}

function isNativeEdge(edge: DispatchGraph["edges"][number]): boolean {
  return edge.id.startsWith(NATIVE_EDGE_ID_PREFIX);
}

function isNativeTimelineEvent(event: DispatchEdgeRecord): boolean {
  return event.native_event_id !== undefined || event.native_execution_id !== undefined;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareTimeline(a: DispatchEdgeRecord, b: DispatchEdgeRecord): number {
  const byTime = a.created_at - b.created_at;
  if (byTime !== 0) return byTime;
  if (a.id < 0 && b.id < 0) return Math.abs(a.id) - Math.abs(b.id);
  // Stable sort preserves the source order for positive and mixed-ID records.
  return 0;
}

function eventDedupKey(execution: NativeExecution, event: NativeEvent): string {
  if (event.event_id.trim()) return `${execution.id}\u0000${event.source}\u0000${event.event_id}`;
  return [execution.id, event.source, event.kind, event.agent_id, event.created_at, event.tool ?? "", event.model ?? ""].join("\u0000");
}

function fallbackTimelineId(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193) >>> 0;
  }
  // Keep fixtures and legacy snapshots in a negative range well above ordinary SQLite rowids.
  return -(0x40000000 + (hash % 0x3fffffff));
}

function chooseParent(
  execution: NativeExecution,
  candidatesByAgentId: Map<string, NativeExecution[]>,
): NativeExecution | null {
  const parentAgentId = execution.parent_agent_id?.trim();
  if (!parentAgentId) return null;
  const candidates = candidatesByAgentId.get(parentAgentId)?.filter((candidate) => candidate.id !== execution.id) ?? [];
  return candidates.length === 1 ? candidates[0]! : null;
}

function breakParentCycles(parentByExecutionId: Map<string, NativeExecution | null>): void {
  const settled = new Set<string>();
  for (const start of parentByExecutionId.keys()) {
    if (settled.has(start)) continue;
    const path: string[] = [];
    const indexById = new Map<string, number>();
    let cursor: string | null = start;
    while (cursor && !settled.has(cursor)) {
      const prior = indexById.get(cursor);
      if (prior !== undefined) {
        // Malformed/cross-wired parent identifiers must not make cyclic graph links.
        for (const id of path.slice(prior)) parentByExecutionId.set(id, null);
        break;
      }
      indexById.set(cursor, path.length);
      path.push(cursor);
      cursor = parentByExecutionId.get(cursor)?.id ?? null;
    }
    for (const id of path) settled.add(id);
  }
}

function makeNativeNode(execution: NativeExecution, layer: number): DispatchGraphNode {
  const id = `${NATIVE_NODE_ID_PREFIX}${execution.id}`;
  const name = execution.name.trim() || "Native agent";
  const tokens = execution.usage.known_tokens;
  return {
    id,
    label: `${name} · ${nativeHostLabel(execution.host)}`,
    kind: "native",
    layer,
    is_planned_only: false,
    model: execution.actual_model || execution.requested_model,
    state: nodeState(execution.state),
    ...(tokens !== null ? { total_tokens: tokens } : {}),
    native_execution_id: execution.id,
    native_host: execution.host,
    native_state: execution.state,
  };
}

interface NativeTimelineSource {
  execution: NativeExecution;
  event: NativeEvent;
  parentNodeId: string;
  nodeId: string;
  dedupKey: string;
}

function nativeTimeline(
  graph: DispatchGraph,
  executions: NativeExecution[],
  parentByExecutionId: Map<string, NativeExecution | null>,
): DispatchEdgeRecord[] {
  const seenEvents = new Set<string>();
  const sources: NativeTimelineSource[] = [];
  for (const execution of executions) {
    const nodeId = `${NATIVE_NODE_ID_PREFIX}${execution.id}`;
    const parent = parentByExecutionId.get(execution.id);
    const parentNodeId = parent ? `${NATIVE_NODE_ID_PREFIX}${parent.id}` : "coordinator";
    for (const event of execution.events) {
      const dedupKey = eventDedupKey(execution, event);
      if (seenEvents.has(dedupKey)) continue;
      seenEvents.add(dedupKey);
      sources.push({ execution, event, parentNodeId, nodeId, dedupKey });
    }
  }

  const usedIds = new Set(graph.timeline.map((event) => event.id));
  const explicitIds = new Map<NativeTimelineSource, number>();
  for (const source of sources) {
    const rowId = source.event.row_id;
    if (Number.isSafeInteger(rowId) && rowId! > 0) {
      const id = -rowId!;
      explicitIds.set(source, id);
      usedIds.add(id);
    }
  }

  const unresolved = sources.filter((source) => !explicitIds.has(source)).sort((a, b) => compareText(a.dedupKey, b.dedupKey));
  for (const source of unresolved) {
    let id = fallbackTimelineId(source.dedupKey);
    while (usedIds.has(id)) id = id <= -0x7fffffff ? -0x40000000 : id - 1;
    explicitIds.set(source, id);
    usedIds.add(id);
  }

  return sources.map((source) => {
    const { execution, event, parentNodeId, nodeId } = source;
    return {
      id: explicitIds.get(source)!,
      swarm_id: graph.swarm_id,
      from_node: parentNodeId,
      to_node: nodeId,
      kind: "dispatch" as const,
      seq: null,
      turn_id: event.turn_id ?? null,
      label: null,
      meta_json: null,
      created_at: event.created_at,
      native_event_id: event.event_id,
      native_execution_id: execution.id,
      native_host: execution.host,
      native_kind: event.kind,
      native_source: event.source,
      native_agent_id: event.agent_id,
      native_name: event.name || execution.name,
      ...(event.model ? { native_model: event.model } : {}),
      ...(event.tool ? { native_tool: event.tool } : {}),
      ...(event.status ? { native_status: event.status } : {}),
    };
  });
}

/**
 * Adds host-native child executions to the dispatch graph without making them
 * schedulable workers or treating their events as formal reviews/merges.
 * Reapplying the helper replaces the previous native projection.
 */
export function withNativeGraph(graph: DispatchGraph, native?: NativeSnapshot): DispatchGraph {
  const nodes = graph.nodes.filter((node) => !isNativeNode(node));
  const edges = graph.edges.filter((edge) => !isNativeEdge(edge));
  const timeline = graph.timeline.filter((event) => !isNativeTimelineEvent(event));
  const { native_count: previousNative, ...prior } = graph.summary;
  const summary = previousNative ? { ...prior, actual_edge_count: edges.filter((e) => e.mode === "actual").length } : prior;
  const cleanGraph = { ...graph, nodes, edges, timeline, summary };

  const executionsById = new Map<string, NativeExecution>();
  for (const execution of [...(native?.executions ?? [])]
    .filter((item) => isNativeMember(item) && item.id.trim())
    .sort((a, b) => a.started_at - b.started_at || compareText(a.id, b.id))) {
    if (!executionsById.has(execution.id)) executionsById.set(execution.id, execution);
  }
  const executions = [...executionsById.values()];
  if (executions.length === 0) return cleanGraph;

  const candidatesByAgentId = new Map<string, NativeExecution[]>();
  for (const execution of executions) {
    const agentId = execution.agent_id?.trim();
    if (!agentId) continue;
    const candidates = candidatesByAgentId.get(agentId) ?? [];
    candidates.push(execution);
    candidatesByAgentId.set(agentId, candidates);
  }

  const parentByExecutionId = new Map<string, NativeExecution | null>();
  for (const execution of executions) {
    parentByExecutionId.set(execution.id, chooseParent(execution, candidatesByAgentId));
  }
  breakParentCycles(parentByExecutionId);

  const layerByExecutionId = new Map<string, number>();
  const layerOf = (execution: NativeExecution): number => {
    const cached = layerByExecutionId.get(execution.id);
    if (cached !== undefined) return cached;
    const parent = parentByExecutionId.get(execution.id);
    const layer = parent ? layerOf(parent) + 1 : 1;
    layerByExecutionId.set(execution.id, layer);
    return layer;
  };

  const nativeNodes = executions.map((execution) => makeNativeNode(execution, layerOf(execution)));
  const nativeEdges = executions.map((execution) => {
    const parent = parentByExecutionId.get(execution.id);
    const from = parent ? `${NATIVE_NODE_ID_PREFIX}${parent.id}` : "coordinator";
    const to = `${NATIVE_NODE_ID_PREFIX}${execution.id}`;
    return {
      id: `${NATIVE_EDGE_ID_PREFIX}${execution.id}`,
      from,
      to,
      kind: "dispatch" as const,
      mode: "actual" as const,
      count: 1,
      label: `Native · ${nativeHostLabel(execution.host)}`,
      created_at: execution.started_at,
    };
  });
  const nativeEvents = nativeTimeline(cleanGraph, executions, parentByExecutionId);

  return {
    ...cleanGraph,
    summary: { ...summary, native_count: nativeNodes.length, actual_edge_count: summary.actual_edge_count + nativeEdges.length },
    nodes: [...nodes, ...nativeNodes],
    edges: [...edges, ...nativeEdges],
    timeline: [...timeline, ...nativeEvents].sort(compareTimeline),
  };
}
