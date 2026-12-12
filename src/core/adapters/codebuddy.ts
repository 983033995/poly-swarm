import type { BackendModelOption } from "../../shared/types.js";
import type { BackendOverrideConfig } from "../config.js";
import { runAcpTurn, type AcpToolRequestExtract } from "./acp_client.js";
import {
  BaseCliAdapter,
  buildCompanyEnv,
  buildEstimatedUsage,
  extractTextContent,
  findBinaryInPath,
  readBackendEnvFiles,
  safeJsonParse,
  strVal,
  type AdapterCapabilities,
  type AdapterRunInput,
  type AdapterRunResult,
  type NormalizedEvent,
  type ProviderCreditsSnapshot,
  type StreamTurnTracker,
} from "./base.js";
import { extractSessionIdFromObj, extractUsageFromObj, handleGenericJsonLine } from "./json_helpers.js";
import {
  getStaticFallbackModels,
  mergeModelOptions,
  parseCodeBuddyModelsFromHelp,
  runCliListCmd,
} from "./models.js";
import {
  READONLY_CODEBUDDY_DISALLOWED_TOOLS,
} from "./permissions.js";

const CODEBUDDY_TOOL_NAMES = ["Read", "Glob", "Grep", "LS", "Edit", "Write", "Bash"] as const;

function canonicalToolName(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return CODEBUDDY_TOOL_NAMES.find((name) => name.toLowerCase() === trimmed.toLowerCase());
}

/** Pull CodeBuddy tool name and path fields out of a session/request_permission params object. */
export function extractCodeBuddyToolRequest(params: Record<string, unknown>): AcpToolRequestExtract {
  const toolCall = params.toolCall && typeof params.toolCall === "object"
    ? params.toolCall as Record<string, unknown>
    : params.tool_call && typeof params.tool_call === "object"
      ? params.tool_call as Record<string, unknown>
      : {};
  const rawInput = toolCall.rawInput && typeof toolCall.rawInput === "object"
    ? toolCall.rawInput as Record<string, unknown>
    : toolCall.raw_input && typeof toolCall.raw_input === "object"
      ? toolCall.raw_input as Record<string, unknown>
      : toolCall.input && typeof toolCall.input === "object"
        ? toolCall.input as Record<string, unknown>
        : {};
  const paths: string[] = [];
  for (const key of ["file_path", "path", "target_file", "filePath", "targetPath"]) {
    const value = rawInput[key];
    if (typeof value === "string" && value.trim()) paths.push(value);
  }
  const locations = toolCall.locations ?? rawInput.locations;
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      if (typeof loc === "string" && loc.trim()) paths.push(loc);
      else if (loc && typeof loc === "object") {
        const row = loc as Record<string, unknown>;
        const value = row.path ?? row.uri ?? row.file;
        if (typeof value === "string" && value.trim()) paths.push(value);
      }
    }
  }
  const toolName = canonicalToolName(strVal(toolCall.toolName))
    ?? canonicalToolName(strVal(toolCall.name))
    ?? canonicalToolName(strVal(rawInput.toolName))
    ?? canonicalToolName(strVal(rawInput.name))
    ?? canonicalToolName(strVal(toolCall.title)?.split(/\s+/)[0]);
  const title = strVal(toolCall.title) ?? toolName ?? "tool";
  return {
    toolName,
    actionKind: strVal(toolCall.kind) ?? "tool",
    title,
    preview: paths[0] ?? title,
    rawTargetPaths: paths.length > 0 ? paths : undefined,
  };
}

/**
 * Extract per-turn CodeBuddy credits strictly from a result event's
 * `_meta["codebuddy.ai/turnUsage"]` snapshot contract (version 1, scope "turn",
 * kind "snapshot"). Unknown or malformed statuses return null so missing is
 * never conflated with zero.
 */
