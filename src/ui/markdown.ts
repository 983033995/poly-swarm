/**
 * Minimal zero-dependency XSS-safe Markdown renderer for worker conversation bubbles.
 * Raw HTML is always escaped before controlled markup is emitted.
 */

export function esc(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface MarkdownRenderOptions {
  mentionLabels?: ReadonlyMap<string, string>;
  resolveImageUrl?: (rawSrc: string) => string | null;
  isLazyImagePath?: (rawSrc: string) => boolean;
}

const SAFE_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export function isSafeWorkspaceImageRef(rawSrc: string): boolean {
  const trimmed = (rawSrc ?? "").trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (/[\u0000-\u001f"'<>\\]/.test(trimmed)) return false;
  if (trimmed.startsWith("//") || URL_SCHEME_RE.test(trimmed)) return false;
  return SAFE_IMAGE_EXT_RE.test(trimmed);
}

export function isSafeRenderedImageUrl(url: string): boolean {
  const trimmed = (url ?? "").trim();
  if (!trimmed || /[\s"'<>\\]/.test(trimmed)) return false;
  if (trimmed.startsWith("/api/swarm-media?")) return true;
  return /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed);
}

function buildBoardImageCard(
  rawSrc: string,
  escapedAltOrCaption: string,
  opts?: MarkdownRenderOptions,
): string | null {
  const trimmed = rawSrc.trim();
  if (!trimmed || trimmed.includes("&") || /[\u0000-\u001f"'<>\\]/.test(trimmed)) {
    return null;
  }
  const caption = escapedAltOrCaption.trim() || esc(trimmed.split("/").pop() || trimmed);
  const resolved = opts?.resolveImageUrl?.(trimmed) ?? null;
  if (resolved) {
    if (!isSafeRenderedImageUrl(resolved)) return null;
    return `<figure class="board-img-card"><img class="board-img" src="${esc(resolved)}" alt="${caption}" loading="lazy" /><figcaption>${caption}</figcaption></figure>`;
  }
  if (opts?.isLazyImagePath?.(trimmed)) {
    return `<figure class="board-img-card is-loading" data-board-img-path="${esc(trimmed)}"><span class="board-img-placeholder">${caption}</span></figure>`;
  }
  return null;
}

function renderInline(raw: string, opts?: MarkdownRenderOptions): string {
  const codeTokens: string[] = [];
  const wantsImages = Boolean(opts?.resolveImageUrl || opts?.isLazyImagePath);
  const escaped = esc(raw);
  const withCodeHolders = escaped.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codeTokens.length;
    if (wantsImages && isSafeWorkspaceImageRef(code)) {
      const card = buildBoardImageCard(code, code, opts);
      if (card) {
        codeTokens.push(card);
        return `\uE000CODE${idx}\uE001`;
      }
    }
    codeTokens.push(`<code class="inline-code">${code}</code>`);
    return `\uE000CODE${idx}\uE001`;
  });

  const withImageHolders = wantsImages
    ? withCodeHolders.replace(/!\[([^\]\n]{0,200})\]\(([^)\s\n]+)\)/g, (full, alt: string, src: string) => {
        const card = buildBoardImageCard(src, alt, opts);
        if (!card) return full;
        const idx = codeTokens.length;
        codeTokens.push(card);
        return `\uE000CODE${idx}\uE001`;
      })
    : withCodeHolders;

  let formatted = withImageHolders
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w\\*])\*([^*\n]+)\*(?=[^\w*]|$)/g, "$1<em>$2</em>")
    .replace(
      /\[(review_pass|review_fail|done|blocked|update|brief|stall|plan_frozen)\]/g,
      '<span class="md-tag md-tag-$1">[$1]</span>',
    )
    .replace(
      /(^|[^a-zA-Z0-9._-])(@([a-zA-Z0-9#_-]{1,31}))/g,
      (_m, pre: string, full: string, bare: string) => {
        const mapped = !bare.startsWith("#") && bare !== "all" && bare !== "coordinator" && bare !== "user"
          ? opts?.mentionLabels?.get(bare)
          : undefined;
        if (mapped) {
          return `${pre}<span class="md-mention" title="@${bare}">@${esc(mapped)}</span>`;
        }
        return bare.length >= 1 ? `${pre}<span class="md-mention">${full}</span>` : `${pre}${full}`;
      },
    )
    .replace(
      /(^|[^a-zA-Z0-9._@&-])#(\d{1,7})\b/g,
      '$1<button type="button" class="md-seq-ref" data-action="scroll-seq" data-seq="$2">#$2</button>',
    );

  formatted = formatted.replace(/\uE000CODE(\d+)\uE001/g, (_m, idxStr: string) => {
    return codeTokens[Number(idxStr)] ?? "";
  });
  return formatted;
}

function isTableSeparator(line: string): boolean {
  return /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/.test(line.trim());
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function renderBlocksFromLines(text: string, opts?: MarkdownRenderOptions): string {
  const lines = text.split(/\r?\n/);
  const html: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Check placeholder-only fenced code block line
    const fenceMatch = trimmed.match(/^\uE000FENCE(\d+)\uE001$/);
    if (fenceMatch) {
      html.push(trimmed);
      i += 1;
      continue;
    }

    // Headings: # .. ####
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      html.push(`<div class="md-h md-h-${level}">${renderInline(headingMatch[2]!, opts)}</div>`);
      i += 1;
      continue;
    }

    // Blockquotes
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i] ?? "")) {
        quoteLines.push((lines[i] ?? "").replace(/^>\s?/, ""));
        i += 1;
      }
      html.push(
        `<blockquote class="md-quote">${quoteLines.map((l) => renderInline(l, opts)).join("<br />")}</blockquote>`,
      );
      continue;
    }

    // Pipe tables
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? "")) {
      const headers = splitTableRow(line);
      i += 2; // skip header & separator
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i] ?? "";
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        rows.push(splitTableRow(rowLine));
        i += 1;
      }
      const ths = headers.map((h) => `<th>${renderInline(h, opts)}</th>`).join("");
      const trs = rows
        .map(
          (cells) =>
            `<tr>${headers.map((_h, colIdx) => `<td>${renderInline(cells[colIdx] ?? "", opts)}</td>`).join("")}</tr>`,
        )
        .join("");
      html.push(
        `<div class="md-table-wrap"><table class="md-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*[-*]\s+/, ""));
        i += 1;
      }
      html.push(
        `<ul class="md-list">${items.map((item) => `<li>${renderInline(item, opts)}</li>`).join("")}</ul>`,
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      html.push(
        `<ol class="md-list">${items.map((item) => `<li>${renderInline(item, opts)}</li>`).join("")}</ol>`,
      );
      continue;
    }

    // Paragraph until blank line or block boundary
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? "";
      const curTrim = cur.trim();
      if (!curTrim) break;
      if (
        /^\uE000FENCE\d+\uE001$/.test(curTrim) ||
        /^(#{1,4})\s+/.test(cur) ||
        /^>\s?/.test(cur) ||
        /^\s*[-*]\s+/.test(cur) ||
        /^\s*\d+\.\s+/.test(cur) ||
        (cur.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? ""))
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    if (paraLines.length > 0) {
      const renderedPara = paraLines.map((l) => renderInline(l, opts)).join("<br />");
      const tag = renderedPara.includes('<figure class="board-img-card') ? 'div class="md-p md-has-media"' : 'p class="md-p"';
      const closeTag = tag.startsWith("div") ? "div" : "p";
      html.push(`<${tag}>${renderedPara}</${closeTag}>`);
    }
  }

  return html.join("");
}

/**
 * Renders Markdown text to safe HTML without exposing raw HTML tags.
 */
export function renderMarkdown(source: string, opts?: MarkdownRenderOptions): string {
  const input = (source ?? "").replace(/[\uE000\uE001]/g, "");
  if (!input.trim()) return "";

  const fenceBlocks: string[] = [];
  const withFenceHolders = input.replace(
    /```([a-zA-Z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)```/g,
    (_m, lang: string, code: string) => {
      const idx = fenceBlocks.length;
      const cleanCode = code.replace(/\r?\n$/, "");
      const langBar = lang ? `<div class="md-code-lang">${esc(lang)}</div>` : "";
      fenceBlocks.push(
        `<div class="md-code-block">${langBar}<pre class="md-pre"><code>${esc(cleanCode)}</code></pre></div>`,
      );
      return `\n\uE000FENCE${idx}\uE001\n`;
    },
  );

  const rendered = renderBlocksFromLines(withFenceHolders, opts);
  return rendered.replace(/\uE000FENCE(\d+)\uE001/g, (_m, idxStr: string) => {
    return fenceBlocks[Number(idxStr)] ?? "";
  });
}
