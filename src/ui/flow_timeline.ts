import type { DashboardSnapshot, DispatchEdgeRecord } from "../shared/types.js";
import type { NativeEvent } from "../shared/native.js";
import { NATIVE_NODE_ID_PREFIX } from "../shared/native_graph.js";
import { BACKEND_COLORS, chatIdentityAvatarDataUri, employeeAvatarDataUri } from "./avatars_3d.js";
import { getLanguage } from "./i18n.js";
import { esc } from "./markdown.js";
import { graphEdgeKindLabel } from "./swarm_view_model.js";

export const TIMELINE_FILTERS = ["all", "merge", "pass", "alert", "dispatch", "handoff", "native"] as const;
export type TimelineFilter = typeof TIMELINE_FILTERS[number];
export interface TimelineOptions {
  filter: TimelineFilter;
  actor: string | null;
  milestones: boolean;
  replayCount: number | null;
  playing: boolean;
  highlightedId: number | null;
}

type TimelineKind = Exclude<TimelineFilter, "all" | "alert"> | "fail" | "fallback" | "review" | "merge-blocked" | "native-alert" | "other";
type TimelineItem = { event: DispatchEdgeRecord; kind: TimelineKind; commit: string | null };

export function formatNativeEventText(event: NativeEvent): { zh: string; en: string } {
  const subject = (value: string | undefined, fallback: string) => value?.trim() || fallback;
  const detail = event.status?.trim();
  const appendStatus = (text: string) => detail ? `${text} · ${detail}` : text;
  switch (event.kind) {
    case "started": return {
      zh: `原生 Agent 开始执行 · ${subject(event.name, "未命名原生 Agent")}`,
      en: `Native agent started · ${subject(event.name, "Unnamed native agent")}`,
    };
    case "stopped": return { zh: "原生 Agent 已停止", en: "Native agent stopped" };
    case "completed": return { zh: "原生 Agent 已完成", en: "Native agent completed" };
    case "cancelled": return { zh: "原生 Agent 已取消", en: "Native agent cancelled" };
    case "failed": return {
      zh: appendStatus("原生 Agent 执行失败"),
      en: appendStatus("Native agent failed"),
    };
    case "progress": return detail === "awaiting_host" ? { zh: "主 Agent 已回报，执行结果待核实", en: "Report received; task outcome unverified" } : {
      zh: appendStatus("原生 Agent 进度更新"),
      en: appendStatus("Native agent progress"),
    };
    case "tool_started": return {
      zh: `开始工具调用 · ${subject(event.tool, "工具未知")}`,
      en: `Tool started · ${subject(event.tool, "Unknown tool")}`,
    };
    case "tool_completed": return {
      zh: `完成工具调用 · ${subject(event.tool, "工具未知")}`,
      en: `Tool completed · ${subject(event.tool, "Unknown tool")}`,
    };
    case "model_request": return {
      zh: `模型请求 · ${subject(event.model, "模型未知")}`,
      en: `Model request · ${subject(event.model, "Unknown model")}`,
    };
    case "model_result": return {
      zh: appendStatus(`模型响应 · ${subject(event.model, "模型未知")}`),
      en: appendStatus(`Model response · ${subject(event.model, "Unknown model")}`),
    };
    case "disconnected": return { zh: "宿主连接中断", en: "Host connection lost" };
  }
}

function asNativeEvent(event: DispatchEdgeRecord): NativeEvent {
  return {
    agent_id: event.native_agent_id ?? event.to_node,
    event_id: event.native_event_id ?? String(event.id),
    kind: event.native_kind!,
    source: event.native_source ?? "host_hook",
    created_at: event.created_at,
    ...(event.native_name ? { name: event.native_name } : {}),
    ...(event.native_model ? { model: event.native_model } : {}),
    ...(event.native_tool ? { tool: event.native_tool } : {}),
    ...(event.turn_id ? { turn_id: event.turn_id } : {}),
    ...(event.native_status ? { status: event.native_status } : {}),
  };
}

/** Human-readable native event text in the current UI language, without HTML escaping. */
export function nativeEventLabel(event: DispatchEdgeRecord): string {
  if (!event.native_kind) return "";
  const text = formatNativeEventText(asNativeEvent(event));
  const prefix = event.native_source === "self_report" ? (getLanguage() === "en" ? "Host report · " : "主会话回报 · ") : "";
  return prefix + (getLanguage() === "en" ? text.en : text.zh);
}

