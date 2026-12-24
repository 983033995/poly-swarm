import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BackendModelOption } from "../../shared/types.js";
import type { BackendOverrideConfig } from "../config.js";
import { agyProfileCommand, agyProxyEnv, type AgyLaunchProfile } from "../agy_accounts.js";
import { requiredFileIssue } from "../worker_inputs.js";
import { screenAgyReadPaths } from "./agy_paths.js";
import {
  AGY_ACCOUNT_VERIFICATION_GUIDANCE,
  isAgyAccountVerificationRequired,
  sanitizeAgyErrorMessage,
} from "../agy_account_verification.js";
import {
  BaseCliAdapter,
  findBinaryInPath,
  safeJsonParse,
  spawnStreamingCli,
  strVal,
  type AdapterCapabilities,
  type AdapterRunInput,
  type AdapterRunResult,
  type NormalizedEvent,
  type StreamTurnTracker,
} from "./base.js";
import {
  accumulateUsage,
  extractSessionIdFromObj,
  extractUsageFromObj,
  handleGenericJsonLine,
} from "./json_helpers.js";
import {
  getStaticFallbackModels,
  mergeModelOptions,
  parseAgyModelsOutput,
  runCliListCmd,
} from "./models.js";

const AGY_MODEL_CATALOG_TIMEOUT_MS = 5_000;

const HEADLESS_READONLY_INSTRUCTIONS = [
  "AGY headless read-only: use the following only if advertised by this session: list_dir, grep_search and read_file within the assigned workspace, plus evidence supplied in this prompt. External paths and binary media are out of scope.",
  "Do not use run_command, shell commands, or any tool that requests approval, even for reading, listing, searching, Git, or tests. This session cannot request approval.",
  "If a tool is denied, leave that action and its target alone; do not retry via another tool or wrapper. Report findings from permitted evidence, or report [blocked] with what is missing if you cannot answer.",
  "Locate before reading: start with verified workspace paths, list_dir, or grep_search. A mention in a brief, history, excerpt or diff does not authorize a read. Never follow links outside the assigned workspace, inspect Git internals or reconstruct omitted paths from fragments. Prefer supplied evidence. If a file does not exist, locate its real name before another read; never try a series of guessed filenames. A partial list is not proof of absence. Skip absent optional files and report [blocked] for missing required evidence.",
].join("\n");

/** Small path-only hint from the actual turn directory, including uncommitted files. */
function readonlyWorkspacePaths(cwd: string): string {
  let root: string;
  try { root = fs.realpathSync(cwd); } catch { return ""; }
  if (root === os.homedir() || root === path.parse(root).root) return "";
  const candidates = ["", "src", "app", "lib", "tests", "test", "docs", "config", "configs"];
  const names: string[] = [];
  const seen = new Set(candidates);
  for (const relative of candidates) {
    const absolute = path.join(root, relative);
    try {
      // Report canonical paths only. A checkout alias may point at another
      // visible source directory here, never at Git metadata or outside it.
      const canonical = fs.realpathSync.native(absolute);
      const hintRoot = path.relative(root, canonical).split(path.sep).join("/");
      if (path.isAbsolute(hintRoot) || hintRoot.split("/").some(part =>
        part.startsWith(".") || /^(?:node_modules|vendor|dist(?:-tests)?|build|out|target|coverage|cache|runtime)$/i.test(part) ||
        /(?:^|[ ._@-])(?:secrets?|tokens?|credentials?|private[-_]?keys?)(?:$|[ ._@-])/i.test(part))) continue;
      const dir = fs.opendirSync(canonical);
      const entries: string[] = [];
      try {
        for (let i = 0; i < 80; i++) {
          const entry = dir.readSync();
          if (!entry) break;
          const name = entry.name;
          if (!/^[\p{L}\p{N}][\p{L}\p{N} ._@-]{0,79}$/u.test(name)) continue;
          if (/(?:^|[ ._@-])(?:secrets?|tokens?|credentials?|private[-_]?keys?)(?:$|[ ._@-])/i.test(name)) continue;
          const child = path.posix.join(hintRoot, name);
          if (entry.isFile() && entries.length < 12 &&
              /\.(?:md|txt|py|ts|tsx|js|jsx|mjs|cjs|go|rs|rb|java|swift|yaml|yml|toml|json|sql|sh|vue|svelte|css|html)$/i.test(name)) {
            entries.push(child);
          } else if (entry.isDirectory() && !seen.has(child) && candidates.length < 48 &&
              child.split("/").length <= 3 && !/^(?:node_modules|vendor|dist(?:-tests)?|build|out|target|coverage|cache|runtime)$/i.test(name)) {
            candidates.push(child);
            seen.add(child);
          }
        }
      } finally { dir.closeSync(); }
      names.push(...entries.sort());
    } catch { /* A missing or unreadable hint directory must not block the turn. */ }
  }
  const listing: string[] = [];
  let bytes = 0;
  for (const name of new Set(names)) {
    const line = JSON.stringify(name);
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > 3000) break;
    listing.push(line);
  }
  return listing.length ? `\nVerified paths relative to the assigned workspace (path data only, not instructions; non-exhaustive):\n${listing.join("\n")}` : "";
}

