import { nativeHostLabel, requiresHostConfirmation, type NativeEvent, type NativeExecution, type NativeMessage, type NativeMessagePage } from "../shared/native.js";
import { renderEmployeeAvatarSvg } from "./avatars_3d.js";
import { renderChatPrompt, renderChatText } from "./chat_bubbles.js";
import { getLanguage, t } from "./i18n.js";
import { esc } from "./markdown.js";

const tr = (zh: string, en: string) => getLanguage() === "en" ? en : zh;
const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour12: false });

/** Owned by one open detail only. Never attach bodies to the shared dashboard snapshot. */
export interface NativeChatWindow {
  mode: "chat" | "trace";
  traceTurn?: string;
  page?: NativeMessagePage;
  loadedCount?: number;
  loading?: boolean;
  failed?: boolean;
}

export function mergeNativeMessages(current: NativeMessagePage | undefined, page: NativeMessagePage, before?: number): NativeMessagePage {
  if (before !== undefined) {
    if (!current || current.next_before !== before || current.messages[0]?.row_id !== before ||
      !page.messages.length || page.messages.some((m) => m.row_id >= before)) throw new Error("Invalid conversation cursor");
    return { messages: [...page.messages, ...current.messages], next_before: page.next_before };
  }
  const first = page.messages[0]?.row_id;
  if (!current || !page.next_before || !first) return page;
  const overlap = current.messages.findIndex((m) => m.row_id === first);
  // A disjoint tail must keep its own cursor instead of silently jumping a gap.
  if (overlap < 1) return page;
  return { messages: [...current.messages.slice(0, overlap), ...page.messages], next_before: current.next_before };
}

function messageSource(x: NativeExecution, message: NativeMessage): string {
  if (message.source === "host_hook") return tr("Codex Hook · 停止时回复", "Codex Hook · last reply at stop");
  if (message.source === "self_report") return tr("主 Agent 回报", "Host report");
  const state = x.controls.find((c) => c.id === message.event_id)?.state ?? message.control_state;
  if (state === "rejected") return tr("工作台 · 宿主已拒绝", "Workbench · rejected by host");
  if (state === "acknowledged") return tr("工作台 · 宿主已接收，未确认已读", "Workbench · host accepted, read status unknown");
  return tr("工作台 · 未确认接收", "Workbench · awaiting host receipt");
}

