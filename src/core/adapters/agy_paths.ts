import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterRunInput } from "./base.js";

// Hints in prose are optional, not a permission mechanism. Only the CLI decides
// access. Keep this separate from the strict, structured required_files check.
const reference = /[a-z][\w+.-]*:\/\/[^\s"'`<>，。；、]+|`[^`\r\n]{1,1024}`|"[^"\r\n]{1,1024}"|'[^'\r\n]{1,1024}'|[\p{L}\p{N}_.@+%~$/-]+/giu;
const filename = /\.[a-z][a-z0-9]{0,11}$/i;
const localRoot = /^\/(?:Volumes|Users|private|tmp|var|opt|home|etc|usr|root|mnt|Library|Applications|System|dev|bin|srv)(?:\/|$)/;
const outside = (relative: string) => relative === ".." || relative.startsWith("../") || path.isAbsolute(relative);
const gitMetadata = /(?:^|\/)\.git(?:\/|$)/i;

/** Screen only the live instruction text. Never rewrite the board, frozen
 * review patch, private source excerpts or material-continuation payload. */
export function screenAgyReadPaths(input: AdapterRunInput): string {
  const { cwd, prompt } = input;
  if (input.formalReview && !input.workspaceBrief) return prompt;
  const { start, end } = input.workspaceBrief ?? { start: 0, end: prompt.length };
  const brief = prompt.slice(start, end);
  let root: string;
  try { root = fs.realpathSync.native(cwd); } catch { return prompt; }

  // Walk prefixes so even a missing leaf under an external mount is excluded.
  // Stop at the link: never open, enumerate or probe its external descendants.
  const checked = new Map<string, "local" | "missing" | "blocked">();
  const inspect = (target: string) => {
    if (/^(?:~|\$HOME)\//.test(target) || target.split("/").includes("..") || gitMetadata.test(target)) return "blocked";
    let relative = target;
    if (path.isAbsolute(target)) {
      relative = path.relative(cwd, target);
      if (outside(relative)) relative = path.relative(root, target);
      if (outside(relative)) return "blocked";
    }
    let cursor = root;
    for (const part of relative.split("/")) {
      if (!part || part === ".") continue;
      cursor = path.join(cursor, part);
      let state = checked.get(cursor);
      if (!state) {
        if (checked.size >= 512) return "blocked";
        try {
          const entry = fs.lstatSync(cursor, { throwIfNoEntry: false });
          state = entry ? "local" : "missing";
          if (entry?.isSymbolicLink()) {
            const real = path.relative(root, fs.realpathSync.native(cursor));
            if (outside(real) || gitMetadata.test(real)) state = "blocked";
          }
        } catch { state = "blocked"; }
        checked.set(cursor, state);
      }
      if (state !== "local") return state;
    }
    return "local";
  };

  let omitted = 0;
  let blockedDirectoryEnd = -1;
  const screen = (literal: string, offset: number): string => {
    const quoted = /^[`"']/.test(literal);
    let target = (quoted ? literal.slice(1, -1) : literal).replace(/\.$/, "");
    const before = brief.slice(Math.max(0, offset - 16), offset);
    const after = offset + literal.length;
    const directoryContext = /^\s*下/.test(brief.slice(after, after + 12)) || /\bunder\s+$/i.test(before);
    if (!directoryContext && !target.includes("/") && !filename.test(target) && !gitMetadata.test(target)) return literal;
    if (/^file:\/\//i.test(target)) {
      try { target = fileURLToPath(target); } catch { omitted++; return "[omitted]"; }
    } else if (/^[a-z][\w+.-]*:\/\//i.test(target) || (target.startsWith("/") &&
        (/\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+$/i.test(before) ||
         (!localRoot.test(target) && !filename.test(target) && !gitMetadata.test(target))))) {
      // Do not redact URLs, API routes or a slash used as punctuation.
      return literal;
    }
    let state = inspect(target);
    // A quote can contain a path with spaces, or a whole sentence. Only
    // tokenize its contents if the quoted string is not itself a known path.
    if (quoted && state === "missing") {
      const inner = literal.slice(1, -1).replace(reference, (part: string, i: number) => screen(part, offset + 1 + i));
      return literal[0] + inner + literal.at(-1);
    }
    // Chinese instructions often have no space before the first component.
    let prefix = "";
    if (state === "missing") {
      prefix = /^\p{Script=Han}+(?=[\w.~$/])/u.exec(target)?.[0] ?? "";
      const suffix = target.slice(prefix.length);
      if (suffix.startsWith("/") && !localRoot.test(suffix)) return literal;
      if (prefix) state = inspect(suffix);
    }
    // “under mount/ see a.jpg, b.jpg and v02/notes.md”: those fragments are
    // not independent starting paths. Keep unrelated local and missing paths.
    if (state === "blocked") {
      if (directoryContext) blockedDirectoryEnd = after;
    } else if (state !== "missing" || !filename.test(target) || blockedDirectoryEnd < 0 || offset - blockedDirectoryEnd > 512 ||
        /[。；;!?！？\n]|\.\s/.test(brief.slice(blockedDirectoryEnd, offset))) return literal;
    omitted++;
    return prefix + "[omitted]";
  };
  const screened = brief.replace(reference, screen);
  if (!omitted) return prompt;
  input.onEvent({ kind: "system", title: "AGY workspace preflight",
    content: `已跳过 ${omitted} 处超出工作区、无法安全解析或依赖该路径的引用。未读取文件内容；如需必读证据，请提供工作区内的普通文件或授权摘录。` });
  return prompt.slice(0, start) +
    "[omitted] = unavailable workspace reference. Do not locate or read it or infer child paths. Use the supplied summary or excerpts, distinguish them from direct observations, and report [blocked] if insufficient.\n" +
    screened + prompt.slice(end);
}