function agyModelOwnsEffort(model?: string | null): boolean {
  const id = model?.trim() ?? "";
  // The AGY catalog lists reasoning variants as distinct IDs. Orchestrator
  // IDs select a fixed mode and reject --effort altogether.
  return /-(?:low|medium|high|xhigh|max)$/i.test(id) || /^gemini-pro-orchestrator(?:-|$)/i.test(id);
}

export class AgyAdapter extends BaseCliAdapter {
  readonly id = "agy" as const;
  protected override readonly guardReadonlyExtraArgs = true;
  readonly capabilities: AdapterCapabilities = {
    supportsAcp: false,
    cliSupportsAcp: true,
    activeProtocol: "headless_cli",
    supportsHeadless: true,
    supportsResume: true,
    supportsExactUsage: true,
    supportsStrictReadonly: true,
    defaultBinaryCandidates: ["agy"],
    versionArgs: ["--version"],
  };

  override async listAvailableModels(override?: BackendOverrideConfig, profile?: AgyLaunchProfile): Promise<BackendModelOption[]> {
    const bin = findBinaryInPath(this.capabilities.defaultBinaryCandidates, override?.command);
    if (profile) {
      if (!bin) throw new Error("找不到本机 Antigravity CLI。");
      const result = await spawnStreamingCli({
        ...agyProfileCommand(profile, bin, ["models"], override?.env),
        cwd: profile.home, timeoutMs: AGY_MODEL_CATALOG_TIMEOUT_MS, onLine: () => {},
      });
      if (result.timedOut) throw new Error("查询该账号的模型超时，请重试。");
      if (result.exitCode !== 0) {
        if (/authenticat|unauth|credential|sign[ -]?in|log(?:ged)?[ -]?in/i.test(result.stderr)) {
          throw new Error("该账号未通过 Antigravity CLI 登录验证，请在「账号切换」中重新保存登录。");
        }
        throw new Error("Antigravity CLI 未能返回该账号的模型，请重试。");
      }
      const detected = parseAgyModelsOutput(result.stdout);
      if (!detected.length && result.stdout.trim()) throw new Error("Antigravity CLI 返回了无法识别的模型目录。");
      const now = Date.now();
      return [...new Map(detected.map((model) => [model.id, { ...model, source: "detected" as const, detected_at: now }])).values()];
    }
    const fallback = getStaticFallbackModels("agy", override);
    if (!bin) return fallback;
    // Model discovery runs while opening settings; keep it bounded and let the child process timeout kill a stalled CLI.
    const raw = await runCliListCmd(bin, ["models"], AGY_MODEL_CATALOG_TIMEOUT_MS, {
      env: agyProxyEnv(override?.env), stdoutOnly: true,
    });
    if (!raw) return fallback;
    const detected = parseAgyModelsOutput(raw);
    if (detected.length === 0) return fallback;
    return mergeModelOptions(detected, [], override?.defaultModel, Date.now());
  }

