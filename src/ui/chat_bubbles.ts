import { getLanguage } from "./i18n.js";
import { esc, renderMarkdown } from "./markdown.js";

const tr = (zh: string, en: string) => getLanguage() === "en" ? en : zh;

/** Shared by CLI turns and host-native messages. Never interpolate a caller's raw HTML. */
export function renderChatPrompt(label: string, body: string, key: string, expanded: boolean, mentionLabels?: ReadonlyMap<string, string>): string {
  const long = body.length > 260;
  const shown = long && !expanded ? `${body.slice(0, 260)}...` : body;
  return `<div class="chat-prompt-wrap">
<div class="chat-prompt-label">${esc(label)}</div>
<div class="chat-prompt-bubble md-body">${renderMarkdown(shown, { mentionLabels })}${long
    ? `<div style="margin-top:4px;"><button type="button" class="link-btn" data-action="toggle-expand" data-key="${esc(key)}" aria-expanded="${expanded}">${expanded ? tr("收起", "Collapse") : tr("展开全文", "Show more")}</button></div>` : ""}</div>
</div>`;
}

export function renderChatText(text: string, key: string, expanded: boolean, mentionLabels?: ReadonlyMap<string, string>): string {
  const action = expanded ? tr("收起文字", "Collapse text") : tr("展开文字", "Expand text");
  return `<div class="chat-text-block">
<button type="button" data-action="toggle-expand" class="link-btn chat-text-toggle" data-key="${esc(key)}" aria-expanded="${expanded}" aria-label="${action}">
${expanded ? `<span aria-hidden="true">⌃</span>` : `<span>${action} ⌄</span>`}
</button>
${expanded ? `<div class="chat-prose md-body">${renderMarkdown(text, { mentionLabels })}</div>` : ""}
</div>`;
}
