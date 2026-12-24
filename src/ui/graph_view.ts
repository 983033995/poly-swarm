import type {
  DispatchGraph,
  DispatchGraphEdge,
  DispatchGraphNode,
  GraphEdgeKind,
} from "../shared/types.js";
import { NATIVE_EDGE_ID_PREFIX } from "../shared/native_graph.js";
import { nativeStateLabel } from "./native_view.js";
import { nativeHostLabel, requiresHostConfirmation, type NativeState } from "../shared/native.js";
import { getLanguage } from "./i18n.js";
import { esc } from "./markdown.js";
import { graphEdgeKindLabel, policyLayerShortLabel } from "./swarm_view_model.js";

export type GraphFilterMode = "all" | "actual" | "planned";
export type GraphDensityMode = "auto" | "card" | "pill";

export interface GraphEntryTag {
  id: string;
  label: string;
  detail?: string;
  tone?: "light" | "dark";
}

export interface PositionedGraphNode {
  node: DispatchGraphNode;
  x: number;
  y: number;
  w: number;
  h: number;
  colIndex: number;
  shape: "hub" | "card" | "pill" | "entry";
  portLeftX: number;
  portRightX: number;
}

export interface PositionedGraphEdge {
  edge: DispatchGraphEdge;
  path: string;
  labelX: number;
  labelY: number;
  markerId: string;
  strokeColor: string;
  isCrossLayer?: boolean;
  srcPort?: { x: number; y: number };
  dstPort?: { x: number; y: number };
}

export interface DispatchGraphLane {
  colIndex: number;
  x: number;
  w: number;
  layer: number;
  count: number;
  titleZh: string;
  titleEn: string;
}

export interface DispatchGraphLayout {
  width: number;
  height: number;
  nodes: PositionedGraphNode[];
  edges: PositionedGraphEdge[];
  lanes?: DispatchGraphLane[];
}

const CARD_W = 198;
const CARD_H = 84;
const PILL_W = 194;
const PILL_H = 36;
const HUB_BOX_W = 132;
const HUB_BOX_H = 114;
const HUB_PORT_RADIUS = 40;
const ENTRY_NODE_W = 112;
const ENTRY_NODE_H = 34;
const ENTRY_GAP = 66;
const COL_GAP = 88;
const CARD_ROW_GAP = 18;
const PILL_ROW_GAP = 12;
const PAD_X = 28;
const PAD_Y = 86;
const BUS_TRACK_STEP = 14;
const LANE_HEADER_CLEARANCE = 50;

const MESH_PALETTE: readonly string[] = [
  "#38bdf8",
  "#34d399",
  "#f59e0b",
  "#a78bfa",
  "#fb7185",
  "#2dd4bf",
  "#60a5fa",
  "#fb923c",
  "#f472b6",
  "#4ade80",
];

const MESH_BACKEND_COLORS: Record<string, string> = {
  codex: "#f59e0b",
  cursor: "#facc15",
  grok: "#34d399",
  agy: "#38bdf8",
  "claude-code": "#fb7185",
  codebuddy: "#2dd4bf",
  opencode: "#c084fc",
  qoder: "#94a3b8",
  trae: "#22d3ee",
  mock: "#60a5fa",
};

export const GRAPH_FIT_MIN_ZOOM = 0.55;
export const GRAPH_FIT_MAX_ZOOM = 1;

export interface GraphFitViewport {
  viewWidth: number;
  viewHeight: number;
  availWidth: number;
  availHeight: number;
  minZoom?: number;
  maxZoom?: number;
}

export function computeGraphFitZoom(input: GraphFitViewport): number {
  const minZoom = input.minZoom ?? GRAPH_FIT_MIN_ZOOM;
  const maxZoom = input.maxZoom ?? GRAPH_FIT_MAX_ZOOM;
  if (
    !Number.isFinite(input.viewWidth) ||
    !Number.isFinite(input.viewHeight) ||
    !Number.isFinite(input.availWidth) ||
    !Number.isFinite(input.availHeight) ||
    input.viewWidth <= 0 ||
    input.viewHeight <= 0 ||
    input.availWidth <= 0 ||
    input.availHeight <= 0
  ) {
    return 1;
  }
  const raw = Math.min(input.availWidth / input.viewWidth, input.availHeight / input.viewHeight);
  const clamped = Math.max(minZoom, Math.min(maxZoom, raw));
  return Number(clamped.toFixed(2));
}

function isMergeEventSuccessful(metaJson: string | null | undefined): boolean {
  if (!metaJson) return true;
  try {
    const parsed = JSON.parse(metaJson) as { ok?: boolean } | null;
    return parsed?.ok !== false;
  } catch {
    return true;
  }
}

export const graphEventKey = (from: string, to: string, kind: GraphEdgeKind) =>
  JSON.stringify([from, to, kind]);

export function projectDispatchReplay(graph: DispatchGraph, count: number): DispatchGraph {
  const shown = graph.timeline.slice(0, Math.max(0, count));
  const byRoute = new Map<string, { last: typeof graph.timeline[number]; count: number }>();
  const seen = new Set(["coordinator"]);
  const reviewByTarget = new Map<string, "pending" | "pass" | "fail">();
  const reviewByVerifier = new Map<string, "pending" | "pass" | "fail">();
  const mergedWorkers = new Set<string>();
  const nativeStateByNode = new Map<string, NativeState>();
  let hasSuccessfulMerge = false;

  for (const event of shown) {
    seen.add(event.from_node);
    seen.add(event.to_node);
    if (event.native_kind) {
      // Native execution emits many observations for one reserved seat. Replay
      // lights its single delegation edge without turning observations into edges.
      const key = graphEventKey(event.from_node, event.to_node, "dispatch");
      byRoute.set(key, { last: event, count: 1 });
      const prior = nativeStateByNode.get(event.to_node);
      const correction = Boolean(event.native_host && requiresHostConfirmation(event.native_host)) && prior === "completed" &&
        (event.native_kind === "failed" || event.native_kind === "cancelled");
      if (!correction && prior && ["completed", "cancelled", "failed"].includes(prior)) continue;
      if ((prior === "stopped" || prior === "disconnected") && !["completed", "cancelled", "failed", "stopped"].includes(event.native_kind)) continue;
      nativeStateByNode.set(event.to_node, event.native_host && requiresHostConfirmation(event.native_host) && event.native_kind === "progress" && event.native_status === "awaiting_host" ? "unconfirmed"
        : event.native_kind === "completed" ? "completed"
        : event.native_kind === "failed" ? "failed"
          : event.native_kind === "stopped" ? "stopped"
            : event.native_kind === "cancelled" ? "cancelled"
              : event.native_kind === "disconnected" ? "disconnected"
                : "running");
      continue;
    }
    const key = graphEventKey(event.from_node, event.to_node, event.kind);
    byRoute.set(key, { last: event, count: (byRoute.get(key)?.count ?? 0) + 1 });

    if (event.kind === "review") {
      if (!reviewByTarget.has(event.to_node)) reviewByTarget.set(event.to_node, "pending");
      if (!reviewByVerifier.has(event.from_node)) reviewByVerifier.set(event.from_node, "pending");
    } else if (event.kind === "review_pass") {
      reviewByTarget.set(event.to_node, "pass");
      reviewByVerifier.set(event.from_node, "pass");
    } else if (event.kind === "review_fail") {
      reviewByTarget.set(event.to_node, "fail");
      reviewByVerifier.set(event.from_node, "fail");
    } else if (event.kind === "merge" && isMergeEventSuccessful(event.meta_json)) {
      hasSuccessfulMerge = true;
      mergedWorkers.add(event.from_node);
    }
  }

  return {
    ...graph,
    timeline: shown,
    nodes: graph.nodes.map((node) => {
      if (node.kind === "repo") {
        return {
          ...node,
          state: hasSuccessfulMerge ? "merged" : "planned",
          review_status: null,
          turns: undefined,
          total_tokens: undefined,
        };
      }
      if (node.kind === "coordinator") {
        return {
          ...node,
          state: "active",
          review_status: null,
          turns: undefined,
          total_tokens: undefined,
        };
      }
      const reached = seen.has(node.id);
      if (node.kind === "native") {
        const nativeState = reached ? nativeStateByNode.get(node.id) : undefined;
        return {
          ...node,
          state: !reached ? "planned"
            : nativeState === "completed" ? "completed"
              : nativeState === "failed" ? "failed"
                : nativeState === "stopped" || nativeState === "cancelled" || nativeState === "disconnected" || nativeState === "unconfirmed" ? "stopped"
                  : "running",
          native_state: nativeState,
          turns: undefined,
          total_tokens: undefined,
          cost_usd: undefined,
        };
      }
      const reviewStatus = !reached
        ? null
        : node.role === "verifier"
          ? reviewByVerifier.get(node.id) ?? null
          : reviewByTarget.get(node.id) ?? null;
      return {
        ...node,
        state: !reached ? "planned" : mergedWorkers.has(node.id) ? "merged" : "active",
        review_status: reviewStatus,
        turns: undefined,
        total_tokens: undefined,
      };
    }),
    edges: graph.edges.flatMap((edge) => {
      if (edge.mode !== "actual") return [];
      const record = byRoute.get(graphEventKey(edge.from, edge.to, edge.kind));
      if (!record) return [];
      return [
        {
          ...edge,
          count: record.count,
          seq: record.last.seq ?? null,
          label: record.last.label ?? undefined,
          created_at: record.last.created_at,
          ...(edge.kind === "merge" ? { meta: { ok: isMergeEventSuccessful(record.last.meta_json) } } : {}),
        },
      ];
    }),
  };
}

function estimateTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code > 0x7f) width += 11;
    else if (ch === "M" || ch === "W" || ch === "@") width += 7.8;
    else if (ch === "i" || ch === "l" || ch === "." || ch === "-" || ch === ":") width += 3.8;
    else if (ch >= "A" && ch <= "Z") width += 7;
    else width += 6.1;
  }
  return Math.ceil(width);
}

function clampByWidth(text: string, maxPx: number): string {
  if (!text || maxPx <= 10) return "";
  if (estimateTextWidth(text) <= maxPx) return text;
  let out = "";
  for (const ch of text) {
    const candidate = `${out}${ch}…`;
    if (estimateTextWidth(candidate) > maxPx) {
      return out ? `${out}…` : "…";
    }
    out += ch;
  }
  return out;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function nodeInitials(node: DispatchGraphNode): string {
  const clean = node.label.replace(/^@+/, "").trim() || node.id;
  const first = clean.charAt(0);
  if (first.charCodeAt(0) > 0x7f) return first;
  const alphaNum = clean.replace(/[^a-zA-Z0-9]/g, "");
  return (alphaNum || clean).slice(0, 2).toUpperCase();
}

function memberAccentColor(node: DispatchGraphNode, workerIdx: number, backendCounts: Map<string, number>): string {
  if (node.kind === "coordinator") return "var(--accent-hi)";
  if (node.kind === "repo") return "var(--graph-mesh-ok)";
  if (node.kind === "user") return "var(--tx-1)";
  const backend = node.backend ?? "";
  if (backend && (backendCounts.get(backend) ?? 0) === 1 && Object.hasOwn(MESH_BACKEND_COLORS, backend)) {
    return MESH_BACKEND_COLORS[backend]!;
  }
  let hash = 0;
  for (let i = 0; i < node.id.length; i += 1) {
    hash = (hash * 31 + node.id.charCodeAt(i)) >>> 0;
  }
  return MESH_PALETTE[(hash + workerIdx) % MESH_PALETTE.length]!;
}

function edgeColorAndMarker(edge: DispatchGraphEdge): {
  stroke: string;
  markerId: string;
} {
  if (edge.mode === "planned") {
    return { stroke: "var(--tx-3)", markerId: "arrow-muted" };
  }
  switch (edge.kind) {
    case "merge":
      if (edge.meta?.ok === false) return { stroke: "var(--graph-mesh-err)", markerId: "arrow-err" };
      return { stroke: "var(--graph-mesh-ok)", markerId: "arrow-ok" };
    case "review_pass":
      return { stroke: "var(--graph-mesh-ok)", markerId: "arrow-ok" };
    case "review_fail":
      return { stroke: "var(--graph-mesh-err)", markerId: "arrow-err" };
    case "fallback":
    case "review":
      return { stroke: "var(--graph-mesh-warn)", markerId: "arrow-warn" };
    case "depends_on":
    case "reports_to":
      return { stroke: "var(--graph-mesh-violet)", markerId: "arrow-violet" };
    default:
      return { stroke: "var(--graph-mesh-cyan)", markerId: "arrow-info" };
  }
}

function nodeStatusColor(state: DispatchGraphNode["state"]): string {
  switch (state) {
    case "working":
    case "running":
    case "active":
      return "var(--graph-mesh-cyan)";
    case "waiting":
    case "completed":
    case "merged":
      return "var(--graph-mesh-ok)";
    case "error":
    case "failed":
      return "var(--graph-mesh-err)";
    case "stopped":
      return "var(--graph-mesh-warn)";
    default:
      return "var(--tx-3)";
  }
}

function deriveLaneTitle(layer: number, group: DispatchGraphNode[]): { titleZh: string; titleEn: string } {
  if (layer === 0 || group.some((n) => n.kind === "coordinator" || n.kind === "user")) {
    return { titleZh: "调度核心", titleEn: "ORCHESTRATE" };
  }
  if (group.length && group.every((n) => n.kind === "native")) {
    return { titleZh: "原生子 Agent", titleEn: "NATIVE AGENTS" };
  }
  if (layer === 1) {
    return { titleZh: "架构调研", titleEn: "ARCHITECT" };
  }
  if (layer === 2) {
    return { titleZh: "研发执行", titleEn: "EXECUTE" };
  }
  if (layer === 3) {
    return { titleZh: "独立审校", titleEn: "VERIFY" };
  }
  if (layer >= 4 || group.some((n) => n.kind === "repo")) {
    return { titleZh: "主干合流", titleEn: "MERGE" };
  }
  return { titleZh: "协同执行", titleEn: "COLLABORATE" };
}

function filterGraphElements(
  graph: DispatchGraph,
  filterMode: GraphFilterMode,
): { nodes: DispatchGraphNode[]; edges: DispatchGraphEdge[] } {
  const edges =
    filterMode === "all"
      ? graph.edges
      : graph.edges.filter((e) => e.mode === filterMode);

  if (filterMode === "all") {
    return { nodes: graph.nodes, edges };
  }

  const endpointIds = new Set<string>();
  for (const e of edges) {
    endpointIds.add(e.from);
    endpointIds.add(e.to);
  }

  const nodes = graph.nodes.filter((n) => {
    if (filterMode === "actual") return !n.is_planned_only;
    return n.is_planned_only || endpointIds.has(n.id);
  });

  return { nodes, edges };
}

interface PortEntry {
  edgeId: string;
  peerCenterY: number;
  y: number;
}

function assignPortPositions(
  node: PositionedGraphNode,
  entries: PortEntry[],
): Map<string, number> {
  const result = new Map<string, number>();
  if (entries.length === 0) return result;
  const centerY = node.shape === "hub" ? node.y + 42 : node.y + node.h / 2;
  if (entries.length === 1) {
    result.set(entries[0]!.edgeId, centerY);
    return result;
  }
  const sorted = [...entries].sort(
    (a, b) => a.peerCenterY - b.peerCenterY || a.edgeId.localeCompare(b.edgeId),
  );
  const marginY =
    node.shape === "hub"
      ? 22
      : node.shape === "pill" || node.shape === "entry"
        ? 9
        : 18;
  const minY = node.shape === "hub" ? centerY - marginY : node.y + marginY;
  const maxY = node.shape === "hub" ? centerY + marginY : node.y + node.h - marginY;
  const span = Math.max(0, maxY - minY);
  sorted.forEach((entry, index) => {
    const ratio = sorted.length > 1 ? index / (sorted.length - 1) : 0.5;
    result.set(entry.edgeId, minY + span * ratio);
  });
  return result;
}

export function layoutDispatchGraph(
  graph: DispatchGraph,
  filterMode: GraphFilterMode = "all",
  opts: { density?: GraphDensityMode; reserveEdges?: readonly DispatchGraphEdge[] } = {},
): DispatchGraphLayout {
  const { nodes: rawNodes, edges: rawEdges } = filterGraphElements(graph, filterMode);
  const density = opts.density ?? "auto";

  if (rawNodes.length === 0) {
    return {
      width: 360,
      height: 120,
      nodes: [],
      edges: [],
      lanes: [],
    };
  }

  const hasCoordinator = rawNodes.some((n) => n.kind === "coordinator");
  const entryUserNode = hasCoordinator ? rawNodes.find((n) => n.kind === "user") ?? null : null;
  const mainNodes = entryUserNode ? rawNodes.filter((n) => n.id !== entryUserNode.id) : rawNodes;

  const layers = [...new Set(mainNodes.map((n) => n.layer))].sort((a, b) => a - b);
  const byLayer = new Map<number, DispatchGraphNode[]>();
  for (const l of layers) byLayer.set(l, []);
  for (const n of mainNodes) {
    byLayer.get(n.layer)!.push(n);
  }

  const columnShapes = new Map<number, "hub" | "card" | "pill">();
  const columnWidths = new Map<number, number>();
  const columnHeights = new Map<number, number>();
  const columnGaps = new Map<number, number>();
  let maxColContentHeight = 120;

  for (const l of layers) {
    const group = byLayer.get(l)!;
    const isHubCol = group.length === 1 && (group[0]!.kind === "coordinator" || group[0]!.kind === "repo");
    const usePill =
      !isHubCol &&
      (density === "pill" || (density === "auto" && group.length >= 5));
    const shape: "hub" | "card" | "pill" = isHubCol ? "hub" : usePill ? "pill" : "card";
    const w = isHubCol ? HUB_BOX_W : usePill ? PILL_W : CARD_W;
    const h = isHubCol ? HUB_BOX_H : usePill ? PILL_H : CARD_H;
    const gap = usePill ? PILL_ROW_GAP : CARD_ROW_GAP;
    columnShapes.set(l, shape);
    columnWidths.set(l, w);
    columnGaps.set(l, gap);
    const colHeight = group.length * h + Math.max(0, group.length - 1) * gap;
    columnHeights.set(l, colHeight);
    if (colHeight > maxColContentHeight) maxColContentHeight = colHeight;
  }

  const entryOffset = entryUserNode ? ENTRY_NODE_W + ENTRY_GAP : 0;
  let totalHeight = Math.max(228, PAD_Y * 2 + maxColContentHeight);

  const posMap = new Map<string, PositionedGraphNode>();
  const positionedNodes: PositionedGraphNode[] = [];
  const lanes: DispatchGraphLane[] = [];

  let cursorX = PAD_X + entryOffset;
  layers.forEach((layerVal, colIdx) => {
    const group = byLayer.get(layerVal)!;
    const colW = columnWidths.get(layerVal)!;
    const shape = columnShapes.get(layerVal)!;
    const gap = columnGaps.get(layerVal)!;
    const colHeight = columnHeights.get(layerVal)!;
    // Organic subtle vertical stagger for adjacent small columns so mesh curves breathe
    const stagger =
      shape !== "hub" && group.length <= 2 && layers.length >= 3
        ? (colIdx % 2 === 1 ? -12 : 10)
        : 0;
    const startY = Math.max(PAD_Y, PAD_Y + (maxColContentHeight - colHeight) / 2 + stagger);
    const { titleZh, titleEn } = deriveLaneTitle(layerVal, group);

    lanes.push({
      colIndex: colIdx,
      x: cursorX,
      w: colW,
      layer: layerVal,
      count: group.length,
      titleZh,
      titleEn,
    });

    group.forEach((node, rowIdx) => {
      const isNodeHub = node.kind === "coordinator" || node.kind === "repo";
      const nw = isNodeHub ? HUB_BOX_W : shape === "pill" ? PILL_W : CARD_W;
      const nh = isNodeHub ? HUB_BOX_H : shape === "pill" ? PILL_H : CARD_H;
      const nodeShape: PositionedGraphNode["shape"] = isNodeHub ? "hub" : shape;
      const y = startY + rowIdx * (nh + gap);
      const cx = cursorX + nw / 2;
      const item: PositionedGraphNode = {
        node,
        x: cursorX,
        y,
        w: nw,
        h: nh,
        colIndex: colIdx,
        shape: nodeShape,
        portLeftX: isNodeHub ? cx - HUB_PORT_RADIUS : cursorX,
        portRightX: isNodeHub ? cx + HUB_PORT_RADIUS : cursorX + nw,
      };
      positionedNodes.push(item);
      posMap.set(node.id, item);
    });

    cursorX += colW + COL_GAP;
  });

  if (entryUserNode) {
    const coordPos = posMap.get("coordinator");
    const entryCenterY = coordPos ? coordPos.y + 42 : PAD_Y + maxColContentHeight / 2;
    const entryItem: PositionedGraphNode = {
      node: entryUserNode,
      x: PAD_X,
      y: entryCenterY - ENTRY_NODE_H / 2,
      w: ENTRY_NODE_W,
      h: ENTRY_NODE_H,
      colIndex: -1,
      shape: "entry",
      portLeftX: PAD_X,
      portRightX: PAD_X + ENTRY_NODE_W,
    };
    positionedNodes.unshift(entryItem);
    posMap.set(entryUserNode.id, entryItem);
  }

  let totalWidth = Math.max(420, cursorX - COL_GAP + PAD_X);
  const validEdges = rawEdges.filter((e) => posMap.has(e.from) && posMap.has(e.to));
  const reserveValidEdges = (opts.reserveEdges ?? [])
    .filter((e) => (filterMode === "all" || e.mode === filterMode) && posMap.has(e.from) && posMap.has(e.to));
  const busScanEdges = reserveValidEdges.length > validEdges.length ? reserveValidEdges : validEdges;

  const leftBuckets = new Map<string, PortEntry[]>();
  const rightBuckets = new Map<string, PortEntry[]>();
  for (const pn of positionedNodes) {
    leftBuckets.set(pn.node.id, []);
    rightBuckets.set(pn.node.id, []);
  }

  for (const edge of busScanEdges) {
    const src = posMap.get(edge.from)!;
    const dst = posMap.get(edge.to)!;
    if (src.node.id === dst.node.id) continue;
    const srcCenterY = src.shape === "hub" ? src.y + 42 : src.y + src.h / 2;
    const dstCenterY = dst.shape === "hub" ? dst.y + 42 : dst.y + dst.h / 2;
    if (src.colIndex === dst.colIndex) {
      rightBuckets.get(src.node.id)!.push({ edgeId: edge.id, peerCenterY: dstCenterY, y: srcCenterY });
      rightBuckets.get(dst.node.id)!.push({ edgeId: edge.id, peerCenterY: srcCenterY, y: dstCenterY });
    } else if (src.colIndex < dst.colIndex) {
      rightBuckets.get(src.node.id)!.push({ edgeId: edge.id, peerCenterY: dstCenterY, y: srcCenterY });
      leftBuckets.get(dst.node.id)!.push({ edgeId: edge.id, peerCenterY: srcCenterY, y: dstCenterY });
    } else {
      leftBuckets.get(src.node.id)!.push({ edgeId: edge.id, peerCenterY: dstCenterY, y: srcCenterY });
      rightBuckets.get(dst.node.id)!.push({ edgeId: edge.id, peerCenterY: srcCenterY, y: dstCenterY });
    }
  }

  const leftPortMap = new Map<string, Map<string, number>>();
  const rightPortMap = new Map<string, Map<string, number>>();
  for (const pn of positionedNodes) {
    leftPortMap.set(pn.node.id, assignPortPositions(pn, leftBuckets.get(pn.node.id)!));
    rightPortMap.set(pn.node.id, assignPortPositions(pn, rightBuckets.get(pn.node.id)!));
  }

  const pairTotals = new Map<string, number>();
  for (const e of validEdges) {
    const k = e.from <= e.to ? `${e.from}::${e.to}` : `${e.to}::${e.from}`;
    pairTotals.set(k, (pairTotals.get(k) ?? 0) + 1);
  }
  const pairSeen = new Map<string, number>();

  const canvasCenterY = PAD_Y + maxColContentHeight / 2;
  const crossRoutes = new Map<string, { side: "top" | "bottom"; trackIdx: number }>();
  let topTrackCount = 0;
  let bottomTrackCount = 0;

  for (const edge of busScanEdges) {
    const src = posMap.get(edge.from)!;
    const dst = posMap.get(edge.to)!;
    if (Math.abs(dst.colIndex - src.colIndex) <= 1) continue;

    const minCol = Math.min(src.colIndex, dst.colIndex);
    const maxCol = Math.max(src.colIndex, dst.colIndex);
    const forward = src.colIndex < dst.colIndex;
    const x1 = forward ? src.portRightX : src.portLeftX;
    const x2 = forward ? dst.portLeftX : dst.portRightX;
    const y1 =
      (forward ? rightPortMap.get(src.node.id)?.get(edge.id) : leftPortMap.get(src.node.id)?.get(edge.id)) ??
      src.y + src.h / 2;
    const y2 =
      (forward ? leftPortMap.get(dst.node.id)?.get(edge.id) : rightPortMap.get(dst.node.id)?.get(edge.id)) ??
      dst.y + dst.h / 2;

    let intersectsMiddle = false;
    for (const mid of positionedNodes) {
      if (mid.colIndex <= minCol || mid.colIndex >= maxCol) continue;
      const midCenterX = mid.x + mid.w / 2;
      const t = x2 !== x1 ? Math.max(0, Math.min(1, (midCenterX - x1) / (x2 - x1))) : 0.5;
      const lineY = y1 + (y2 - y1) * t;
      if (lineY >= mid.y - 12 && lineY <= mid.y + mid.h + 12) {
        intersectsMiddle = true;
        break;
      }
    }

    if (intersectsMiddle) {
      const side: "top" | "bottom" = (y1 + y2) / 2 <= canvasCenterY ? "top" : "bottom";
      const trackIdx = side === "top" ? topTrackCount++ : bottomTrackCount++;
      crossRoutes.set(edge.id, { side, trackIdx });
    }
  }

  let minNodeTop = Infinity;
  let maxNodeBottom = 0;
  for (const pn of positionedNodes) {
    if (pn.y < minNodeTop) minNodeTop = pn.y;
    if (pn.y + pn.h > maxNodeBottom) maxNodeBottom = pn.y + pn.h;
  }
  if (!Number.isFinite(minNodeTop)) minNodeTop = PAD_Y;

  const topBusClearance = topTrackCount > 0 ? 22 + (topTrackCount - 1) * BUS_TRACK_STEP + 14 : 0;
  const requiredTopY = LANE_HEADER_CLEARANCE + topBusClearance;
  const shiftY = Math.max(0, requiredTopY - minNodeTop);
  if (shiftY > 0) {
    for (const pn of positionedNodes) {
      pn.y += shiftY;
    }
    for (const map of [leftPortMap, rightPortMap]) {
      for (const edgeMap of map.values()) {
        for (const [edgeId, yVal] of edgeMap.entries()) {
          edgeMap.set(edgeId, yVal + shiftY);
        }
      }
    }
    minNodeTop += shiftY;
    maxNodeBottom += shiftY;
  }

  const bottomBusClearance = bottomTrackCount > 0 ? 22 + (bottomTrackCount - 1) * BUS_TRACK_STEP + 24 : 24;
  totalHeight = Math.max(totalHeight + shiftY, maxNodeBottom + bottomBusClearance + 16);

  const positionedEdges: PositionedGraphEdge[] = [];
  for (const edge of validEdges) {
    const src = posMap.get(edge.from)!;
    const dst = posMap.get(edge.to)!;

    const { stroke, markerId } = edgeColorAndMarker(edge);
    const pairKey = edge.from <= edge.to ? `${edge.from}::${edge.to}` : `${edge.to}::${edge.from}`;
    const totalForPair = pairTotals.get(pairKey) ?? 1;
    const idxForPair = pairSeen.get(pairKey) ?? 0;
    pairSeen.set(pairKey, idxForPair + 1);
    const spread =
      totalForPair > 1
        ? (idxForPair - (totalForPair - 1) / 2) * Math.min(18, 52 / totalForPair)
        : 0;

    let pathStr = "";
    let labelX = 0;
    let labelY = 0;
    let srcPort: { x: number; y: number } | undefined;
    let dstPort: { x: number; y: number } | undefined;
    let isCrossLayer = false;

    if (src.node.id === dst.node.id) {
      const sx = src.portRightX - 18;
      const sy = src.y + 4;
      const ex = src.portRightX;
      const ey = src.y + Math.min(24, src.h * 0.45);
      srcPort = { x: sx, y: sy };
      dstPort = { x: ex, y: ey };
      pathStr = `M ${sx} ${sy} C ${sx + 4} ${sy - 28}, ${ex + 30} ${ey - 24}, ${ex} ${ey}`;
      labelX = ex + 14;
      labelY = sy - 16;
      totalWidth = Math.max(totalWidth, labelX + PAD_X + 32);
    } else if (src.colIndex === dst.colIndex) {
      const xEdge = src.portRightX;
      const y1 = rightPortMap.get(src.node.id)?.get(edge.id) ?? src.y + src.h / 2;
      const y2 = rightPortMap.get(dst.node.id)?.get(edge.id) ?? dst.y + dst.h / 2;
      srcPort = { x: xEdge, y: y1 };
      dstPort = { x: xEdge, y: y2 };
      const bulge = 36 + Math.abs(spread);
      pathStr = `M ${xEdge} ${y1} C ${xEdge + bulge} ${y1}, ${xEdge + bulge} ${y2}, ${xEdge} ${y2}`;
      labelX = xEdge + bulge * 0.78;
      labelY = (y1 + y2) / 2;
      totalWidth = Math.max(totalWidth, labelX + PAD_X + 36);
    } else {
      const forward = src.colIndex < dst.colIndex;
      const x1 = forward ? src.portRightX : src.portLeftX;
      const x2 = forward ? dst.portLeftX : dst.portRightX;
      const y1 =
        (forward
          ? rightPortMap.get(src.node.id)?.get(edge.id)
          : leftPortMap.get(src.node.id)?.get(edge.id)) ?? src.y + src.h / 2;
      const y2 =
        (forward
          ? leftPortMap.get(dst.node.id)?.get(edge.id)
          : rightPortMap.get(dst.node.id)?.get(edge.id)) ?? dst.y + dst.h / 2;

      srcPort = { x: x1, y: y1 };
      dstPort = { x: x2, y: y2 };

      const crossInfo = crossRoutes.get(edge.id);
      if (crossInfo) {
        isCrossLayer = true;
        const dir = forward ? 1 : -1;
        const trackY =
          crossInfo.side === "top"
            ? minNodeTop - 22 - crossInfo.trackIdx * BUS_TRACK_STEP
            : maxNodeBottom + 22 + crossInfo.trackIdx * BUS_TRACK_STEP;
        const midX = (x1 + x2) / 2;
        const entryStub = Math.min(48, Math.max(26, Math.abs(x2 - x1) * 0.16));
        const exitStub = entryStub;
        const shoulderX1 = x1 + dir * entryStub;
        const shoulderX2 = x2 - dir * exitStub;
        pathStr =
          `M ${x1.toFixed(1)} ${y1.toFixed(1)} ` +
          `C ${shoulderX1.toFixed(1)} ${y1.toFixed(1)}, ${shoulderX1.toFixed(1)} ${trackY.toFixed(1)}, ${midX.toFixed(1)} ${trackY.toFixed(1)} ` +
          `C ${shoulderX2.toFixed(1)} ${trackY.toFixed(1)}, ${shoulderX2.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
        labelX = midX;
        labelY = trackY + (crossInfo.side === "top" ? -6 : 6);
      } else if (forward) {
        const dx = Math.max(34, (x2 - x1) * 0.48);
        const ctrlYOffset = spread * 0.45;
        pathStr = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${(y1 + ctrlYOffset).toFixed(1)}, ${(x2 - dx).toFixed(1)} ${(y2 + ctrlYOffset).toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
        labelX = (x1 + x2) / 2;
        labelY = (y1 + y2) / 2 + ctrlYOffset * 0.65 - 6;
      } else {
        const dx = Math.max(32, (x1 - x2) * 0.42);
        const arch = (y1 <= y2 ? -22 : 22) + spread;
        pathStr = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 - dx).toFixed(1)} ${(y1 + arch).toFixed(1)}, ${(x2 + dx).toFixed(1)} ${(y2 + arch).toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
        labelX = (x1 + x2) / 2;
        labelY = (y1 + y2) / 2 + arch * 0.68 - 5;
      }
    }

    positionedEdges.push({
      edge,
      path: pathStr,
      labelX,
      labelY,
      markerId,
      strokeColor: stroke,
      isCrossLayer,
      srcPort,
      dstPort,
    });
  }

  return {
    width: totalWidth,
    height: totalHeight,
    nodes: positionedNodes,
    edges: positionedEdges,
    lanes,
  };
}

function edgeTextBadge(edge: DispatchGraphEdge): string {
  const en = getLanguage() === "en";
  if (edge.id.startsWith(NATIVE_EDGE_ID_PREFIX)) {
    return en ? "Native agent" : "原生 Agent";
  }
  const kindLabel = edge.kind === "merge" && edge.meta?.ok === false
    ? en ? "merge blocked" : "合并受阻"
    : en ? edge.kind.replaceAll("_", " ") : graphEdgeKindLabel(edge.kind);
  const countSuffix = edge.count > 1 ? ` ×${edge.count}` : "";
  const prefix = edge.mode === "planned" && getLanguage() !== "en" ? "规划·" : "";
  return `${prefix}${kindLabel}${countSuffix}`;
}

function renderEqualizerBars(cx: number, cy: number, color: string, animated: boolean): string {
  const heights = [10, 20, 14, 22, 11];
  const barW = 3;
  const gap = 3;
  const startX = cx - ((heights.length * barW + (heights.length - 1) * gap) / 2);
  return heights
    .map((h, i) => {
      const bx = startX + i * (barW + gap);
      const by = cy - h / 2;
      const cls = animated ? `mesh-eq-bar is-bar-${i + 1}` : "mesh-eq-bar";
      return `<rect class="${cls}" x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW}" height="${h}" rx="1.5" fill="${color}" />`;
    })
    .join("");
}

export function renderDispatchGraphSvg(
  graph: DispatchGraph,
  opts: {
    filterMode?: GraphFilterMode;
    selectedNodeId?: string | null;
    selectedEdgeId?: string | null;
    activeEdgeIds?: ReadonlySet<string>;
    pulseNodeIds?: ReadonlySet<string>;
    zoom?: number;
    density?: GraphDensityMode;
    animated?: boolean;
    replaying?: boolean;
    baseBranch?: string | null;
    entryTags?: readonly GraphEntryTag[];
    workerActivities?: ReadonlyMap<string, string>;
    reserveEdges?: readonly DispatchGraphEdge[];
  } = {},
): string {
  const filterMode = opts.filterMode ?? "all";
  const en = getLanguage() === "en";
  const animated = opts.animated !== false;
  const layout = layoutDispatchGraph(graph, filterMode, { density: opts.density, reserveEdges: opts.reserveEdges });
  if (layout.nodes.length === 0) {
    return `<div class="graph-empty-state"><p class="graph-empty">${en ? "No nodes in this view." : "当前视图没有协同节点。"}</p><span class="graph-empty-sub">${en ? "Switch to Overlay or wait for worker dispatch." : "可切换「叠加」查看规划拓扑，或等待协调者派发成员。"}</span></div>`;
  }

  const hasSelection = Boolean(opts.selectedNodeId || opts.selectedEdgeId);
  const relatedNodeIds = new Set<string>();
  const focusedEdgeIds = new Set<string>();
  if (opts.selectedNodeId) {
    relatedNodeIds.add(opts.selectedNodeId);
    for (const pe of layout.edges) {
      if (pe.edge.from === opts.selectedNodeId || pe.edge.to === opts.selectedNodeId) {
        relatedNodeIds.add(pe.edge.from);
        relatedNodeIds.add(pe.edge.to);
        focusedEdgeIds.add(pe.edge.id);
      }
    }
  } else if (opts.selectedEdgeId) {
    for (const pe of layout.edges) {
      if (pe.edge.id === opts.selectedEdgeId) {
        relatedNodeIds.add(pe.edge.from);
        relatedNodeIds.add(pe.edge.to);
        focusedEdgeIds.add(pe.edge.id);
        break;
      }
    }
  }

  const nodeOutCount = new Map<string, number>();
  let maxTokens = 0;
  const backendCounts = new Map<string, number>();
  for (const pn of layout.nodes) {
    if (pn.node.backend) {
      backendCounts.set(pn.node.backend, (backendCounts.get(pn.node.backend) ?? 0) + 1);
    }
    if ((pn.node.total_tokens ?? 0) > maxTokens) {
      maxTokens = pn.node.total_tokens ?? 0;
    }
  }
  for (const pe of layout.edges) {
    nodeOutCount.set(pe.edge.from, (nodeOutCount.get(pe.edge.from) ?? 0) + 1);
  }

  const markerDefs = [
    { id: "arrow-info", color: "var(--graph-mesh-cyan)" },
    { id: "arrow-ok", color: "var(--graph-mesh-ok)" },
    { id: "arrow-warn", color: "var(--graph-mesh-warn)" },
    { id: "arrow-err", color: "var(--graph-mesh-err)" },
    { id: "arrow-violet", color: "var(--graph-mesh-violet)" },
    { id: "arrow-muted", color: "var(--tx-2)" },
  ]
    .map(
      (m) =>
        `<marker id="${m.id}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.4 L 9 5 L 0 8.6 L 2.2 5 z" fill="${m.color}" /></marker>`,
    )
    .join("");

  const defsHtml = `<defs>
    ${markerDefs}
    <linearGradient id="pg-card-bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="var(--graph-card-top)" />
      <stop offset="100%" stop-color="var(--graph-card-bot)" />
    </linearGradient>
    <linearGradient id="pg-card-coord-bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="var(--graph-card-top)" />
      <stop offset="100%" stop-color="var(--graph-card-bot)" />
    </linearGradient>
    <linearGradient id="pg-card-draft-bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="var(--graph-card-planned-top)" />
      <stop offset="100%" stop-color="var(--graph-card-planned-bot)" />
    </linearGradient>
    <radialGradient id="pg-hub-white" cx="50%" cy="45%" r="55%">
      <stop offset="0%" stop-color="var(--graph-hub-core-top)" />
      <stop offset="68%" stop-color="var(--graph-hub-core-mid)" />
      <stop offset="100%" stop-color="var(--graph-hub-core-edge)" />
    </radialGradient>
    <radialGradient id="pg-hub-green" cx="50%" cy="45%" r="56%">
      <stop offset="0%" stop-color="var(--graph-repo-top)" />
      <stop offset="68%" stop-color="var(--graph-repo-mid)" />
      <stop offset="100%" stop-color="var(--graph-repo-edge)" />
    </radialGradient>
    <linearGradient id="pg-lane-rail" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="var(--graph-mesh-cyan)" stop-opacity="0.52" />
      <stop offset="55%" stop-color="var(--graph-mesh-cyan)" stop-opacity="0.16" />
      <stop offset="100%" stop-color="var(--graph-mesh-cyan)" stop-opacity="0" />
    </linearGradient>
    <filter id="pg-glow" x="-18%" y="-18%" width="136%" height="136%">
      <feGaussianBlur stdDeviation="2.4" result="blur" />
      <feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
    </filter>
    <filter id="pg-hub-glow" x="-45%" y="-45%" width="190%" height="190%">
      <feGaussianBlur stdDeviation="8" result="blur" />
      <feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
    </filter>
  </defs>`;

  const coordNode = layout.nodes.find((pn) => pn.node.kind === "coordinator") ?? null;
  const entryTags = coordNode && opts.entryTags && opts.entryTags.length > 0 ? opts.entryTags.slice(0, 4) : [];
  const hasEntryTags = entryTags.length > 0;
  const minX = hasEntryTags ? -136 : 0;

  let entryTagsHtml = "";
  if (hasEntryTags && coordNode) {
    const coordCx = coordNode.x + coordNode.w / 2;
    const coordCy = coordNode.y + 42;
    const coordLeftX = coordCx - 42;
    const tagCount = entryTags.length;
    const tagGap = 36;
    const startY = coordCy - ((tagCount - 1) * tagGap) / 2;
    const tagX = -124;
    const tagW = 86;
    const tagH = 24;

    entryTagsHtml = entryTags
      .map((tag, idx) => {
        const ty = startY + idx * tagGap;
        const x1 = tagX + tagW;
        const midX = (x1 + coordLeftX) * 0.52;
        const isDark = tag.tone === "dark" || (tag.tone !== "light" && idx % 2 === 1);
        const bg = isDark ? "var(--graph-entry-dark-bg)" : "var(--graph-entry-light-bg)";
        const tx = isDark ? "var(--graph-entry-dark-tx)" : "var(--graph-entry-light-tx)";
        const bd = isDark ? "var(--graph-entry-dark-bd)" : "var(--graph-entry-light-bg)";
        const shortLabel = clampByWidth(tag.label, tagW - 14);
        const title = tag.detail ? `${tag.label} · ${tag.detail}` : tag.label;
        return `<g class="graph-entry-tag">
          <title>${esc(title)}</title>
          <path class="graph-entry-wire" d="M ${x1.toFixed(1)} ${ty.toFixed(1)} L ${midX.toFixed(1)} ${ty.toFixed(1)} L ${midX.toFixed(1)} ${coordCy.toFixed(1)} L ${coordLeftX.toFixed(1)} ${coordCy.toFixed(1)}" fill="none" />
          <circle cx="${coordLeftX.toFixed(1)}" cy="${coordCy.toFixed(1)}" r="2.1" class="graph-entry-dot" />
          <rect x="${tagX}" y="${(ty - tagH / 2).toFixed(1)}" width="${tagW}" height="${tagH}" rx="4.5" fill="${bg}" stroke="${bd}" stroke-width="1" />
          <text x="${(tagX + tagW / 2).toFixed(1)}" y="${(ty + 3.5).toFixed(1)}" text-anchor="middle" fill="${tx}" class="graph-entry-label">${esc(shortLabel)}</text>
        </g>`;
      })
      .join("");
  }

  const denseEdges = layout.edges.length >= 20;
  const edgesHtml = layout.edges
    .map((pe) => {
      const e = pe.edge;
      const isSelected = opts.selectedEdgeId === e.id;
      const isFocused = hasSelection ? focusedEdgeIds.has(e.id) : false;
      const isDim = hasSelection && !isFocused;
      const isActive = e.mode === "actual" && opts.activeEdgeIds?.has(e.id) === true;
      const plannedClass = e.mode === "planned" ? "is-planned " : "";
      const dash = e.mode === "planned" ? ` stroke-dasharray="5 4"` : "";
      const strokeWidth = isSelected ? 2.4 : isFocused ? 1.9 : denseEdges ? 1.05 : 1.2;
      const label = clampByWidth(edgeTextBadge(e), 120);
      const pillW = Math.max(48, estimateTextWidth(label) + 14);
      const showFlow = isFocused && !isActive && e.mode === "actual";
      const showDispatchMotion = animated && !opts.replaying && !isActive &&
        e.mode === "actual" && e.kind === "dispatch";

      return `<g class="graph-edge-group ${plannedClass}${isSelected ? "is-selected" : ""}${isActive ? " is-active" : ""}${isFocused ? " is-focused" : ""}${isDim ? " is-dim" : ""}" data-graph-edge="${esc(e.id)}" data-edge-from="${esc(e.from)}" data-edge-to="${esc(e.to)}"
        tabindex="0" role="button" aria-pressed="${isSelected}" aria-label="${esc(`${e.from} → ${e.to} · ${edgeTextBadge(e)}`)}">
        <title>${esc(`${e.from} → ${e.to} · ${edgeTextBadge(e)}`)}</title>
        <path class="graph-edge-hit" d="${pe.path}" fill="none" stroke="transparent" stroke-width="14" />
        <path class="graph-edge-halo" d="${pe.path}" fill="none" stroke="${pe.strokeColor}" />
        <path class="graph-edge-track" d="${pe.path}" fill="none" stroke="${pe.strokeColor}" stroke-width="${strokeWidth}"${dash} marker-end="url(#${pe.markerId})" />
        ${showFlow ? `<path class="graph-edge-flow" d="${pe.path}" fill="none" stroke="${pe.strokeColor}" />` : ""}
        ${isActive ? `<path class="graph-edge-pulse" d="${pe.path}" fill="none" stroke="${pe.strokeColor}" />` : ""}
        ${isActive && animated ? `<path class="graph-edge-spark" d="${pe.path}" fill="none" stroke="#ffffff" />` : ""}
        ${showDispatchMotion ? `<path class="graph-dispatch-motion" d="${pe.path}" fill="none" stroke="${pe.strokeColor}" />` : ""}
        <g class="graph-edge-label${isSelected || isActive || isFocused ? " is-emphasized" : ""}">
          <rect x="${(pe.labelX - pillW / 2).toFixed(1)}" y="${(pe.labelY - 9.5).toFixed(1)}" width="${pillW}" height="19" rx="6" fill="var(--graph-pill-bg)" stroke="${isSelected || isFocused ? pe.strokeColor : "var(--bd-1)"}" stroke-width="1" />
          <text x="${pe.labelX.toFixed(1)}" y="${(pe.labelY + 3.5).toFixed(1)}" text-anchor="middle" class="graph-edge-text" fill="${pe.strokeColor}">${esc(label)}</text>
        </g>
      </g>`;
    })
    .join("");

  const anyWorking = layout.nodes.some(
    (pn) => pn.node.state === "working" || pn.node.state === "running" || (opts.pulseNodeIds?.has(pn.node.id) ?? false),
  );

  let workerColorIdx = 0;
  const nodesHtml = layout.nodes
    .map((pn) => {
      const n = pn.node;
      const isSelected = opts.selectedNodeId === n.id;
      const isDim = hasSelection && !relatedNodeIds.has(n.id);
      const statusColor = nodeStatusColor(n.state);
      const vendorColor = memberAccentColor(n, workerColorIdx++, backendCounts);
      const isActive = opts.pulseNodeIds?.has(n.id) === true || n.state === "working" || n.state === "running";
      const isUnreached = !n.is_planned_only && n.state === "planned";
      const plannedClass = n.is_planned_only ? "is-planned " : isUnreached ? "is-unreached " : "";
      const workingClass = isActive && n.kind !== "coordinator" && n.kind !== "repo" ? " is-working" : "";

      if (pn.shape === "hub") {
        const cx = pn.x + pn.w / 2;
        const cy = pn.y + 42;
        const isRepo = n.kind === "repo";
        const isRepoPending = isRepo && (n.is_planned_only || n.state !== "merged");
        const r = isRepo ? 35 : 33;
        const ring1 = r + 9;
        const ring2 = r + 18;
        const hubLabel = isRepo
          ? clampByWidth(n.label, 128)
          : en ? "Coordinator" : "主会话";
        const outCount = nodeOutCount.get(n.id) ?? 0;
        const hubSub = isRepo
          ? isRepoPending
            ? en ? "PENDING MERGE" : "待合流"
            : en ? "VERIFIED OUTPUT" : "VERIFIED OUTPUT"
          : outCount > 0
            ? en ? `POLY CORE · ${outCount} LINKS` : `POLY CORE · ${outCount} 路`
            : "POLY CORE";
        const hubFill = isRepo ? "url(#pg-hub-green)" : "url(#pg-hub-white)";
        const barColor = isRepo ? "var(--graph-mesh-ok)" : "var(--graph-hub-core-bars)";
        const ringStroke = isRepo ? "var(--graph-mesh-ok)" : "var(--graph-hub-ring)";
        const orbitAnim = animated && !isRepoPending && (anyWorking || (isRepo && n.state === "merged")) ? " is-spinning" : "";
        const eqAnim = animated && !isRepoPending && anyWorking;
        const hubOpacity = isRepoPending ? ` opacity="0.34"` : "";

        return `<g class="graph-node-group graph-hub-node ${isRepo ? "is-repo-hub" : "is-core-hub"} ${isRepoPending ? "is-pending-repo " : ""}${plannedClass}${isSelected ? "is-selected" : ""}${isActive ? " is-active" : ""}${isDim ? " is-dim" : ""}" data-graph-node="${esc(n.id)}"
          tabindex="0" role="button" aria-pressed="${isSelected}" aria-label="${esc(isRepo ? n.label : hubLabel)}"${hubOpacity}>
          <title>${esc([isRepo ? n.label : hubLabel, hubSub].join(" · "))}</title>
          ${isRepoPending ? "" : `<circle class="mesh-hub-aura" cx="${cx}" cy="${cy}" r="${r + 4}" fill="${isRepo ? "var(--graph-mesh-ok)" : "#ffffff"}" opacity="${isRepo ? "0.18" : "0.12"}" filter="url(#pg-hub-glow)" />`}
          <circle class="mesh-core-orbit${orbitAnim}" cx="${cx}" cy="${cy}" r="${ring1}" fill="none" stroke="${ringStroke}" stroke-width="1" stroke-dasharray="4 4" />
          ${!isRepo ? `<circle class="mesh-core-orbit-outer${orbitAnim}" cx="${cx}" cy="${cy}" r="${ring2}" fill="none" stroke="var(--graph-hub-ring-outer)" stroke-width="1" stroke-dasharray="3 5" />` : ""}
          <circle class="graph-node-card mesh-hub-sphere" cx="${cx}" cy="${cy}" r="${r}" fill="${hubFill}" stroke="${isSelected ? "var(--graph-mesh-cyan)" : isRepo ? "var(--graph-mesh-ok)" : "var(--graph-hub-stroke)"}" stroke-width="${isSelected ? 2.5 : isRepo ? 2 : 1.35}"${isRepoPending ? ' stroke-dasharray="5 3"' : ""} />
          ${renderEqualizerBars(cx, cy, barColor, eqAnim)}
          <text x="${cx}" y="${cy + r + 24}" text-anchor="middle" class="mesh-hub-title">${esc(hubLabel)}</text>
          <text x="${cx}" y="${cy + r + 38}" text-anchor="middle" class="mesh-hub-sub">${esc(hubSub)}</text>
        </g>`;
      }

      if (pn.shape === "entry") {
        const entryLabel = clampByWidth(n.label, pn.w - 18);
        return `<g class="graph-node-group graph-entry-node ${plannedClass}${isSelected ? "is-selected" : ""}${isDim ? " is-dim" : ""}" data-graph-node="${esc(n.id)}"
          tabindex="0" role="button" aria-pressed="${isSelected}" aria-label="${esc(n.label)}">
          <title>${esc(n.label)}</title>
          <rect class="graph-node-card" x="${pn.x}" y="${pn.y}" width="${pn.w}" height="${pn.h}" rx="7" fill="url(#pg-card-bg)" stroke="${isSelected ? "var(--graph-mesh-cyan)" : "var(--graph-entry-dark-bd)"}" stroke-width="${isSelected ? 2 : 1.1}" />
          <circle cx="${pn.x + 14}" cy="${pn.y + pn.h / 2}" r="4" fill="${statusColor}" />
          <text x="${pn.x + 24}" y="${pn.y + pn.h / 2 + 4}" class="graph-node-title">${esc(entryLabel)}</text>
        </g>`;
      }

      const nodeLabel = n.label;
      const badgeText = n.native_state ? nativeStateLabel(n.native_state) : n.is_planned_only
        ? en ? "Plan" : "规划"
        : n.state === "planned"
          ? en ? "Waiting" : "未到达"
          : n.state === "merged"
            ? en ? "Merged" : "已合入"
            : n.review_status === "pass"
              ? en ? "Pass✓" : "审校✓"
              : n.review_status === "fail"
                ? en ? "Fail✕" : "打回✕"
                : n.state === "working" || n.state === "running"
                  ? en ? "Running" : "执行中"
                  : n.review_status === "pending"
                    ? en ? "Review" : "待审"
                    : n.state === "error" || n.state === "failed"
                      ? en ? "Error" : "异常"
                      : n.state === "active"
                        ? en ? "Active" : "已触发"
                        : n.policy_source
                          ? policyLayerShortLabel(n.policy_source)
                          : en ? "Done" : "就绪";

      const badgeColor =
        n.state === "merged" || n.review_status === "pass"
          ? "var(--graph-mesh-ok)"
          : n.review_status === "fail" || n.state === "error" || n.state === "failed"
            ? "var(--graph-mesh-err)"
            : n.state === "working" || n.state === "running" || n.state === "active"
              ? "var(--graph-mesh-cyan)"
              : n.review_status === "pending"
                ? "var(--graph-mesh-warn)"
                : "var(--tx-2)";

      const isDashedCard = n.is_planned_only || isUnreached;
      const borderColor = isSelected
        ? "var(--graph-mesh-cyan)"
        : isActive
          ? "var(--graph-mesh-cyan)"
          : n.is_planned_only
            ? "var(--bd-info)"
            : isUnreached
              ? "var(--bd-2)"
              : n.state === "merged" || n.review_status === "pass"
                ? "var(--bd-ok)"
                : n.review_status === "fail" || n.state === "error"
                  ? "var(--bd-err)"
                  : "var(--graph-card-bd)";
      const dash = isDashedCard ? ` stroke-dasharray="4 3"` : "";
      const cardGradId = isDashedCard ? "pg-card-draft-bg" : "pg-card-bg";
      const initials = nodeInitials(n);
      const pillW = badgeText ? Math.max(36, estimateTextWidth(badgeText) + 12) : 0;
      const titleBudget = Math.max(48, pn.w - 42 - (pillW ? pillW + 14 : 10));
      const titleText = clampByWidth(nodeLabel, titleBudget);
      const telemetryParts: string[] = [];
      if ((n.turns ?? 0) > 0) telemetryParts.push(en ? `${n.turns}t` : `${n.turns}轮`);
      if ((n.total_tokens ?? 0) > 0) telemetryParts.push(formatCompactTokens(n.total_tokens!));
      const telemetryText = telemetryParts.join(" · ");
      const liveActivity = opts.workerActivities?.get(n.id);

      if (pn.shape === "pill") {
        const cy = pn.y + pn.h / 2;
        return `<g class="graph-node-group graph-pill-node ${plannedClass}${isSelected ? "is-selected" : ""}${isActive ? " is-active" : ""}${workingClass}${isDim ? " is-dim" : ""}" data-graph-node="${esc(n.id)}"
          tabindex="0" role="button" aria-pressed="${isSelected}" aria-label="${esc(nodeLabel)}">
          <title>${esc([nodeLabel, n.identity_id || n.role, n.backend, n.model, liveActivity, telemetryText].filter(Boolean).join(" · "))}</title>
          <rect class="graph-node-card" x="${pn.x}" y="${pn.y}" width="${pn.w}" height="${pn.h}" rx="${pn.h / 2}" fill="url(#${cardGradId})" stroke="${borderColor}" stroke-width="${isSelected ? 2 : 1.15}"${dash} />
          ${isActive ? `<circle class="graph-node-ring" cx="${pn.x + 17}" cy="${cy}" r="11" fill="none" stroke="${statusColor}" stroke-width="1.3" />` : ""}
          <circle cx="${pn.x + 17}" cy="${cy}" r="9" fill="${vendorColor}" />
          <text x="${pn.x + 17}" y="${cy + 3.2}" text-anchor="middle" class="mesh-avatar-initials">${esc(initials)}</text>
          <text x="${pn.x + 31}" y="${cy + 3.8}" class="graph-node-title">${esc(titleText)}</text>
          ${
            badgeText
              ? `<g class="graph-node-pill">
                  <rect x="${pn.x + pn.w - pillW - 6}" y="${cy - 8.5}" width="${pillW}" height="17" rx="8.5" fill="var(--graph-pill-bg)" stroke="${badgeColor}" stroke-opacity="0.45" stroke-width="1" />
                  <text x="${pn.x + pn.w - 6 - pillW / 2}" y="${cy + 3.2}" text-anchor="middle" class="graph-node-badge" fill="${badgeColor}">${esc(badgeText)}</text>
                </g>`
              : ""
          }
        </g>`;
      }

      // Rich Mesh Card
      const roleTag = n.identity_id || n.role || n.kind;
      const backendTag = n.backend || "";
      const modelTag = n.model ? clampByWidth(n.model, 76) : "";
      const tags = [roleTag, backendTag, modelTag].filter(Boolean);
      let tagCursorX = pn.x + 12;
      const tagsMaxX = pn.x + pn.w - 10;
      const tagsHtml = tags
        .map((rawTag) => {
          const text = clampByWidth(rawTag, 74);
          const tw = estimateTextWidth(text) + 10;
          if (tagCursorX + tw > tagsMaxX) return "";
          const x = tagCursorX;
          tagCursorX += tw + 4;
          return `<rect x="${x}" y="${pn.y + 33}" width="${tw}" height="15" rx="4" fill="var(--graph-tag-bg)" stroke="var(--graph-tag-bd)" stroke-width="0.8" />
            <text x="${x + tw / 2}" y="${pn.y + 43.2}" text-anchor="middle" class="mesh-mini-tag">${esc(text)}</text>`;
        })
        .join("");

      const tokenRatio =
        maxTokens > 0 && (n.total_tokens ?? 0) > 0
          ? Math.max(0.06, Math.min(1, (n.total_tokens ?? 0) / maxTokens))
          : 0;
      const barTrackW = pn.w - 24;
      const barFillW = Math.round(barTrackW * tokenRatio);

      const footerLeftRaw = isUnreached
        ? en ? "awaiting event" : "等待触发"
        : liveActivity
          ? `⚡ ${liveActivity}`
          : n.native_host ? (en ? `Native · ${nativeHostLabel(n.native_host)}` : `原生 · ${nativeHostLabel(n.native_host)}`)
          : (n.turns ?? 0) > 0
            ? en ? `${n.turns} turns` : `${n.turns} 轮`
            : n.workspace_mode || (n.is_planned_only ? (en ? "planned" : "待派发") : "");
      const footerRightRaw = (n.total_tokens ?? 0) > 0 ? formatCompactTokens(n.total_tokens!) : "";
      const footerLeft = clampByWidth(footerLeftRaw, pn.w - (footerRightRaw ? 64 : 26));

      return `<g class="graph-node-group graph-card-node ${plannedClass}${isSelected ? "is-selected" : ""}${isActive ? " is-active" : ""}${workingClass}${isDim ? " is-dim" : ""}" data-graph-node="${esc(n.id)}"
        tabindex="0" role="button" aria-pressed="${isSelected}" aria-label="${esc(nodeLabel)}">
        <title>${esc([nodeLabel, roleTag, backendTag, n.model, liveActivity, telemetryText].filter(Boolean).join(" · "))}</title>
        <rect class="graph-node-card" x="${pn.x}" y="${pn.y}" width="${pn.w}" height="${pn.h}" rx="11" fill="url(#${cardGradId})" stroke="${borderColor}" stroke-width="${isSelected ? 2 : 1.15}"${dash} />
        <line class="graph-node-sheen" x1="${pn.x + 12}" y1="${pn.y + 1}" x2="${pn.x + pn.w - 12}" y2="${pn.y + 1}" />
        ${isActive ? `<circle class="graph-node-ring" cx="${pn.x + 18}" cy="${pn.y + 19}" r="11" fill="none" stroke="${statusColor}" stroke-width="1.3" />` : ""}
        <circle cx="${pn.x + 18}" cy="${pn.y + 19}" r="9" fill="${vendorColor}" />
        <text x="${pn.x + 18}" y="${pn.y + 22.2}" text-anchor="middle" class="mesh-avatar-initials">${esc(initials)}</text>
        <text x="${pn.x + 32}" y="${pn.y + 22.5}" class="graph-node-title">${esc(titleText)}</text>
        ${
          badgeText
            ? `<g class="graph-node-pill">
                <rect x="${pn.x + pn.w - pillW - 9}" y="${pn.y + 10.5}" width="${pillW}" height="17" rx="8.5" fill="var(--graph-pill-bg)" stroke="${badgeColor}" stroke-opacity="0.45" stroke-width="1" />
                <text x="${pn.x + pn.w - 9 - pillW / 2}" y="${pn.y + 22}" text-anchor="middle" class="graph-node-badge" fill="${badgeColor}">${esc(badgeText)}</text>
              </g>`
            : ""
        }
        ${tagsHtml}
        <rect x="${pn.x + 12}" y="${pn.y + 54}" width="${barTrackW}" height="2.6" rx="1.3" fill="var(--graph-tag-bg)" />
        ${barFillW > 0 ? `<rect x="${pn.x + 12}" y="${pn.y + 54}" width="${barFillW}" height="2.6" rx="1.3" fill="${vendorColor}" />` : ""}
        <line class="graph-node-divider" x1="${pn.x + 12}" y1="${pn.y + 61}" x2="${pn.x + pn.w - 12}" y2="${pn.y + 61}" />
        ${
          footerLeft
            ? `<text x="${pn.x + 12}" y="${pn.y + 74}" class="graph-node-meta${liveActivity ? " is-live-activity" : ""}">${esc(footerLeft)}</text>`
            : ""
        }
        ${
          footerRightRaw
            ? `<text x="${pn.x + pn.w - 12}" y="${pn.y + 74}" text-anchor="end" class="graph-node-telemetry">${esc(footerRightRaw)}</text>`
            : ""
        }
      </g>`;
    })
    .join("");

  const repoNode = layout.nodes.find((pn) => pn.node.kind === "repo");
  const memberNodes = layout.nodes.filter(({ node }) =>
    !node.is_planned_only && (node.kind === "worker" || node.kind === "workflow_step"));
  const showPassiveTarget = Boolean(opts.baseBranch && !repoNode && memberNodes.length && filterMode !== "planned");
  let rightTargetHtml = "";
  const rightExtra = showPassiveTarget ? 148 : 0;
  const targetX = repoNode ? repoNode.portLeftX : layout.width + 62 - 33;
  const targetY = repoNode ? repoNode.y + 42 : layout.height * 0.48;
  let convergenceHtml = "";
  if (filterMode !== "planned" && (repoNode || showPassiveTarget)) {
    // Guides show where results converge. They are deliberately separate from dispatch records.
    const observedTargetRoutes = new Set(
      layout.edges.filter(({ edge }) => edge.to === repoNode?.node.id && (
        edge.mode === "actual" || edge.kind === "merge"
      )).map(({ edge }) => edge.from),
    );
    const pendingMembers = memberNodes.filter(({ node, portRightX }) =>
      node.state !== "planned" && !observedTargetRoutes.has(node.id) && portRightX < targetX);
    convergenceHtml = pendingMembers.map(({ node, portRightX: x, y, h }, i) => {
      const startY = y + h / 2;
      const fromCenter = pendingMembers.length > 1 ? i / (pendingMembers.length - 1) - 0.5 : 0;
      const endY = targetY + fromCenter * 26;
      const dx = (targetX - x) * 0.44;
      const d = `M ${x} ${startY} C ${x + dx} ${startY}, ${targetX - dx} ${endY}, ${targetX} ${endY}`;
      const repoSelected = repoNode && opts.selectedNodeId === repoNode.node.id;
      const dimmed = hasSelection && !repoSelected && !relatedNodeIds.has(node.id);
      return `<path class="mesh-convergence-guide${dimmed ? " is-dim" : ""}" data-convergence-from="${esc(node.id)}" d="${d}" />`;
    }).join("");
  }
  if (showPassiveTarget) {
    const tx = layout.width + 62;
    const ty = targetY;
    const targetTitle = clampByWidth(
      en ? `Target (${opts.baseBranch})` : `主干 (${opts.baseBranch})`,
      128,
    );
    const targetSub = en ? "AWAITING MERGE" : "待合流";
    rightTargetHtml = `<g class="mesh-target-anchor" aria-hidden="true" opacity="0.44">
      <circle cx="${tx}" cy="${ty}" r="42" fill="none" stroke="var(--graph-mesh-ok)" stroke-width="1" stroke-dasharray="4 4" />
      <circle cx="${tx}" cy="${ty}" r="33" fill="url(#pg-hub-green)" stroke="var(--graph-mesh-ok)" stroke-width="1.5" stroke-dasharray="5 3" />
      ${renderEqualizerBars(tx, ty, "var(--graph-mesh-ok)", false)}
      <text x="${tx}" y="${ty + 54}" text-anchor="middle" class="mesh-hub-title">${esc(targetTitle)}</text>
      <text x="${tx}" y="${ty + 68}" text-anchor="middle" class="mesh-hub-sub">${esc(targetSub)}</text>
    </g>`;
  }

  const lanes = layout.lanes ?? [];
  const layersHtml = lanes
    .map((lane, i) => {
      const lx = lane.x - 10;
      const lw = lane.w + 20;
      const laneTitle = `${String(i + 1).padStart(2, "0")} / ${en ? lane.titleEn : lane.titleZh}`;
      const countText = `×${lane.count}`;
      return `<g class="graph-lane">
        <rect x="${lx}" y="12" width="${lw}" height="${layout.height - 24}" rx="12" />
        <line x1="${lx + 10}" y1="12.5" x2="${lx + lw - 10}" y2="12.5" stroke="url(#pg-lane-rail)" stroke-width="1.5" />
        <text x="${lane.x + 2}" y="31" class="graph-lane-title">${esc(laneTitle)}</text>
        <rect x="${lane.x + lane.w - 22}" y="19" width="24" height="16" rx="5" class="graph-lane-count-bg" />
        <text x="${lane.x + lane.w - 10}" y="30.5" text-anchor="middle" class="graph-lane-count">${esc(countText)}</text>
      </g>`;
    })
    .join("");

  const viewWidth = layout.width - minX + rightExtra;
  const zoom = opts.zoom && Number.isFinite(opts.zoom) && opts.zoom > 0 ? opts.zoom : 1;
  const scaledW = Math.round(viewWidth * zoom);
  const scaledH = Math.round(layout.height * zoom);
  const classes = [
    "graph-svg",
    zoom === 1 && lanes.length <= 2 && !hasEntryTags ? "is-compact" : "",
    zoom !== 1 ? "is-zoomed" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return `<svg class="${classes}" viewBox="${minX} 0 ${viewWidth} ${layout.height}" width="${scaledW}" height="${scaledH}" role="group" aria-label="${en ? "Collaboration graph" : "协同脉络图"}">
    ${defsHtml}
    <g aria-hidden="true">${layersHtml}${entryTagsHtml}${convergenceHtml}${rightTargetHtml}</g>
    <g class="graph-edges-layer">${edgesHtml}</g>
    <g class="graph-nodes-layer">${nodesHtml}</g>
  </svg>`;
}

export function edgeKindCssClass(kind: GraphEdgeKind): string {
  if (kind === "review_pass" || kind === "merge") return "badge-ok";
  if (kind === "review_fail") return "badge-err";
  if (kind === "fallback" || kind === "review") return "badge-warn";
  if (kind === "dispatch" || kind === "handoff") return "badge-info";
  return "";
}