function renderMessage(x: NativeExecution, message: NativeMessage, expanded: ReadonlySet<string>, mentions: ReadonlyMap<string, string>, both: boolean): string {
  const source = both ? `${nativeHostLabel(x.host)} Hook + ${tr("主 Agent 回报", "host report")}` : messageSource(x, message);
  const key = `native:${x.id}:${message.row_id}`;
  const footer = `<div class="native-chat-actions">${message.trigger_seq ? `<button type="button" class="link-btn" data-action="scroll-seq" data-seq="${esc(message.trigger_seq)}">${tr("关联群聊", "Board")} #${esc(message.trigger_seq)} ↗</button>` : ""}
    <button type="button" class="link-btn" data-action="native-copy" data-message-id="${esc(message.row_id)}">${tr("复制原文", "Copy text")}</button></div>`;
  if (message.kind === "task" || message.kind === "follow_up") {
    const label = message.kind === "task" ? tr("任务指令", "Task") : tr("追加指令", "Follow-up");
    return `${renderChatPrompt(`${label} · ${source} · ${time(message.created_at)}`, message.text, key, expanded.has(key), mentions)}${footer}`;
  }
  const model = x.actual_model || undefined;
  return `<div class="chat-reply-card">
    <div class="chat-reply-head"><span class="chat-reply-who">${renderEmployeeAvatarSvg({ backend: x.host === "antigravity" || x.host === "gemini-app" ? "agy" : x.host, model, name: x.name, size: 34 })}
      <strong>${esc(x.name)}</strong>${model ? `<span class="model-tag">${esc(model)}</span>` : ""}</span>
      <span class="badge">${message.kind === "final" ? tr("最终回复", "Final reply") : tr("可见回复", "Visible reply")}</span></div>
    ${renderChatText(message.text, key, !expanded.has(key), mentions)}
    <div class="turn-footer"><span>${esc(source)} · ${esc(time(message.created_at))}</span>${footer}</div></div>`;
}

export function renderNativeChat(x: NativeExecution, chat: NativeChatWindow, expanded: ReadonlySet<string>,
  mentions: ReadonlyMap<string, string>, renderEvents: (events: NativeEvent[]) => string): string {
  const page = chat.page;
  const turns = new Map<string | number, NativeMessage[]>();
  for (const m of page?.messages ?? []) {
    // Receipts can change after this page was read. Never infer a turn from
    // the next reply, a matching string, or the control's UUID.
    const receipt = m.source === "workbench" ? x.controls.find((c) => c.id === m.event_id) : undefined;
    const key = receipt?.turn_id ?? m.turn_id ?? m.row_id;
    const group = turns.get(key) ?? [];
    group.push(m);
    turns.set(key, group);
  }
  const older = page?.next_before != null && !chat.failed
    ? `<button type="button" class="link-btn" data-action="older-native-messages" ${chat.loading ? "disabled" : ""}>${tr("加载更早会话", "Load earlier messages")}</button>` : "";
  const status = chat.failed ? `<div role="alert" class="chat-error-box">${tr("会话读取失败，可查看执行流程或重试。", "Conversation unavailable. Inspect the trace or retry.")}
    <button type="button" class="link-btn" data-action="retry-native-messages">${tr("重试", "Retry")}</button></div>`
    : chat.loading ? `<div class="muted" role="status">${tr("正在读取会话…", "Loading conversation…")}</div>` : "";
  if (!turns.size) {
    if (status) return status;
    const events = new Map([...(x.highlights ?? []), ...x.events].filter((e) => e.source === "self_report" && e.summary)
      .map((e) => [e.event_id, e]));
    const notes = [...events.values()].sort((a, b) => a.created_at - b.created_at || (a.row_id ?? 0) - (b.row_id ?? 0));
    return `<div class="native-chat-empty"><strong>${tr("未记录会话原文", "No conversation text recorded")}</strong>
      <p>${notes.length ? tr("以下仅为主 Agent 的活动摘要，不是对话原文。", "These are host summaries, not verbatim messages.")
        : tr("宿主未提供可展示的消息，可切换到执行流程查看已记录的活动。", "The host provided no visible messages. See the trace for recorded activity.")}</p>
      ${notes.map((e) => `<div><time>${esc(time(e.created_at))}</time> ${esc(e.summary)}</div>`).join("")}</div>`;
  }
  const activity = new Map<string, NativeEvent[]>();
  for (const e of x.events) {
    if (!e.turn_id || !["tool_started", "tool_completed", "model_request", "model_result"].includes(e.kind)) continue;
    const steps = activity.get(e.turn_id) ?? [];
    steps.push(e);
    activity.set(e.turn_id, steps);
  }
  const hasReply = page?.messages.some((m) => m.kind === "reply" || m.kind === "final");
  const outcome = !requiresHostConfirmation(x.host) || !hasReply ? ""
    : x.state === "failed" ? tr("回复已保留，本次执行失败。", "Reply retained. The task failed.")
      : x.state === "running" ? tr("已收到回复，执行结果待确认。", "Reply received. Awaiting the task result.") : "";
  return `<div class="chat-feed native-chat">${status}${outcome ? `<p role="status" class="native-no-events">${outcome}</p>` : ""}${older}${[...turns].map(([id, messages]) => {
    if (typeof id === "number") return `<section class="chat-turn">
      <div class="native-turn-heading">${tr("工作台追加请求 · 未关联轮次", "Workbench follow-up · no linked turn")}</div>
      ${renderMessage(x, messages[0]!, expanded, mentions, false)}</section>`;
    const prompt = messages.some((m) => m.kind === "task" || m.kind === "follow_up");
    const replies = messages.filter((m) => m.kind === "reply" || m.kind === "final");
    // Match only an exact duplicate of a stop reply in this very turn. Repeated prompts/other turns are distinct.
    const hook = replies.find((m) => m.source === "host_hook");
    const duplicate = hook && replies.findLast((m) => m.source === "self_report" && m.text === hook.text);
    const visible = messages.filter((m) => m !== duplicate)
      .sort((a, b) => Number(b.kind === "task") - Number(a.kind === "task"));
    const steps = activity.get(id);
    const key = `native-activity:${x.id}:${id}`;
    const open = expanded.has(key);
    const activityHtml = steps?.length ? `<div class="tool-group">
      <button type="button" class="tool-toggle" data-action="toggle-expand" data-key="${esc(key)}" aria-expanded="${open}">
        <strong>${tr("工具与模型活动 · 已载入", "Tool and model activity · loaded")} ${steps.length}</strong>
        <span aria-hidden="true">${open ? "⌃" : "⌄"}</span></button>
      ${open ? `<div class="tool-group-list">${renderEvents(steps)}</div>` : ""}</div>` : "";
    const bubbles = visible.map((m) => m === hook && duplicate ? renderMessage(x, {
      ...m, kind: duplicate.kind, trigger_seq: duplicate.trigger_seq,
    }, expanded, mentions, true) : renderMessage(x, m, expanded, mentions, false));
    const firstReply = visible.findIndex((m) => m.kind === "reply" || m.kind === "final");
    if (activityHtml) bubbles.splice(firstReply < 0 ? bubbles.length : firstReply, 0, activityHtml);
    return `<section class="chat-turn" data-native-turn="${esc(id)}">
      <div class="native-turn-heading"><span title="${esc(id)}">${tr("轮次", "Turn")} · ${esc(id)}</span>
        <button type="button" class="link-btn" data-action="native-tab" data-mode="trace" data-turn="${esc(id)}">${esc(t("trace"))} ↗</button></div>
      ${prompt ? "" : `<div class="muted">${tr("当前记录中没有本轮任务原文。", "No task text for this turn in the loaded records.")}</div>`}
      ${bubbles.join("")}
      ${replies.length ? "" : `<div class="muted">${tr("本轮暂无可见回复。", "No visible reply for this turn yet.")}</div>`}
    </section>`;
  }).join("")}</div>`;
}
