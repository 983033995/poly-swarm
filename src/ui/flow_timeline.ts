import type { DashboardSnapshot, DispatchEdgeRecord } from "../shared/types.js";
import { BACKEND_COLORS, chatIdentityAvatarDataUri, employeeAvatarDataUri } from "./avatars_3d.js";
import { getLanguage } from "./i18n.js";
import { esc } from "./markdown.js";
import { graphEdgeKindLabel } from "./swarm_view_model.js";

export const TIMELINE_FILTERS = ["all", "merge", "pass", "alert", "dispatch", "handoff"] as const;
export type TimelineFilter = typeof TIMELINE_FILTERS[number];
export interface TimelineOptions {
  filter: TimelineFilter;
  actor: string | null;
  milestones: boolean;
  replayCount: number | null;
  playing: boolean;
  highlightedId: number | null;
}

type TimelineKind = Exclude<TimelineFilter, "all" | "alert"> | "fail" | "fallback" | "review" | "merge-blocked" | "other";
type TimelineItem = { event: DispatchEdgeRecord; kind: TimelineKind; commit: string | null };

function describeEvent(event: DispatchEdgeRecord): TimelineItem {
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
  return kind === "fail" || kind === "fallback" || kind === "merge-blocked";
}

function matches(kind: TimelineKind, filter: TimelineFilter): boolean {
  return filter === "all" || filter === kind || filter === "alert" && isAlert(kind) || filter === "dispatch" && kind === "review";
}

export function selectTimelineEvents(
  events: readonly DispatchEdgeRecord[], options: Pick<TimelineOptions, "filter" | "actor" | "milestones">,
) {
  const items = events.map(describeEvent);
  const scoped = items.filter(({ event, kind }) =>
    (!options.actor || options.actor === event.from_node || options.actor === event.to_node) &&
    (!options.milestones || kind === "merge" || kind === "pass" || kind === "dispatch" || isAlert(kind)));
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
    const seatLabel = node?.label ?? (worker ? `@${worker.name}` : id);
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
  const filterLabels = [words("全部", "All"), words("合并", "Merged"), words("审校通过", "Review passed"), words("打回 / 切换", "Alerts"), words("派发 / 审校", "Dispatch / Review"), words("交接", "Handoff")];
  const kpis = [
    [items.length, words("事件", "Events"), "all"],
    [items.filter(({ kind }) => kind === "merge").length, words("合并", "Merged"), "merge"],
    [items.filter(({ kind }) => kind === "pass").length, words("审校通过", "Review passed"), "pass"],
    [items.filter(({ kind }) => kind === "fail").length, words("审校打回", "Review returned"), "fail"],
    [items.filter(({ kind }) => kind === "fallback").length, words("后端切换", "Backend switches"), "fallback"],
  ] as const;
  const pulse = items.map((item) => {
    const { event, kind } = item;
    const route = `${actorInfo(event.from_node).label} → ${actorInfo(event.to_node).label}`;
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
          <div class="mesh-tl-route">${actorChip(event.from_node)}<span aria-hidden="true">→</span>${actorChip(event.to_node)}</div>
          ${commit || event.label ? `<div class="mesh-tl-detail">${commit ? `<code>${esc(commit)}</code>` : ""}${event.label ? `<span>${esc(event.label)}</span>` : ""}</div>` : ""}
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