function describeEvent(event: DispatchEdgeRecord): TimelineItem {
  if (event.native_kind) return {
    event,
    kind: event.native_kind === "failed" || event.native_kind === "disconnected" ? "native-alert" : "native",
    commit: null,
  };
  let meta: Record<string, unknown> | null = null;
  if (event.meta_json && event.kind === "merge") {
    try { meta = JSON.parse(event.meta_json); } catch { /* Old rows can lack structured metadata. */ }
  }
  let kind: TimelineKind;
  switch (event.kind) {
    case "merge": kind = meta?.ok === false ? "merge-blocked" : "merge"; break;
    case "review_pass": kind = "pass"; break;
    case "review_fail": kind = "fail"; break;
    case "fallback":
    case "dispatch":
    case "review":
    case "handoff": kind = event.kind; break;
    default: kind = "other";
  }
  const sha = meta?.merged_commit;
  const commit = kind === "merge" && typeof sha === "string" && /^[0-9a-f]{7,64}$/i.test(sha) ? sha.slice(0, 8) : null;
  return { event, kind, commit };
}

function isAlert(kind: TimelineKind): boolean {
  return kind === "fail" || kind === "fallback" || kind === "merge-blocked" || kind === "native-alert";
}

function matches(kind: TimelineKind, filter: TimelineFilter): boolean {
  return filter === "all" || filter === kind || filter === "alert" && isAlert(kind) ||
    filter === "dispatch" && kind === "review" || filter === "native" && (kind === "native" || kind === "native-alert");
}

export function selectTimelineEvents(
  events: readonly DispatchEdgeRecord[], options: Pick<TimelineOptions, "filter" | "actor" | "milestones">,
) {
  const items = events.map(describeEvent);
  const scoped = items.filter(({ event, kind }) =>
    (!options.actor || options.actor === event.to_node || (!event.native_kind && options.actor === event.from_node)) &&
    (!options.milestones || kind === "merge" || kind === "pass" || kind === "dispatch" || isAlert(kind) ||
      (event.native_kind && ["started", "completed", "cancelled", "stopped"].includes(event.native_kind))));
  return { items, scoped, selected: scoped.filter(({ kind }) => matches(kind, options.filter)) };
}

const words = (zh: string, en: string) => esc(getLanguage() === "en" ? en : zh);
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour12: false });

function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return [hours ? `${hours}h` : "", minutes ? `${minutes % 60}m` : "", `${seconds % 60}s`].filter(Boolean).join(" ");
}

function kindLabel(item: TimelineItem): string {
  if (item.event.native_kind) {
    return esc(nativeEventLabel(item.event));
  }
  if (item.kind === "merge-blocked") return words("合并受阻", "Merge blocked");
  const { kind } = item.event;
  return esc(getLanguage() === "en" ? kind.replaceAll("_", " ") : graphEdgeKindLabel(kind));
}

