/**
 * Shared permission presets and helpers for headless CLI adapters.
 */

/**
 * Grok permission deny rules enforced during strict readonly turns.
 * Combined with `--permission-mode dontAsk` and `--sandbox read-only`, this blocks
 * Write/Edit tools as well as mkdir/touch (which Grok treats as built-in auto-approvals).
 */
export const READONLY_GROK_DENY_RULES: readonly string[] = [
  "Write",
  "Edit",
  "Bash(mkdir:*)",
  "Bash(touch:*)",
];

/**
 * CodeBuddy built-in tools disallowed during strict readonly turns.
 * Disabling Bash alongside file-editing tools removes shell execution entirely.
 */
export const READONLY_CODEBUDDY_DISALLOWED_TOOLS: readonly string[] = [
  "Bash",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
];

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/**
 * Extract the blocked tool or command description from CLI permission-required stderr text.
 */
export function extractBlockedAction(text: string): string | null {
  if (!text) return null;
  const match = /permission required:\s*([\s\S]+?)\s+was not run\b/i.exec(text);
  if (match?.[1]) {
    const cleaned = match[1].replace(/\s+/g, " ").trim();
    return cleaned ? cleaned.slice(0, 200) : null;
  }
  const fallback = /permission required:\s*([^\r\n]+)/i.exec(text);
  if (fallback?.[1]) {
    const cleaned = fallback[1].replace(/\s+/g, " ").trim();
    return cleaned ? cleaned.slice(0, 200) : null;
  }
  return null;
}

/**
 * Decode a JSON byte array (e.g. Grok rawOutput.output) into UTF-8 text without ANSI escapes.
 */
export function decodeByteArrayOutput(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  if (raw.length === 0) return "";
  for (const item of raw) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 0 || item > 255) {
      return null;
    }
  }
  return Buffer.from(raw).toString("utf8").replace(ANSI_ESCAPE_RE, "");
}
