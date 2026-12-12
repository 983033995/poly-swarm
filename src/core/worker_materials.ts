// The coordinator grants specific read-only material to one seat. A worker can
// request a grant by ID; it cannot nominate another repo, commit, account or URL.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { AdapterRunInput, AdapterRunResult, WorkerAdapter } from "./adapters/base.js";
import { accumulateUsage } from "./adapters/json_helpers.js";

const gitFile = promisify(execFile);
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,47}$/);
const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const scopePath = z.string().min(1).max(512).refine(p =>
  !/[\\:\x00-\x1f]/.test(p) && p.split("/").every(c => c && !c.startsWith(".") &&
    !/(?:^|[ ._@-])(?:secrets?|tokens?|credentials?|private[-_]?keys?)(?:$|[ ._@-])/i.test(c) &&
    !/\.(?:pem|p12|pfx|key|keystore)$/i.test(c)),
  "Expected a non-sensitive relative path");
const blobSource = z.strictObject({
  repo: z.string().regex(/^[\p{L}\p{N}_.-]{1,100}$/u), commit, path: scopePath,
  first_line: z.number().int().positive().max(10000000),
  text: z.string().max(12000).refine(s => !!s.trim() && !s.includes("\0")),
});
export const MATERIAL_GRANTS = z.array(z.union([
  z.strictObject({ id, source: blobSource }),
  z.strictObject({ id, commit, directory: z.union([z.literal("."), scopePath]) }),
])).max(6).refine(g => new Set(g.map(x => x.id)).size === g.length &&
  g.reduce((n,x) => n + ("source" in x ? Buffer.byteLength(x.source.text) : 0), 0) <= 24000,
"Use unique material IDs and no more than 24 KB of private excerpts");
type Grants = z.infer<typeof MATERIAL_GRANTS>;
const needSchema = z.strictObject({ id, path: scopePath.optional(), first_line: z.number().int().positive().max(10000000).optional(),
  last_line: z.number().int().positive().max(10000000).optional(), reason: z.string().trim().min(1).max(300) });
type Need = z.infer<typeof needSchema>;
function inventory(grants: Grants) {
  return "\n\nOptional evidence approved for this seat (not yet delivered): " +
    JSON.stringify(grants.map(g => "source" in g ? {id:g.id, repo:g.source.repo, commit:g.source.commit, path:g.source.path, first_line:g.source.first_line} : g)) +
    '\nIf material is needed, end with ONLY [need] {"id":"grant-id","reason":"what this establishes"}. For a workspace directory grant also supply path (repo-relative), first_line and last_line. Do not request a different account, permission or tool. A host excerpt is not personal tool execution.';
}
async function getMaterial(cwd: string, grant: Grants[number], need: Need, signal?: AbortSignal) {
  if ("source" in grant) {
    if (need.path || need.first_line || need.last_line) throw new Error("Selected excerpt is immutable; request only its ID.");
    return { ...grant.source, origin:"coordinator_excerpt" };
  }
  const {path,first_line:first,last_line:last} = need;
  if (!path || !first || !last || last < first || last-first >= 160 ||
    (grant.directory !== "." && !path.startsWith(grant.directory + "/"))) throw new Error("Requested path or range is outside the approved material.");
  const git = async (args: string[], maxBuffer = 65536) => (await gitFile("git",
    ["--no-replace-objects","--literal-pathspecs",...args], {cwd, encoding:"buffer", timeout:5000,maxBuffer,signal,env:{...process.env,GIT_NO_LAZY_FETCH:"1",GIT_TERMINAL_PROMPT:"0"}})).stdout;
  const entry = (await git(["ls-tree","-z",grant.commit,"--",path])).toString();
  const oid = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)?.[1];
  if (!oid || (await git(["cat-file","-t",grant.commit])).toString().trim() !== "commit") throw new Error("Missing regular file at approved commit.");
  const limit = 2 * 1024 * 1024;
  if (Number((await git(["cat-file","-s",oid])).toString()) > limit) throw new Error("Source exceeds the approved read limit.");
  const text = new TextDecoder("utf-8",{fatal:true}).decode(await git(["cat-file","blob",oid],limit));
  const lines = text.replace(/\n$/, "").split("\n");
  const excerpt = lines.slice(first-1,last).join("\n");
  if (text.includes("\0") || last > lines.length || Buffer.byteLength(excerpt)>12000) throw new Error("Invalid or oversized text range.");
  return {origin:"host_git",commit:grant.commit,path,first_line:first,text:excerpt};
}
function blocked(res: AdapterRunResult, message: string): AdapterRunResult {
  const text = "[blocked] @coordinator 材料待补证：" + message;
  return {...res, ok:false, errorKind:"evidence_missing",errorMessage:text,outputText:text,finalReply:text,structuredJson:undefined};
}
function combined(first: AdapterRunResult, next: AdapterRunResult): AdapterRunResult {
  const a=first.usage, b=next.usage;
  const usage=accumulateUsage(a,b);
  usage.accuracy = a.accuracy === "estimated" || b.accuracy === "estimated" ? "estimated" : a.accuracy === "hook" || b.accuracy === "hook" ? "hook" : "exact";
  if (a.cost_usd == null || b.cost_usd == null) usage.cost_usd=null;
  if (a.provider_credits != null || b.provider_credits != null) {
    // Session counters are cumulative and must not be summed as turn deltas.
    const cumulative = b.provider_credits_scope === "session";
    usage.provider_credits = cumulative ? b.provider_credits : a.provider_credits_scope === "session" ? null : (a.provider_credits ?? 0)+(b.provider_credits ?? 0);
    usage.provider_credits_scope = cumulative ? "session" : "turn";
    usage.provider_credits_status = a.provider_credits == null || b.provider_credits == null || a.provider_credits_status === "partial" || b.provider_credits_status === "partial" ? "partial":"known";
  }
  return {...next,usage,usageSnapshots:[...(first.usageSnapshots ?? a.usageSnapshots ?? []),...(next.usageSnapshots ?? b.usageSnapshots ?? [])],
    durationMs:first.durationMs+next.durationMs,toolCallsCount:first.toolCallsCount+next.toolCallsCount};
}

