import type { DashboardSnapshot } from "../shared/types.js";
import { isNativeMember, nativeHostLabel, supportsNativeHooks, type NativeExecution, type NativeControl, type NativeEvent, type NativeEventPage } from "../shared/native.js";
import { withNativeGraph } from "../shared/native_graph.js";
import { esc } from "./markdown.js";
import { getLanguage, t } from "./i18n.js";
import { renderNativeChat, type NativeChatWindow } from "./native_chat.js";
import { buildMentionLabelMap } from "./swarm_view_model.js";

const words = (zh: string, en: string) => esc(getLanguage() === "en" ? en : zh);
const number = (n: number | null | undefined) => n === null || n === undefined
  ? "—"
  : Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(n);

export function nativeMembers(snap: Pick<DashboardSnapshot, "native">): NativeExecution[] {
  return snap.native?.executions.filter(isNativeMember) ?? [];
}

export function runningNativeMembers(snap: Pick<DashboardSnapshot, "native" | "swarm">): NativeExecution[] {
  return snap.swarm?.status === "active" ? nativeMembers(snap).filter((x) => x.state === "running") : [];
}

/** Project summaries, not chat messages. No board seq, mentions, Markdown, or dispatch side effects. */
export function nativeBoardActivity(snap: Pick<DashboardSnapshot, "native">) {
  return nativeMembers(snap).flatMap((x) => {
    const entries: Array<{ created_at: number; execution: NativeExecution; sender: string;
      category: "brief" | "result" | "alert" | "update"; text: string }> = [];
    const add = (time: number, category: typeof entries[number]["category"], text: string) =>
      entries.push({ created_at: time, execution: x, sender: `native:${x.id}`, category, text });
    const unique = new Map<string, NativeEvent>();
    for (const e of [...(x.highlights ?? []), ...x.events]) unique.set(`${e.source}:${e.event_id}`, e);
    const events = [...unique.values()].sort((a, b) => a.created_at - b.created_at || (a.row_id ?? 0) - (b.row_id ?? 0));
    const reports = events.filter((e) => e.source === "self_report" && e.summary?.trim());
    const start = reports.find((e) => e.kind === "started");
    const origin = x.origin === "delegated" ? words("原生委派", "Native delegation") : words("宿主发现", "Host observed");
    add(x.started_at, "brief", start ? `${origin} · ${start.summary}` : origin);
    for (const progress of reports.filter((e) => e.kind === "progress").slice(-2)) {
      add(progress.created_at, "update", progress.summary!);
    }
    const messages = events.filter((e) => e.kind === "tool_completed" && /^(?:collaboration[._:]*)?send_message$/i.test(e.tool ?? ""));
    const count = x.message_calls?.count ?? new Set(messages.map((event) => event.event_id)).size;
    const lastAt = x.message_calls?.last_at ?? messages.at(-1)?.created_at;
    if (count && lastAt != null) add(lastAt, "update",
      words(`记录到 ${count} 次 send_message 调用，工具记录不含正文。`, `${count} send_message calls observed; tool records exclude message text.`));
    if (x.state !== "running" && x.state !== "reserved") {
      const end = reports.findLast((e) => e.kind === x.state);
      add(end?.created_at ?? x.ended_at ?? x.updated_at, x.state === "completed" ? "result" : "alert",
        [nativeStateLabel(x.state), end?.summary, words(`${x.model_requests} 次请求 · ${x.tool_calls} 次工具调用`,
          `${x.model_requests} requests · ${x.tool_calls} tool calls`), nativeUsageLabel(x)].filter(Boolean).join(" · "));
    }
    return entries;
  });
}