export function extractCodeBuddyTurnCredits(
  obj: Record<string, unknown>,
): ProviderCreditsSnapshot | null {
  if ((strVal(obj.type) ?? "").toLowerCase() !== "result") return null;
  const meta = obj._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const turnUsage = (meta as Record<string, unknown>)["codebuddy.ai/turnUsage"];
  if (!turnUsage || typeof turnUsage !== "object" || Array.isArray(turnUsage)) return null;
  const tu = turnUsage as Record<string, unknown>;
  if (tu.version !== 1 || tu.scope !== "turn" || tu.kind !== "snapshot") return null;
  const total = tu.total;
  if (!total || typeof total !== "object" || Array.isArray(total)) return null;
  const totalObj = total as Record<string, unknown>;
  const creditStatus = totalObj.creditStatus;
  if (creditStatus !== "known" && creditStatus !== "partial") return null;
  const credits = totalObj.credits;
  if (typeof credits !== "number" || !Number.isFinite(credits) || credits < 0) return null;
  return {
    credits,
    scope: "turn",
    status: creditStatus,
  };
}

export class CodeBuddyAdapter extends BaseCliAdapter {
  readonly id = "codebuddy" as const;
  protected override readonly guardReadonlyExtraArgs = true;
  readonly capabilities: AdapterCapabilities = {
    supportsAcp: false,
    cliSupportsAcp: true,
    activeProtocol: "headless_cli",
    supportsHeadless: true,
    supportsResume: true,
    supportsExactUsage: true,
    supportsStrictReadonly: true,
    defaultBinaryCandidates: ["codebuddy"],
    versionArgs: ["--version"],
  };

  override async listAvailableModels(override?: BackendOverrideConfig): Promise<BackendModelOption[]> {
    const fallback = getStaticFallbackModels("codebuddy", override);
    const bin = findBinaryInPath(this.capabilities.defaultBinaryCandidates, override?.command);
    if (!bin) return fallback;
    const raw = await runCliListCmd(bin, ["--help"], 6000);
    if (!raw) return fallback;
    const detected = parseCodeBuddyModelsFromHelp(raw);
    if (detected.length === 0) return fallback;
    return mergeModelOptions(detected, fallback, override?.defaultModel, Date.now());
  }

  override async checkHealth(override?: BackendOverrideConfig) {
    const health = await super.checkHealth(override);
    if (override?.protocol === "acp" && health.installed) {
      return { ...health, supports_acp: 1, active_protocol: "acp" as const };
    }
    return { ...health, supports_acp: 0, active_protocol: "headless_cli" as const };
  }

  // A result has no tool name. Keep IDs local to each stream, including tombstones
  // so an ambiguous or replayed ID cannot establish a second operation.
  private readonly receiptTools = new WeakMap<StreamTurnTracker, Map<string, string | null>>();