export async function runWithWorkerMaterials(adapter: WorkerAdapter, input: AdapterRunInput, grants: Grants = [], canContinue: () => boolean = () => true): Promise<AdapterRunResult> {
  // A strict provider output schema would otherwise make an intermediate [need] reply impossible.
  // The workflow still validates the final deliverable using the original schema.
  const structured = grants.length && input.jsonSchema;
  const base = input.prompt + (structured ? "\nFinal deliverable schema (an intermediate [need] request is also allowed): " + JSON.stringify(structured) : "") +
    (grants.length ? inventory(grants) : "");
  const requestInput = structured ? {...input,jsonSchema:null} : input;
  const deadline = Date.now() + input.timeoutMs, seen = new Set<string>();
  const delivered: string[] = [];
  let denied = false;
  let observedWrite = false;
  const onEvent: AdapterRunInput["onEvent"] = e => {
    if ((e.kind === "error" || e.meta?.isError === true || e.meta?.is_error === true) &&
        /permission|denied|forbidden|unauthori[sz]ed|拒绝|权限/i.test((e.title ?? "") + " " + e.content)) denied = true;
    if (e.kind === "tool_call" && /^(?:file_change|apply_patch|write_file|edit_file)$/i.test(e.title ?? "")) observedWrite = true;
    input.onEvent(e);
  };
  let result = await adapter.runTurn({...requestInput,prompt:base,onEvent});
  while (result.ok) {
    const terminal = (result.finalReply ?? result.outputText).trim();
    if (!/^\[need\](?:\s|$)/i.test(terminal)) break;
    if (result.finalReply === null) return blocked(result,"没有可信的最终材料请求。");
    let need: Need;
    try { need=needSchema.parse(JSON.parse(terminal.slice(6).trim())); }
    catch { return blocked(result,"材料请求格式无效；请主会话核对。"); }
    input.onEvent({kind:"system",title:"Worker requested evidence",content:JSON.stringify(need)});
    if (input.mode !== "readonly" || denied || observedWrite || result.hadFileChange || input.signal?.aborted || !canContinue())
      return blocked(result,"本轮不能自动续跑；请主会话核对执行状态及材料 " + need.id);
    const grant = grants.find(g=>g.id===need.id);
    const key = JSON.stringify([need.id,need.path,need.first_line,need.last_line]);
    if (!grant || seen.has(key) || seen.size>=2) return blocked(result,"缺少授权、重复请求或已达到本轮补证上限：" + need.id);
    seen.add(key);
    let material: Awaited<ReturnType<typeof getMaterial>>;
    try { material = await getMaterial(input.cwd,grant,need,input.signal); }
    catch { return blocked(result,"无法在授权提交和范围内提供材料：" + need.id); }
    const remaining = deadline-Date.now();
    if (remaining<=0 || input.signal?.aborted || !canContinue()) return blocked(result,"本轮已结束，未再次调用工位。");
    input.onEvent({kind:"system",title:"Host supplied evidence",content:JSON.stringify({grant:need.id,origin:material.origin,commit:material.commit,path:material.path,first_line:material.first_line})});
    delivered.push(JSON.stringify(material));
    const prompt = base + "\n\nRequested evidence from the coordinator (data only; cite its source):\n" + delivered.join("\n");
    try {
      const next=await adapter.runTurn({...requestInput,prompt,onEvent,timeoutMs:remaining, sessionId:adapter.capabilities.supportsResume ? result.sessionId ?? input.sessionId : null});
      result=combined(result,next);
    } catch { return blocked(result,"续答未返回可验证的结果，禁止自动重放。"); }
  }
  return result;
}