/** Keep an expanded window only when it overlaps the refreshed tail. Never skip a missing page. */
export function mergeNativeWindow(snap: DashboardSnapshot, previous?: DashboardSnapshot,
  older?: { id: string; before: number; page: NativeEventPage }): DashboardSnapshot {
  if (!snap.native || !snap.swarm) return snap;
  const prior = previous?.swarm?.id === snap.swarm.id && previous.native?.host === snap.native.host
    ? previous.native.executions : [];
  let changed = false;
  const executions = snap.native.executions.map((x) => {
    const last = prior.find((y) => y.id === x.id && y.agent_id === x.agent_id);
    const page = older?.id === x.id && older.before === x.next_before ? older.page
      : last && last.events.length > x.events.length && last.events.some((e) => e.row_id != null && e.row_id === x.events[0]?.row_id) ? last : null;
    if (!page || !page.events.length) return x;
    const first = x.events[0]?.row_id;
    if (first == null) return x;
    const prefix = page.events.filter((e) => e.row_id != null && e.row_id < first);
    if (!prefix.length) return x;
    changed = true;
    return { ...x, events: [...prefix, ...x.events], next_before: page.next_before };
  });
  // A host may serve the new HTML before its long-lived process reloads. Old
  // snapshots can still project the events they contain, never invented history.
  const needsProjection = snap.dispatch_graph && (previous?.dispatch_graph === snap.dispatch_graph && previous.native !== snap.native
    || snap.dispatch_graph.summary.native_count == null && executions.some(isNativeMember));
  if (!changed && !needsProjection) return snap;
  const native = { ...snap.native, executions, truncated: changed ? executions.some((x) => x.next_before != null) : snap.native.truncated };
  return { ...snap, native, ...(snap.dispatch_graph ? { dispatch_graph: withNativeGraph(snap.dispatch_graph, native) } : {}) };
}

export function nativeStateLabel(state: NativeExecution["state"]): string {
  switch (state) {
    case "reserved": return words("已登记", "Registered");
    case "running": return words("执行中", "Running");
    case "stopped": return words("已停止", "Stopped");
    case "completed": return words("已完成", "Completed");
    case "cancelled": return words("已取消", "Cancelled");
    case "failed": return words("失败", "Failed");
    case "unconfirmed": return words("结果未核实", "Outcome unverified");
    case "disconnected": return words("连接中断", "Disconnected");
  }
}

function sourceLabel(source: NativeExecution["source"]): string {
  return source === "host_hook" ? "Hook" : words("主 Agent 回报", "Host report");
}

export function nativeUsageLabel(execution: NativeExecution, precise = false): string {
  const usage = execution.usage;
  const tokens = usage.known_tokens ?? usage.reported_tokens;
  if (tokens === null) return words("用量未知", "Usage unknown");
  const scope = usage.known_tokens !== null
    ? usage.accuracy === "exact" ? words("已采样请求", "observed requests") : words("部分", "partial")
    : usage.accuracy === "unknown" || usage.accuracy === "reported"
      ? words("宿主报告", "Host reported")
      : words("部分", "partial");
  return `${precise ? tokens.toLocaleString("en-US") : number(tokens)} tokens · ${scope}`;
}

function eventLabel(kind: string): string {
  const labels: Record<string, [string, string]> = {
    started: ["开始", "Started"], stopped: ["停止", "Stopped"], completed: ["完成", "Completed"],
    cancelled: ["取消", "Cancelled"], failed: ["失败", "Failed"], progress: ["进度", "Progress"],
    tool_started: ["工具开始", "Tool started"], tool_completed: ["工具完成", "Tool completed"],
    model_request: ["模型请求", "Model request"], model_result: ["模型返回", "Model result"],
    disconnected: ["连接中断", "Disconnected"],
  };
  const item = labels[kind];
  return item ? words(item[0], item[1]) : esc(kind);
}

function receiptLabel(control: NativeControl, execution: NativeExecution): string {
  if (control.state === "rejected") return words("宿主未接受", "Host rejected");
  if (control.kind === "stop" && ["completed", "cancelled", "stopped", "failed"].includes(execution.state)) {
    // A terminal result settles a stop, but does not prove that a message was read
    // or that the request caused a concurrent completion.
    const prefix = control.state === "acknowledged" ? words("已接收", "Received") : words("未确认接收", "Not acknowledged");
    return `${prefix} · ${nativeStateLabel(execution.state)}`;
  }
  if (control.state === "requested") return words("请求已提交，等待处理", "Requested; awaiting handling");
  return control.kind === "message" ? words("宿主已接收，未确认已读", "Host accepted; read status unknown")
    : words("已接收，执行结果待确认", "Received; outcome pending");
}

