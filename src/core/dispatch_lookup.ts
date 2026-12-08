import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const supported = /\.(?:py|[cm]?[jt]sx?|go|rs|rb|java|kt|cs|swift|c|cc|cpp|h|hpp|sh|vue|svelte)$/i;
const skipped = /(?:^|[._-])(?:secrets?|tokens?|credentials?|private[-_]?keys?)(?:$|[._-])/i;
const excluded = new Set(["node_modules", "vendor", "dist", "build", "target", "__pycache__"]);
const skipEntry = (name: string) => name.startsWith(".") || skipped.test(name) || excluded.has(name);
export const DISPATCH_LOOKUPS = z.array(z.object({
  directory: z.string().max(180).regex(/^(?:\.|[\p{L}\p{N}_-][\p{L}\p{N}_. -]*(?:\/[\p{L}\p{N}_-][\p{L}\p{N}_. -]*)*)$/u),
  symbol: z.string().max(100).regex(/^[A-Za-z_$][\w$]*$/),
})).min(1).max(3);

/** Host-side lookup for workers without a search tool. Return positions, never file content. */
export function dispatchLookupEvidence(cwd: string, queries: z.infer<typeof DISPATCH_LOOKUPS>): string {
  const root = fs.realpathSync(cwd);
  return DISPATCH_LOOKUPS.parse(queries).map(({ directory, symbol }) => {
    const label = `${symbol} in ${directory}`;
    if (directory !== "." && directory.split("/").some(skipEntry)) return `${label}: not scanned (directory excluded)`;
    const start = path.join(root, directory);
    const hits: string[] = [];
    let entries = 0, bytes = 0, partial = false;
    // Symbol grammar permits only $ as a regexp metacharacter.
    const pattern = new RegExp(`(^|[^\\w$])${symbol.replaceAll("$", "\\$")}(?![\\w$])`);
    const scan = (dir: string) => {
      if (fs.realpathSync(dir) !== dir) { partial = true; return; }
      const handle = fs.opendirSync(dir);
      try {
        for (let e = handle.readSync(); e; e = handle.readSync()) {
          if (++entries > 500 || hits.length >= 8 || bytes >= 3_000_000) { partial = true; break; }
          if (skipEntry(e.name)) continue;
          const file = path.join(dir, e.name);
          if (e.isSymbolicLink()) { partial = true; continue; }
          try {
            if (e.isDirectory()) scan(file);
            else if (e.isFile() && supported.test(e.name)) {
              const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
              try {
                const st = fs.fstatSync(fd);
                if (!st.isFile() || st.size > 240_000 || bytes + st.size > 3_000_000) { partial = true; continue; }
                const buffer = Buffer.alloc(st.size);
                const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
                bytes += st.size;
                if (read !== st.size || buffer.includes(0)) { partial = true; continue; }
                const lines = buffer.toString("utf8").split("\n");
                for (let i = 0; i < lines.length; i++) {
                  if (pattern.test(lines[i]!)) hits.push(`${JSON.stringify(path.relative(root, file))}:${i + 1}`);
                  if (hits.length >= 8) { partial = true; break; }
                }
              } finally { fs.closeSync(fd); }
            }
          } catch { partial = true; }
        }
      } finally { handle.closeSync(); }
    };
    try { scan(start); } catch { partial = true; }
    return hits.length ? `${label}: ${hits.join(", ")}${partial ? " (partial scan)" : ""}`
      : `${label}: ${partial ? "no match observed; scan incomplete" : "no match in scanned source files"}`;
  }).join("\n");
}