  override async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
    if (input.commitRequired && (input.override?.extraArgs?.length || input.override?.protocol === "acp")) {
      const message = "Verified CodeBuddy commits require headless mode without extra CLI arguments.";
      input.onEvent({ kind: "error", title: "CodeBuddy Configuration", content: message });
      return {
        ok: false, outputText: "", errorKind: "config_error", errorMessage: message, exitCode: null,
        usage: buildEstimatedUsage(input.prompt, ""), durationMs: 0, toolCallsCount: 0,
      };
    }
    if (input.override?.protocol !== "acp") return super.runTurn(input);
    const rejected = this.rejectReadonlyExtraArgs(input);
    if (rejected) return rejected;
    const binaryPath = findBinaryInPath(
      this.capabilities.defaultBinaryCandidates,
      input.override?.command,
    );
    if (!binaryPath) {
      const msg = `CLI binary not found for backend '${this.id}' (tried: ${this.capabilities.defaultBinaryCandidates.join(", ")})`;
      input.onEvent({ kind: "error", title: "Binary Missing", content: msg });
      return {
        ok: false,
        outputText: "",
        actualModel: null,
        errorKind: "binary_missing",
        errorMessage: msg,
        usage: buildEstimatedUsage(input.prompt, ""),
        durationMs: 0,
        toolCallsCount: 0,
        exitCode: null,
      };
    }
    let envFiles: Record<string, string>;
    try {
      envFiles = readBackendEnvFiles(input.override?.envFiles);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unable to prepare backend environment.";
      input.onEvent({ kind: "error", title: "Backend Environment", content: message });
      return {
        ok: false,
        outputText: "",
        errorKind: "config_error",
        errorMessage: message,
        usage: buildEstimatedUsage(input.prompt, ""),
        durationMs: 0,
        toolCallsCount: 0,
        exitCode: null,
      };
    }
    const model = input.model ?? input.override?.defaultModel ?? null;
    return runAcpTurn({
      command: binaryPath,
      args: [
        "--acp",
        "--strict-mcp-config",
        "--permission-mode",
        input.mode === "readonly" ? "default" : "acceptEdits",
        ...(model ? ["--model", model] : []),
      ],
      cwd: input.cwd,
      env: {
        ...(input.override?.env ?? {}),
        ...envFiles,
        ...buildCompanyEnv("codebuddy", input),
      },
      prompt: input.prompt,
      sessionId: input.sessionId,
      model,
      timeoutMs: input.timeoutMs,
      idleTimeoutMs: input.idleTimeoutMs,
      signal: input.signal,
      approvalBridge: input.approvalBridge,
      onEvent: input.onEvent,
      extractToolRequest: extractCodeBuddyToolRequest,
    });
  }

  buildCommand(input: AdapterRunInput): { args: string[]; trailingArgs?: string[] } {
    const args: string[] = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
    ];
    if (input.sessionId) {
      args.push("-r", input.sessionId);
    }
    if (input.mode === "readonly") {
      args.push(
        "--permission-mode",
        "dontAsk",
        "--disallowedTools",
        READONLY_CODEBUDDY_DISALLOWED_TOOLS.join(","),
        "--strict-mcp-config",
      );
    } else if (input.commitRequired) {
      // No interactive approvals or unsandboxed fallback on an isolated formal author.
      args.push(
        "--permission-mode", "dontAsk", "--strict-mcp-config",
        "--tools", "Read,Glob,Grep,Write,Edit,Bash",
        "--allowedTools", "Read", "Glob", "Grep", "Edit", "Write", "Bash(git add -- *)", "Bash(git commit -m *)",
        "--settings", JSON.stringify({ sandbox: {
          enabled: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, excludedCommands: [],
        } }),
      );
    } else {
      args.push("-y");
    }
    const model = input.model ?? input.override?.defaultModel;
    if (model) args.push("--model", model);
    const effort = input.effort ?? input.override?.defaultEffort;
    if (effort) args.push("--effort", effort);
    if (input.jsonSchema) {
      args.push("--json-schema", JSON.stringify(input.jsonSchema));
    }
    return { args, trailingArgs: ["--", input.prompt] };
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

    const sid = extractSessionIdFromObj(obj);
    if (sid) tracker.sessionId = sid;

    const type = (strVal(obj.type) ?? "").toLowerCase();
    tracker.finalReply = null;

    if (type === "assistant") {
      const msg = obj.message as Record<string, unknown> | undefined;
      const msgModel = strVal(msg?.model) ?? strVal(obj.model);
      if (msgModel) tracker.actualModel = msgModel;
      const blocks = Array.isArray(msg?.content) ? msg.content : [];
      for (const rawBlock of blocks) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const b = rawBlock as Record<string, unknown>;
        const bType = (strVal(b.type) ?? "").toLowerCase();
        if (bType === "thinking" || bType === "reasoning") {
          const thinking = extractTextContent(b.thinking ?? b.text ?? b);
          if (thinking) emit({ kind: "thought", title: "Thinking", content: thinking });
          continue;
        }
        if (bType === "tool_use") {
          tracker.toolCallsCount += 1;
          const toolName = strVal(b.name) ?? "tool";
          const input = b.input ?? "";
          const callId = strVal(b.id);
          const args = input && typeof input === "object" ? input as Record<string, unknown> : {};
          const command = strVal(args.command);
          const path = strVal(args.file_path);
          const fileEdit = toolName === "Write" || toolName === "Edit";
          const preview = fileEdit ? JSON.stringify({ file_path: path })
            : toolName === "Bash" ? command ?? ""
            : typeof input === "string" ? input : JSON.stringify(input);
          let title: string | null = null;
          if (callId?.trim() && obj.parent_tool_use_id == null) {
            const tools = this.receiptTools.get(tracker) ?? new Map<string, string | null>();
            this.receiptTools.set(tracker, tools);
            if (!tools.has(callId)) {
              if (toolName === "Bash" && command && command.length <= 2000 && !args.run_in_background &&
                  !args.dangerouslyDisableSandbox && !args.cwd) title = "command_execution";
              if (fileEdit && path) title = toolName === "Write" ? "write_file" : "edit_file";
            }
            tools.set(callId, title);
          }
          emit({
            kind: "tool_call", title: title ?? toolName, content: preview.slice(0, 2000),
            meta: title ? { callId } : { unverified: true },
          });
          continue;
        }
        if (bType === "text") {
          const txt = extractTextContent(b.text ?? b);
          if (txt) {
            tracker.textParts.push(txt);
            emit({ kind: "text", content: txt });
          }
        }
      }
      return;
    }

    if (type === "user") {
      const msg = obj.message as Record<string, unknown> | undefined;
      const blocks = Array.isArray(msg?.content) ? msg.content : [];
      for (const rawBlock of blocks) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const b = rawBlock as Record<string, unknown>;
        const bType = (strVal(b.type) ?? "").toLowerCase();
        if (bType === "tool_result") {
          const out = extractTextContent(b.content ?? b.text ?? b);
          const callId = strVal(b.tool_use_id);
          const tools = this.receiptTools.get(tracker);
          const title = callId && tools?.get(callId);
          if (!title || !callId || !tools || obj.parent_tool_use_id != null) {
            emit({ kind: "tool_result", title: callId ?? "tool_result", content: out.slice(0, 2000),
              meta: { unverified: true } });
            continue;
          }
          tools.set(callId, null);
          const raw = (b._meta as { rawResponse?: Record<string, unknown> } | undefined)?.rawResponse;
          const shell = title === "command_execution";
          const isError = b.is_error !== false || (shell && (!raw || !Number.isInteger(raw.exitCode) ||
            raw.interrupted !== false || raw.signal !== null || raw.sandboxDenied !== false));
          emit({
            kind: "tool_result", title, content: out.slice(0, 2000),
            meta: {
              callId, isError, status: isError ? "failed" : "completed",
              ...(shell ? { exitCode: raw?.exitCode, sandboxDenied: raw?.sandboxDenied === true } : {}),
            },
          });
        }
      }
      return;
    }

    if (type === "result") {
      const resModel = strVal(obj.model);
      if (resModel) tracker.actualModel = resModel;
      const credits = extractCodeBuddyTurnCredits(obj);
      if (credits) tracker.providerCredits = credits;
      const usage = extractUsageFromObj(obj);
      if (usage) {
        const enrichedUsage = credits
          ? {
              ...usage,
              provider_credits: credits.credits,
              provider_credits_scope: credits.scope,
              provider_credits_status: credits.status,
            }
          : usage;
        tracker.usage = enrichedUsage;
        emit({
          kind: "usage",
          title: "CodeBuddy Usage",
          content: `in=${usage.input_tokens} out=${usage.output_tokens} cache_r=${usage.cache_read_tokens ?? 0}`,
          meta: enrichedUsage as unknown as Record<string, unknown>,
        });
      }
      if (obj.is_error === true) {
        const errorsArr = Array.isArray(obj.errors)
          ? obj.errors.map((e) => strVal(e) ?? extractTextContent(e)).filter(Boolean)
          : [];
        const errMsg =
          (errorsArr.length > 0 ? errorsArr.join("; ") : null) ??
          strVal(obj.result) ??
          strVal(obj.error) ??
          JSON.stringify(obj);
        tracker.lastErrorText = errMsg;
        tracker.hasFatalError = true;
        emit({ kind: "error", title: "CodeBuddy Error", content: errMsg });
        return;
      }
      const resText = extractTextContent(obj.result ?? obj.text ?? obj.output);
      if (resText) {
        tracker.lastResultText = resText;
        if (obj.is_error !== true) tracker.finalReply = resText;
        if (tracker.textParts.length === 0) {
          emit({ kind: "text", title: "Result", content: resText });
        }
      }
      if (obj.structured_output !== undefined) {
        tracker.structuredJson = JSON.stringify(obj.structured_output);
      }
      return;
    }

    if (!handleGenericJsonLine(line, tracker, emit)) {
      tracker.textParts.push(line);
      emit({ kind: "text", content: line });
    }
  }
}