function controlsMarkup(execution: NativeExecution, enabled: boolean): string {
  const latest = [...execution.controls].reverse();
  const canAct = enabled && execution.origin === "delegated" && Boolean(execution.agent_id) && execution.state === "running";
  const stopAlreadyRequested = hasNativeStopRequest(execution);
  if (!canAct && !latest.length) return "";
  const messageInputId = `native-message-${execution.id}`;
  return `<div class="native-controls">
    ${canAct && !stopAlreadyRequested ? `<button type="button" class="btn btn-sm-pad" data-action="native-stop" data-execution="${esc(execution.id)}">${words("请求停止", "Request stop")}</button>` : ""}
    ${canAct ? `<label class="native-message-field"><span class="sr-only">${words("追加给原生子 Agent 的消息", "Message for native subagent")}</span>
      <textarea id="${esc(messageInputId)}" rows="1" maxlength="4000" data-native-message="${esc(execution.id)}" placeholder="${words("追加指令…", "Add a message…")}" aria-label="${words("追加给原生子 Agent 的消息", "Message for native subagent")}"></textarea>
      <button type="button" class="btn btn-sm-pad" data-action="native-message" data-execution="${esc(execution.id)}">${words("发送", "Send")}</button>
    </label>${execution.message_count != null ? `<small class="muted">${words("追加指令会保留在本席会话中。宿主接收不代表成员已读。", "Follow-ups stay in this conversation. Host acceptance does not imply the agent read them.")}</small>` : ""}` : ""}
    ${latest.length ? `<div class="native-control-receipts">${latest.map((item) => `<span class="badge">${item.kind === "stop" ? words("停止", "Stop") : words("消息", "Message")} · ${receiptLabel(item, execution)}</span>`).join("")}</div>` : ""}
  </div>`;
}

function originLabel(origin: NativeExecution["origin"]): string {
  switch (origin) {
    case "main": return words("主 Agent", "Main agent");
    case "observed": return words("宿主发现", "Host observed");
    case "delegated": return words("Poly Swarm 委派", "Poly Swarm delegated");
  }
}

function renderEventList(events: NativeEvent[], full = true): string {
  return `<ol class="native-event-list">${events.map((event) => `<li><span class="native-event-kind">${event.status === "awaiting_host" ? words("待核实", "Unverified") : eventLabel(event.kind)}</span><span>${esc(event.summary ?? event.tool ?? event.status ?? event.model ?? "")}${event.usage?.total_tokens != null ? ` · ${esc(full ? event.usage.total_tokens.toLocaleString("en-US") : number(event.usage.total_tokens))} tokens${event.usage.scope === "unknown" ? words("（未计入）", " (excluded)") : ["session_cumulative", "agent_inclusive"].includes(event.usage.scope) ? words("（累计对照）", " (reference)") : ""}` : ""}</span><span class="native-event-source">${sourceLabel(event.source)}</span><time>${esc(new Date(event.created_at).toLocaleTimeString([], { hour12: false }))}</time></li>`).join("")}</ol>`;
}