export function renderFlowTimeline(
  snap: Pick<DashboardSnapshot, "dispatch_graph" | "staff_roster" | "workers">,
  options: TimelineOptions, readOnly: boolean,
): string {
  const graph = snap.dispatch_graph;
  const { items, scoped, selected } = selectTimelineEvents(graph?.timeline ?? [], options);
  const replaying = options.replayCount !== null;
  const revealed = replaying ? selected.slice(0, options.replayCount!) : selected;
  const visibleIds = new Set(revealed.map(({ event }) => event.id));
  const currentId = replaying ? revealed.at(-1)?.event.id : options.highlightedId;
  const nodes = new Map(graph?.nodes.map((node) => [node.id, node]) ?? []);
  const workers = new Map(snap.workers.map((worker) => [worker.name, worker]));
  const staffById = new Map(snap.staff_roster?.map((entry) => [entry.id, entry]) ?? []);
  const actors = new Map<string, { label: string; title: string; color: string; avatarVar?: string }>();
  const avatarVars = new Map<string, string>();
  const actorInfo = (id: string) => {
    const cached = actors.get(id);
    if (cached) return cached;
    const node = nodes.get(id);
    const worker = workers.get(id);
    const staff = worker?.staff_id ? staffById.get(worker.staff_id) : undefined;
    const backend = worker?.backend ?? node?.backend;
    const seatLabel = node?.label ?? (worker ? `@${worker.name}` : id.startsWith(NATIVE_NODE_ID_PREFIX)
      ? words("原生 Agent", "Native agent")
      : id);
    const label = id === "coordinator" ? words("主会话", "Coordinator")
      : id === "user" ? words("用户", "User")
        : id === "repo" ? words("主干", "Main branch") : esc(staff?.name.trim() || seatLabel);
    const color = id === "coordinator" ? "var(--warn)" : id === "repo" ? "var(--graph-mesh-ok)"
      : id === "user" ? "var(--info)" : backend && BACKEND_COLORS[backend] || "var(--tx-2)";
    const uri = id === "coordinator" || id === "user" ? chatIdentityAvatarDataUri(id)
      : worker || node?.kind === "worker"
        ? employeeAvatarDataUri({ backend: backend ?? "mock", avatar: staff?.avatar, model: worker?.model ?? node?.model, name: staff?.name ?? id, role: worker?.role ?? node?.role ?? undefined })
        : null;
    let avatarVar = uri ? avatarVars.get(uri) : undefined;
    if (uri && !avatarVar) {
      avatarVar = `--mesh-tl-avatar-${avatarVars.size}`;
      avatarVars.set(uri, avatarVar);
    }
    const actor = { label, title: staff && label !== esc(seatLabel) ? `${label} · ${esc(seatLabel)}` : label, color, avatarVar };
    actors.set(id, actor);
    return actor;
  };
  const actorChip = (id: string) => {
    const { label, title, color, avatarVar } = actorInfo(id);
    const icon = avatarVar
      ? `<i class="mesh-tl-avatar" aria-hidden="true" style="background-image:var(${avatarVar})"></i>`
      : `<i class="mesh-tl-actor-dot" aria-hidden="true" style="background:${esc(color)}"></i>`;
    return `<button type="button" class="mesh-tl-actor" data-action="timeline-actor" data-actor="${esc(id)}" title="${title}" aria-pressed="${options.actor === id}">${icon}<span>${label}</span></button>`;
  };
  const filterLabels = [words("全部", "All"), words("合并", "Merged"), words("审校通过", "Review passed"), words("打回 / 切换", "Alerts"), words("派发 / 审校", "Dispatch / Review"), words("交接", "Handoff"), words("原生 Agent", "Native agents")];
  const kpis = [
    [items.length, words("事件", "Events"), "all"],
    [items.filter(({ kind }) => kind === "merge").length, words("合并", "Merged"), "merge"],
    [items.filter(({ kind }) => kind === "pass").length, words("审校通过", "Review passed"), "pass"],
    [items.filter(({ kind }) => kind === "fail").length, words("审校打回", "Review returned"), "fail"],
    [items.filter(({ kind }) => kind === "fallback").length, words("后端切换", "Backend switches"), "fallback"],
  ] as const;
  const pulse = items.map((item) => {
    const { event, kind } = item;
    const route = event.native_kind
      ? actorInfo(event.to_node).label
      : `${actorInfo(event.from_node).label} → ${actorInfo(event.to_node).label}`;
    const label = `${esc(clock(event.created_at))} · ${kindLabel(item)} · ${route}`;
    return `<button type="button" class="mesh-tl-bar kind-${kind}${currentId === event.id ? " is-current" : ""}" data-action="timeline-jump" data-event-id="${event.id}" title="${label}" aria-label="${label}" ${visibleIds.has(event.id) ? "" : "disabled"}></button>`;
  }).join("");
  const span = items.length ? `${clock(items[0]!.event.created_at)} → ${clock(items.at(-1)!.event.created_at)} · ${duration(items.at(-1)!.event.created_at - items[0]!.event.created_at)}` : "—";
  const showGaps = options.filter === "all" && !options.actor && !options.milestones;
  const rows = [...revealed].reverse().map((item, i) => {
    const { event, kind, commit } = item;
    const older = revealed[revealed.length - i - 2];
    const gap = older ? event.created_at - older.event.created_at : 0;
    return `<article class="mesh-tl-row kind-${kind}${currentId === event.id ? " is-current" : ""}" data-timeline-event="${event.id}" tabindex="-1">
      <time class="mesh-tl-time" datetime="${esc(new Date(event.created_at).toISOString())}">${esc(clock(event.created_at))}</time>
      <i class="mesh-tl-node" aria-hidden="true"></i>
      <div class="mesh-tl-card">
        <div class="mesh-tl-body"><span class="mesh-tl-kind">${kindLabel(item)}</span>
          <div class="mesh-tl-route">${event.native_kind ? actorChip(event.to_node) : `${actorChip(event.from_node)}<span aria-hidden="true">→</span>${actorChip(event.to_node)}`}</div>
          ${commit || event.label ? `<div class="mesh-tl-detail">${commit ? `<code>${esc(commit)}</code>` : ""}${event.label ? `<span>${esc(event.label)}</span>` : ""}</div>` : ""}
          ${event.native_kind && event.native_execution_id ? `<button type="button" class="link-btn" data-action="open-native-detail" data-native-id="${esc(event.native_execution_id)}" data-mode="trace">${words("查看原生执行", "View native run")}</button>` : ""}
        </div>
        ${event.seq != null ? `<button type="button" class="md-seq-ref" data-action="scroll-seq" data-seq="${event.seq}" aria-label="${words(`定位群聊 #${event.seq}`, `Locate chat #${event.seq}`)}">#${event.seq} ↗</button>` : ""}
      </div>
    </article>${showGaps && gap >= 300_000 ? `<div class="mesh-tl-gap"><span>+${duration(gap)}</span></div>` : ""}`;
  }).join("");
  const sourceLabel = graph?.backfilled ? words("历史重建", "Reconstructed history") : readOnly ? words("只读回看", "Recorded history") : words("实时轨迹", "Live timeline");
  const avatarStyle = [...avatarVars].map(([uri, name]) => `${name}:url("${uri}")`).join(";");
  return `<section class="panel-card mesh-timeline" style="${esc(avatarStyle)}">
    <header class="mesh-tl-head">
      <div class="mesh-tl-heading"><div><span class="graph-caption">${words("EXECUTION TELEMETRY STREAM · 任务调度轨迹", "EXECUTION TELEMETRY STREAM")}</span><h2>${words("任务时间线", "Task timeline")}</h2><span class="graph-source"><i></i>${sourceLabel}</span></div>
        <div class="mesh-tl-kpis">${kpis.map(([num, label, kind]) => `<div class="kind-${kind}"><b>${num}</b><span>${label}</span></div>`).join("")}</div></div>
      <div class="mesh-tl-pulse"><span>EVENT PULSE</span><div class="mesh-tl-bars" role="group" aria-label="${words("按时间定位事件", "Locate events by time")}">${pulse || "—"}</div><time>${esc(span)}</time></div>
      <div class="mesh-tl-toolbar"><div class="filter-pills" role="group" aria-label="${words("事件类型", "Event type")}">${TIMELINE_FILTERS.map((filter, i) => `<button type="button" class="filter-pill kind-${filter}" data-action="timeline-filter" data-filter="${filter}" aria-pressed="${options.filter === filter}">${filterLabels[i]} <b>${scoped.filter(({ kind }) => matches(kind, filter)).length}</b></button>`).join("")}</div>
        <div class="mesh-tl-tools"><button type="button" class="btn btn-sm-pad" data-action="timeline-milestones" aria-pressed="${options.milestones}">${words("仅看里程碑", "Milestones only")}</button>
          <button type="button" class="btn btn-sm-pad" data-action="timeline-replay" ${selected.length ? "" : "disabled"}>${options.playing ? words("Ⅱ 停止回放", "Ⅱ Stop replay") : words("▷ 回放时间线", "▷ Replay timeline")}</button></div></div>
    </header>
    ${options.actor ? `<div class="mesh-tl-actor-banner"><span>${words("当前成员", "Participant")} · ${actorInfo(options.actor).label}</span><button type="button" class="link-btn" data-action="timeline-clear-actor">${words("清除成员筛选 ×", "Clear participant ×")}</button></div>` : ""}
    <div class="mesh-tl-count">${replaying ? words(`回放 ${revealed.length} / ${selected.length}`, `Replay ${revealed.length} / ${selected.length}`) : words(`显示 ${selected.length} / ${items.length} 条`, `Showing ${selected.length} / ${items.length}`)}</div>
    <div class="mesh-tl-stream">${rows || `<p class="muted">${words("当前筛选下没有任务记录。", "No events match the current filters.")}</p>`}</div>
  </section>`;
}