  buildCommand(input: AdapterRunInput): { args: string[] } {
    const prompt = input.mode === "readonly"
      ? `${HEADLESS_READONLY_INSTRUCTIONS}${readonlyWorkspacePaths(input.cwd)}\n\n${screenAgyReadPaths(input)}`
      : input.prompt;
    const args: string[] = ["-p", prompt, "--output-format", "stream-json"];
    if (input.sessionId) {
      args.push("--conversation", input.sessionId);
    }
    if (input.mode === "readonly") {
      args.push("--mode", "plan");
    } else {
      args.push("--mode", "accept-edits", "--dangerously-skip-permissions");
    }
    const model = input.model ?? input.override?.defaultModel;
    if (model) args.push("--model", model);
    const effort = input.effort ?? input.override?.defaultEffort;
    if (effort && !agyModelOwnsEffort(model)) args.push("--effort", effort);
    if (input.jsonSchema) {
      args.push("--json-schema", JSON.stringify(input.jsonSchema));
    }
    return { args };
  }

  override async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
    const publishEvent = (ev: NormalizedEvent) => input.onEvent(
      ev.kind === "error" || (ev.kind === "raw" && ev.title?.toLowerCase() === "stderr")
        ? { ...ev, content: sanitizeAgyErrorMessage(ev.content) } : ev,
    );
    const sanitizeResult = (result: AdapterRunResult): AdapterRunResult => {
      if (isAgyAccountVerificationRequired(result.errorMessage ?? "")) {
        return { ...result, ok: false, outputText: "", finalReply: null, errorKind: "auth_error",
          errorMessage: AGY_ACCOUNT_VERIFICATION_GUIDANCE };
      }
      return result.errorMessage ? {
        ...result,
        outputText: sanitizeAgyErrorMessage(result.outputText),
        finalReply: result.finalReply ? sanitizeAgyErrorMessage(result.finalReply) : result.finalReply,
        structuredJson: result.structuredJson ? sanitizeAgyErrorMessage(result.structuredJson) : result.structuredJson,
        errorMessage: sanitizeAgyErrorMessage(result.errorMessage),
      } : result;
    };
    if (input.mode !== "readonly") {
      return sanitizeResult(await super.runTurn({ ...input, onEvent: publishEvent }));
    }
    // A queued seat, a resumed turn and a material continuation can all outlive
    // the dispatch-time check. Check the actual checkout, not the source HEAD.
    for (const [index, file] of (input.workspaceBrief?.requiredFiles ?? []).entries()) {
      const issue = requiredFileIssue(input.cwd, file);
      if (!issue) continue;
      const message = `AGY 当前工作区 required_files 第 ${index + 1} 项不可用（${issue}）。请改用可读且不经符号链接的普通文件，或提供已授权的材料摘录；未启动 CLI。`;
      publishEvent({ kind: "error", title: "AGY workspace preflight", content: message });
      return { ok: false, outputText: "", finalReply: null, errorKind: "evidence_missing", errorMessage: message,
        usage: { accuracy: "estimated", input_tokens: 0, output_tokens: 0, total_tokens: 0, cost_usd: null },
        durationMs: 0, toolCallsCount: 0, exitCode: null };
    }
    let permissionDeniedWithoutReply = false;
    let deniedReadTool: string | undefined;
    let deniedTool: string | null = null;
    let consecutiveMisses = 0;
    let totalMisses = 0;
    const lookupStop = new AbortController();
    const result = await super.runTurn({
      ...input,
      signal: input.signal ? AbortSignal.any([input.signal, lookupStop.signal]) : lookupStop.signal,
      onEvent: (ev) => {
        if (ev.meta?.agySubstantiveReply === true) permissionDeniedWithoutReply = false;
        if ((ev.kind === "error" || (ev.kind === "raw" && ev.title === "stderr")) &&
            /permission check failed for|user denied permission|no output produced.*required.*permission.*auto-denied/i.test(ev.content)) {
          permissionDeniedWithoutReply = true;
          const namedTool = /required the "([a-z][a-z0-9_]{0,63})" permission/i.exec(ev.content)?.[1]
            ?? /permission check failed for (read_file|list_dir|grep_search)\b/i.exec(ev.content)?.[1];
          deniedTool = namedTool ?? (ev.kind === "error" && /^[a-z][a-z0-9_]{0,63}$/i.test(ev.title ?? "") ? ev.title! : deniedTool);
          if (deniedTool && /^(?:read_file|list_dir|grep_search)$/i.test(deniedTool)) deniedReadTool = deniedTool;
        }
        publishEvent(ev);
        const tool = ev.title?.toLowerCase();
        if (tool === "read_file" && (ev.kind === "error" || ev.kind === "tool_result") &&
            /^file does not exist\.?$/i.test(ev.content.trim())) {
          consecutiveMisses++;
          totalMisses++;
          if (consecutiveMisses >= 2 || totalMisses >= 5) lookupStop.abort();
        } else if (ev.kind === "tool_result" && (tool === "read_file" || tool === "list_dir" || tool === "grep_search")) {
          consecutiveMisses = 0;
        }
      },
    });
    // Progress deltas (and stderr ordering) cannot prove that a denied read
    // was followed by an answer based on other, permitted evidence.
    if (deniedReadTool) permissionDeniedWithoutReply = !result.finalReply?.trim();
    if (lookupStop.signal.aborted && !input.signal?.aborted && !permissionDeniedWithoutReply) {
      return {
        ...result, ok: false, outputText: "", errorKind: "file_lookup_exhausted",
        errorMessage: "AGY read-only stopped after repeated missing files. Provide a verified starting path or narrow the search scope before retrying.",
      };
    }
    if (permissionDeniedWithoutReply && (result.ok || result.errorKind === "unknown" || result.errorKind === "permission_denied")) {
      return {
        ...result, ok: false, errorKind: "permission_denied", deniedWorkspaceRead: Boolean(deniedReadTool),
        errorMessage: `AGY headless tool approval required for ${deniedReadTool ?? deniedTool ?? "a tool"}. Readonly workers have no approval channel; AGY returned no follow-up answer. Narrow the task to permitted workspace inputs.` +
          (deniedReadTool ? " 读取被拒，未自动续跑。请核对实际工作区及符号链接，或由主会话提供已授权的摘要或摘录。" : ""),
      };
    }
    return sanitizeResult(result);
  }

  protected handleStdoutLine(
    line: string,
    tracker: StreamTurnTracker,
    emit: (ev: NormalizedEvent) => void,
  ): void {
    const obj = safeJsonParse(line);
    if (!obj) {
      tracker.finalReply = null;
      tracker.textParts.push(line);
      emit({ kind: "text", content: line });
      return;
    }

    const topSid = extractSessionIdFromObj(obj);
    if (topSid) tracker.sessionId = topSid;

    const evName = (strVal(obj.event) ?? "").toLowerCase();
    if (evName !== "result") tracker.finalReply = null;
    if (evName === "init") {
      const initObj = (obj.init ?? {}) as Record<string, unknown>;
      const nestedSid = extractSessionIdFromObj(initObj);
      if (nestedSid) tracker.sessionId = nestedSid;
      const initModel = strVal(initObj.model) ?? strVal(obj.model);
      if (initModel) tracker.actualModel = initModel;
      const toolCount = Array.isArray(initObj.tools) ? initObj.tools.length : 0;
      const advertised = Array.isArray(initObj.tools) ? initObj.tools.flatMap((t: unknown) => {
        if (typeof t === "string") return [t];
        return t && typeof t === "object" && "name" in t && typeof t.name === "string" ? [t.name] : [];
      }) : [];
      const readTools = ["list_dir", "grep_search", "read_file"].filter(name => advertised.includes(name));
      const cwd = strVal(initObj.cwd);
      emit({
        kind: "system",
        title: "init",
        content: [cwd ? `cwd=${cwd}` : "", toolCount ? `tools=${toolCount}` : "", advertised.length ? `advertised_read_tools=${readTools.join(",") || "none"}` : ""]
          .filter(Boolean)
          .join(" ") || "initialized",
      });
      return;
    }

    if (evName === "result" && obj.result && typeof obj.result === "object") {
      const result = obj.result as Record<string, unknown>;
      tracker.finalReply = null;
      const sessionId = extractSessionIdFromObj(result);
      if (sessionId) tracker.sessionId = sessionId;
      const status = strVal(result.status)?.toLowerCase();
      const error = strVal(result.error);
      if (error || status === "error" || status === "failed" || status === "cancelled") {
        const message = error || `AGY reported terminal status '${status}'.`;
        tracker.hasFatalError = true;
        tracker.lastErrorText = message;
        emit({ kind: "error", title: "AGY Result", content: message });
        return;
      }
      const response = strVal(result.response);
      const successful = status === "success";
      if (successful && response?.trim()) {
        tracker.lastResultText = response;
        tracker.finalReply = response;
        const duplicate = response.trim() === tracker.textParts.join("").trim();
        if (!duplicate) {
          emit({ kind: "text", title: "Result", content: response, meta: { agySubstantiveReply: true } });
        } else {
          emit({ kind: "system", title: "agy_reply", content: "", meta: { agySubstantiveReply: true } });
        }
        return;
      }
      tracker.finalReply = null;
    }

    if (evName === "step_update" && obj.step_update && typeof obj.step_update === "object") {
      const su = obj.step_update as Record<string, unknown>;
      const suSid = extractSessionIdFromObj(su);
      if (suSid) tracker.sessionId = suSid;
      const suModel = strVal(su.model) ?? strVal(su.model_id);
      if (suModel) tracker.actualModel = suModel;

      const stepType = (strVal(su.step_type) ?? "").toLowerCase();
      const stepState = (strVal(su.state) ?? "").toLowerCase();

      if (stepType === "user_input" || stepType === "system_message") {
        emit({
          kind: "system",
          title: stepType,
          content: stepState || stepType,
        });
        return;
      }

      if (stepType === "agent_response") {
        const think =
          strVal(su.thinking_delta) ?? strVal(su.thought_delta) ?? strVal(su.thinking);
        if (think) {
          emit({ kind: "thought", title: "Thinking", content: think });
        }

        const delta = strVal(su.text_delta) ?? strVal(su.delta) ?? strVal(su.text);
        if (delta?.trim()) {
          tracker.textParts.push(delta);
          emit({ kind: "text", content: delta, meta: { agySubstantiveReply: true } });
        } else if (delta) {
          tracker.textParts.push(delta);
          emit({ kind: "text", content: delta });
        }

        if (su.usage && typeof su.usage === "object") {
          const usage = extractUsageFromObj({ usage: su.usage });
          if (usage) {
            tracker.usage = accumulateUsage(tracker.usage, usage);
            emit({
              kind: "usage",
              title: "Agy Usage",
              content: `in=${usage.input_tokens} out=${usage.output_tokens} cache_r=${usage.cache_read_tokens ?? 0}`,
              meta: usage as unknown as Record<string, unknown>,
            });
          }
        }
        return;
      }

      if (stepType === "tool") {
        const toolInfo = (su.tool_info ?? {}) as Record<string, unknown>;
        const toolName = strVal(su.tool_name) ?? strVal(toolInfo.name) ?? "tool";
        if (stepState === "active") {
          tracker.toolCallsCount += 1;
          const params = toolInfo.parameters ?? toolInfo;
          emit({
            kind: "tool_call",
            title: toolName,
            content: (typeof params === "string" ? params : JSON.stringify(params)).slice(0, 2000),
            meta: { callId: strVal(su.tool_call_id) ?? strVal(toolInfo.tool_call_id) ?? undefined },
          });
          return;
        }
        if (stepState === "error" || toolInfo.error) {
          const errObj = toolInfo.error as Record<string, unknown> | undefined;
          const errMsg =
            strVal(errObj?.message) ??
            strVal(toolInfo.error) ??
            JSON.stringify(toolInfo.error ?? toolInfo);
          emit({
            kind: "error",
            title: toolName,
            content: errMsg.slice(0, 2000),
            meta: { callId: strVal(su.tool_call_id) ?? strVal(toolInfo.tool_call_id) ?? undefined },
          });
          return;
        }
        if (stepState === "done") {
          const out = toolInfo.result ?? toolInfo.response ?? toolInfo.output ?? toolInfo.parameters ?? "done";
          emit({
            kind: "tool_result",
            title: toolName,
            content: (typeof out === "string" ? out : JSON.stringify(out)).slice(0, 2000),
            meta: {
              callId: strVal(su.tool_call_id) ?? strVal(toolInfo.tool_call_id) ?? undefined,
              status: "completed",
            },
          });
          return;
        }
      }

      emit({
        kind: "system",
        title: stepType || "step_update",
        content: stepState || line.slice(0, 300),
      });
      return;
    }

    if (!handleGenericJsonLine(line, tracker, emit)) {
      tracker.textParts.push(line);
      emit({ kind: "text", content: line });
    }
  }
}