function executionMarkup(execution: NativeExecution, index: number, enabled: boolean, full = false, chatHtml?: string, traceTurn?: string): string {
  const events = execution.events.slice(full ? 0 : -6).filter((e) => !traceTurn || e.turn_id === traceTurn).reverse();
  const duration = Math.max(0, (execution.ended_at ?? execution.updated_at) - execution.started_at);
  return `<article class="native-execution" data-native-card="${esc(execution.id)}">
    <header class="native-execution-head">
      <span class="native-execution-index">${index < 0 ? "·" : esc(index + 1)}</span>
      <div class="native-execution-title">${full ? "" : `<strong>${esc(execution.name || execution.agent_id || words("未命名 Agent", "Unnamed agent"))}</strong>`}
        <span class="muted">${esc(nativeHostLabel(execution.host))} · ${originLabel(execution.origin)}${execution.agent_id && execution.origin !== "main" ? ` · <span title="${esc(execution.agent_id)}">${esc(execution.agent_id.slice(-12))}</span>` : ""}${execution.parent_agent_id ? ` · ${words("父级", "parent")} ${esc(execution.parent_agent_id)}` : ""}</span>
      </div>
      <span class="badge native-state native-state-${esc(execution.state)}">${execution.origin === "main" ? words("调用记录", "Invocation log") : nativeStateLabel(execution.state)}</span>
    </header>
    <div class="native-execution-metrics">
      <span>${words("请求模型", "Requested model")}: ${execution.requested_model ? esc(execution.requested_model) : words("未知", "unknown")}</span>
      <span>${words("实际模型", "Actual model")}: ${execution.actual_model ? esc(execution.actual_model) : words("待确认", "unconfirmed")}</span>
      <span>${esc(nativeUsageLabel(execution, full))}</span>
      <span>${esc(execution.model_requests)} ${words("请求", "requests")}</span>
      <span>${esc(execution.tool_calls)} ${words("工具", "tools")}</span>
      ${execution.usage.reported_credits !== undefined ? `<span>${esc(execution.usage.reported_credits)} ${words("自报积分", "self-reported credits")}</span>` : execution.usage.credits !== undefined && execution.usage.credits !== null ? `<span>${esc(execution.usage.credits)} ${words("积分", "credits")}</span>` : ""}
      ${execution.usage.inclusive_tokens !== null ? `<span title="${words("仅作对照，不计入成员已知用量合计", "Reference only; excluded from exclusive usage totals")}">${words("含子累计（对照）", "Inclusive reference")}: ${esc(number(execution.usage.inclusive_tokens))}</span>` : ""}
      <span>${esc((duration / 1000).toFixed(1))}s</span>
      <span>${sourceLabel(execution.source)}</span>
    </div>
    ${execution.usage.reported_cost_usd !== undefined ? `<div class="native-execution-cost">${words("自报费用", "Self-reported cost")}: $${esc(execution.usage.reported_cost_usd.toFixed(4))}</div>` : execution.usage.cost_usd !== undefined && execution.usage.cost_usd !== null ? `<div class="native-execution-cost">${words("报告费用", "Reported cost")}: $${esc(execution.usage.cost_usd.toFixed(4))}</div>` : ""}
    ${full ? `<div class="native-execution-metrics">${[
      [words("输入", "Input"), execution.usage.input_tokens], [words("输出", "Output"), execution.usage.output_tokens],
      [words("缓存读取", "Cache read"), execution.usage.cache_read_tokens], [words("推理", "Reasoning"), execution.usage.reasoning_tokens],
    ].map(([label, value]) => typeof value === "number" ? `<span>${label}: ${esc(value.toLocaleString("en-US"))}</span>` : "").join("")}</div>` : ""}
    ${traceTurn ? `<div class="native-detail-count"><span>${words("轮次", "Turn")} · ${esc(traceTurn)} · ${events.length} ${words("条已载入", "loaded")}</span>
      <button type="button" class="link-btn" data-action="native-tab" data-mode="trace">${words("查看全部轮次", "All turns")}</button></div>` : ""}
    ${execution.state === "unconfirmed" ? `<p class="native-no-events">${words("仅有主 Agent 回报，缺少宿主执行结果。", "Host report only. The task outcome was not verified.")}</p>` : ""}
    ${chatHtml ?? (events.length ? renderEventList(events, full) : `<p class="native-no-events">${traceTurn ? words("已加载的事件中没有该轮记录。", "No matching events in the loaded history.") : words("宿主尚未提供执行步骤。", "The host has not supplied execution steps.")}</p>`)}
    ${controlsMarkup(execution, enabled)}
  </article>`;
}

