// Run locally in the explicitly selected repository. Output goes to the coordinator.
import { execFileSync } from "node:child_process";
import path from "node:path";
const git = (...args) => execFileSync("git", ["--no-replace-objects", "--literal-pathspecs", ...args], { maxBuffer: 2 * 1024 * 1024 });
try {
  const [rev, file, start, end, ...extra] = process.argv.slice(2);
  const first = Number(start), last = Number(end);
  if (extra.length || !/^[\da-f]{7,64}$/i.test(rev ?? "") || !file || /[\\:\x00-\x1f]/.test(file)
    || file.split("/").some(p => !p || [".", "..", ".git"].includes(p))
    || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first || last-first >= 300)
    throw new Error("Usage (from repo root): node worker-source.mjs <commit hex> <tracked path> <first line> <last line>; max 300 lines");
  const root = git("rev-parse","--show-toplevel").toString().trimEnd();
  if (git("rev-parse","--show-prefix").toString().trim()) throw new Error("Run from the selected repository root");
  const commit = git("rev-parse","--verify",rev+"^{commit}").toString().trim();
  const entry = git("ls-tree","-z",commit,"--",file).toString();
  const oid = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)?.[1];
  if (!oid) throw new Error("No regular tracked file at that commit and path");
  if (Number(git("cat-file","-s",oid).toString()) > 2 * 1024 * 1024) throw new Error("Source file exceeds 2 MiB");
  const raw = new TextDecoder("utf-8",{fatal:true}).decode(git("cat-file","blob",oid));
  if (raw.includes("\0")) throw new Error("Expected a text file");
  const lines = raw.replace(/\n$/, "").split("\n");
  if (last > lines.length) throw new Error("Requested range extends past end of file");
  const text = lines.slice(first-1,last).join("\n");
  if (!text.trim() || Buffer.byteLength(text)>16000) throw new Error("Choose a smaller, non-empty excerpt");
  process.stdout.write(JSON.stringify({repo:path.basename(root),commit,path:file,first_line:first,text})+"\n");
} catch (err) { console.error(err.message); process.exitCode=1; }