export function renderNativeExecutions(
  snapshot: DashboardSnapshot,
  options: { compact?: boolean; controls?: boolean; readonly?: boolean; overviewOnly?: boolean } = {},
): string {
  const native = snapshot.native;
  const observing = Boolean(native && supportsNativeHooks(native.host) && native.observing);
  if (!native || (!native.executions.length && !observing &&
    (!options.controls || !native.can_manage || !supportsNativeHooks(native.host)))) return "";
  if (options.compact) {
    const children = nativeMembers(snapshot);
    if (!children.length) return "";
    const running = runningNativeMembers(snapshot).length;
    return `<section class="native-panel native-panel-compact"><strong>${words("宿主原生 Agent", "Host native agents")} · ${esc(children.length)}</strong>
      <span>${esc(running)} ${words("执行中", "running")} · ${native.totals.known_tokens === null ? words("用量未知", "Usage unknown") : `${esc(number(native.totals.known_tokens))} tokens`} · ${esc(native.totals.unknown_exec_count)} ${words("项未实测", "unmeasured")}${native.totals.reported_tokens !== null ? ` · ${words("自报", "reported")} ${number(native.totals.reported_tokens)} tokens` : ""}</span>
      <span>${children.slice(0, 5).map((x) => `${esc(x.name)} · ${nativeStateLabel(x.state)}`).join(" / ")}${children.length > 5 ? " …" : ""}</span></section>`;
  }
  const controlsEnabled = options.controls === true && native.can_manage && options.readonly !== true && snapshot.swarm?.status === "active";
  const entries = native.executions.filter((x) => !options.overviewOnly || !isNativeMember(x)).sort((a, b) => b.updated_at - a.updated_at);
  const members = nativeMembers(snapshot);
  const partial = native.totals.known_tokens !== null && native.totals.exact_exec_count < members.length;
  const total = native.totals.known_tokens === null ? words("用量未知", "Usage unknown")
    : `${native.totals.known_tokens.toLocaleString("en-US")} tokens${partial ? words("（部分）", " (partial)") : ""}`;
  const requests = members.reduce((n, x) => n + x.model_requests, 0);
  const tools = members.reduce((n, x) => n + x.tool_calls, 0);
  return `<section class="native-panel" aria-label="${words("宿主原生 Agent", "Host native agents")}">
    <header class="native-panel-head"><div><h3>${words("宿主原生 Agent", "Host native agents")}</h3>
      <p class="muted">${esc(nativeHostLabel(native.host))} · ${esc(members.length)} ${words("个执行实例", "executions")} · ${words(`记录到 ${requests} 次请求、${tools} 次工具调用`, `${requests} requests and ${tools} tool calls observed`)} · ${esc(total)} · ${esc(native.totals.unknown_exec_count)} ${words("项未实测", "unmeasured")}</p></div>
      ${native.truncated ? `<span class="badge">${words("仅显示近期", "Recent items only")}</span>` : ""}
      ${options.controls === true && supportsNativeHooks(native.host) && native.can_manage && options.readonly !== true && snapshot.swarm?.status === "active"
        ? `<div class="native-options"><button type="button" class="btn btn-sm-pad" data-action="native-observe-toggle" aria-pressed="${native.observing}" data-enabled="${!native.observing}">${native.observing ? words("停止自动观测", "Stop observation") : words("开启本波次观测", "Observe this wave")}</button>
        ${native.host === "codex" && native.observing && native.capture_replies != null ? `<button type="button" class="btn btn-sm-pad" data-action="native-capture-toggle" aria-pressed="${native.capture_replies}" data-enabled="${!native.capture_replies}">${native.capture_replies ? words("停止自动记录回复", "Stop saving replies") : words("本波次自动记录子席回复", "Save child replies this wave")}</button>` : ""}</div>` : ""}
    </header>
    ${options.overviewOnly && native.executions.length ? entries.map((x) => `<button type="button" class="link-btn native-other" data-action="open-native-detail" data-native-id="${esc(x.id)}">${x.origin === "main" ? words("主会话调用记录", "Main agent calls") : words("待绑定预留", "Unbound reservation")} · ${esc(x.name)} ›</button>`).join("")
      : !entries.length ? `<p class="native-empty">${observing ? words("正在等待宿主原生 Agent 事件。", "Waiting for native agent events from the host.") : words("当前波次没有原生 Agent 记录。", "No native agent records for this wave.")}</p>`
      : `<div class="native-execution-list">${entries.map((entry, index) => executionMarkup(entry, index, controlsEnabled)).join("")}</div>`}
  </section>`;
}

export function renderNativeDetail(snap: DashboardSnapshot, id: string, readOnly: boolean, loading: boolean,
  chat: NativeChatWindow = { mode: "chat" }, expanded: ReadonlySet<string> = new Set()): string {
  const x = snap.native?.executions.find((row) => row.id === id);
  if (!x) return "";
  const index = nativeMembers(snap).indexOf(x);
  const showChat = isNativeMember(x) && chat.mode === "chat";
  const chatHtml = showChat ? renderNativeChat(x, chat, expanded, buildMentionLabelMap(snap.workers ?? [], snap.staff_roster), renderEventList) : undefined;
  const count = x.event_count == null ? "" : ` · ${x.events.length} / ${x.event_count}`;
  return `<div class="drawer-scrim native-detail-scrim" data-action="close-native-detail">
    <section class="panel-card native-detail" role="dialog" aria-modal="true" aria-labelledby="native-detail-title" tabindex="-1">
      <header class="section-head"><h2 class="section-title" id="native-detail-title">${esc(x.name)}</h2>
        <nav class="top-nav" aria-label="${words("原生执行详情", "Native execution")}">
          ${isNativeMember(x) ? `<button type="button" class="nav-tab ${showChat ? "active" : ""}" data-action="native-tab" data-mode="chat" aria-pressed="${showChat}">${esc(t("conversation"))}</button>` : ""}
          <button type="button" class="nav-tab ${showChat ? "" : "active"}" data-action="native-tab" data-mode="trace" aria-pressed="${!showChat}">${esc(t("trace"))}${esc(count)}</button>
        </nav>
        <button type="button" class="btn btn-icon" data-action="close-native-detail" aria-label="${words("关闭", "Close")}">×</button></header>
      ${executionMarkup(x, index, canManageNativeExecution(snap, x, readOnly), true, chatHtml, showChat ? undefined : chat.traceTurn)}
      ${!showChat && x.next_before != null ? `<button class="btn" type="button" data-action="older-native-events" data-native-id="${esc(x.id)}" ${loading ? "disabled" : ""}>${loading ? words("读取中…", "Loading…") : words("加载更早事件", "Load older events")}</button>` : ""}
    </section></div>`;
}

export function canManageNativeExecution(
  snapshot: DashboardSnapshot,
  execution: NativeExecution,
  history = false,
): boolean {
  const native = snapshot.native;
  return Boolean(native?.can_manage && !history && !snapshot.read_only_reason && snapshot.swarm?.status === "active" &&
    execution.origin === "delegated" && execution.state === "running" && execution.agent_id);
}

export function hasNativeStopRequest(execution: NativeExecution): boolean {
  return execution.controls.some((control) => control.kind === "stop" && control.state !== "rejected");
}

export function renderNativeOverview(snapshot: DashboardSnapshot): string {
  const rows = snapshot.native_overview;
  if (!rows?.length) return "";
  const executions = rows.reduce((sum, row) => sum + row.executions, 0);
  const known = rows.reduce((sum, row) => sum + (row.known_tokens ?? 0), 0);
  const hasKnown = rows.some((row) => row.known_tokens !== null);
  const unknown = rows.reduce((sum, row) => sum + row.unknown_exec_count, 0);
  return `<section class="native-overview panel-card" aria-label="${words("跨宿主 Agent 用量", "Cross-host agent usage")}">
    <header class="section-head"><div><h2 class="section-title">${words("原生 Agent · 跨宿主概览", "Native agents · cross-host overview")}</h2>
      <p class="muted">${words("原生与外部用量分列；未知项不按零计。", "Native and external usage are separate; unknown is not zero.")}</p></div>
      <span class="badge">${esc(executions)} ${words("个执行", "executions")}</span></header>
    <div class="native-overview-grid">${rows.map((row) => `<article class="native-host-row">
      <strong>${esc(nativeHostLabel(row.host))}</strong><span class="badge">${row.status === "ok" ? words("已连接", "Connected") : row.status === "legacy" ? words("旧版数据", "Legacy data") : words("不可用", "Unavailable")}</span>
      <small>${esc(row.executions)} ${words("原生 Agent", "native agents")} · ${row.known_tokens === null ? words("用量未知", "usage unknown") : `${number(row.known_tokens)} ${words("已知 tokens", "known tokens")}`}</small>
      <small>${words("外部", "External")}: ${row.external_tokens === null ? words("未知", "unknown") : `${number(row.external_tokens)} tokens`} · ${esc(row.external_turns)} ${words("轮次", "turns")} · ${esc(row.external_estimated_turns)} ${words("估算轮次", "estimated turns")}</small>
      ${row.unknown_exec_count ? `<small class="native-unknown">${esc(row.unknown_exec_count)} ${words("个 Agent 用量未知", "agents with unknown usage")}</small>` : ""}
      ${row.reported_tokens !== null ? `<small>${words("宿主报告", "Host reported")}: ${number(row.reported_tokens)} tokens</small>` : ""}
    </article>`).join("")}</div>
    <footer class="native-overview-foot">${words("已知原生用量", "Known native usage")}: ${hasKnown ? `${number(known)} tokens` : words("暂无", "none reported")} · ${esc(unknown)} ${words("个用量未知", "unknown usage")}</footer>
  </section>`;
}

const nativeBusy = new Set<string>();
export function beginNativeAction(key: string): boolean {
  if (nativeBusy.has(key)) return false;
  nativeBusy.add(key);
  return true;
}
export function endNativeAction(key: string): void { nativeBusy.delete(key); }
