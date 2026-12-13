import type { BackendModelOption } from "../../shared/types.js";
import type { BackendOverrideConfig } from "../config.js";
import {
  BaseCliAdapter,
  buildEstimatedUsage,
  extractTextContent,
  safeJsonParse,
  strVal,
  type AdapterCapabilities,
  type AdapterRunInput,
  type AdapterRunResult,
  type NormalizedEvent,
  type StreamTurnTracker,
} from "./base.js";
import { extractSessionIdFromObj, extractUsageFromObj, handleGenericJsonLine } from "./json_helpers.js";
import { getStaticFallbackModels } from "./models.js";

const CLAUDE_WRITE_TOOLS = new Set(["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"]);
const READONLY_DISALLOWED_TOOLS = "Bash,Write,Edit,MultiEdit,NotebookEdit";

/** Flatten string/object error entries so provider codes such as 429 survive. */
function errorTextOf(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const message = strVal(record.message) ?? strVal(record.error);
    if (message) return message.trim();
    return extractTextContent(record).trim();
  }
  return "";
}

/**
 * Reject any override that would re-enable an approval bypass during a
 * readonly turn. Checking before spawn keeps a hostile extraArgs list from
 * turning a verifier seat into a write seat.
 */
export function findReadonlyEscalationArg(extraArgs: string[] | undefined): string | null {
  for (const raw of extraArgs ?? []) {
    const arg = raw.trim();
    if (
      arg === "--dangerously-skip-permissions" ||
      arg.startsWith("--dangerously-skip-permissions=") ||
      arg === "--allow-dangerously-skip-permissions" ||
      arg === "--permission-mode" ||
      arg.startsWith("--permission-mode=") ||
      arg === "bypassPermissions"
    ) {
      return raw;
    }
  }
  return null;
}

function readonlyEscalationResult(input: AdapterRunInput, offending: string): AdapterRunResult {
  const message = `Refusing readonly run: override extraArgs contains permission escalation '${offending}'.`;
  input.onEvent({ kind: "error", title: "Readonly Escalation Rejected", content: message });
  return {
    ok: false,
    outputText: "",
    structuredJson: null,
    sessionId: input.sessionId ?? null,
    actualModel: null,
    errorKind: "config_error",
    errorMessage: message,
    usage: buildEstimatedUsage(input.prompt, ""),
    durationMs: 0,
    toolCallsCount: 0,
    exitCode: null,
  };
}

export class ClaudeCodeAdapter extends BaseCliAdapter {
  readonly id = "claude-code" as const;
  readonly capabilities: AdapterCapabilities = {
    supportsAcp: false,
    cliSupportsAcp: false,
    activeProtocol: "headless_cli",
    supportsHeadless: true,
    supportsResume: true,
    supportsExactUsage: true,
    // No real `claude` binary has completed a readonly sandbox probe on this host yet.
    supportsStrictReadonly: false,
    defaultBinaryCandidates: ["claude"],
    versionArgs: ["--version"],
  };

  override async listAvailableModels(override?: BackendOverrideConfig): Promise<BackendModelOption[]> {
    return getStaticFallbackModels("claude-code", override);
  }

  override async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
    if (input.mode === "readonly") {
      const offending = findReadonlyEscalationArg(input.override?.extraArgs);
      if (offending) return readonlyEscalationResult(input, offending);
    }
    return super.runTurn(input);
  }

  buildCommand(input: AdapterRunInput): { args: string[] } {
    const args: string[] = ["-p", input.prompt, "--output-format", "stream-json", "--verbose"];
    if (input.sessionId) args.push("--resume", input.sessionId);
    const model = input.model ?? input.override?.defaultModel;
    if (model) args.push("--model", model);
    const effort = input.effort ?? input.override?.defaultEffort;
    if (effort) args.push("--effort", effort);
    if (input.jsonSchema) args.push("--json-schema", JSON.stringify(input.jsonSchema));

    const hasPermissionOverride = (input.override?.extraArgs ?? []).some(
      (arg) => arg === "--permission-mode" || arg.startsWith("--permission-mode=") ||
        arg === "--dangerously-skip-permissions" || arg.startsWith("--dangerously-skip-permissions="),
    );
    if (input.mode === "readonly") {
      args.push(
        "--permission-mode",
        "dontAsk",
        "--disallowedTools",
        READONLY_DISALLOWED_TOOLS,
        "--strict-mcp-config",
      );
    } else if (!hasPermissionOverride) {
      args.push("--permission-mode", "bypassPermissions");
    }
    return { args };
  }

  protected handleStdoutLine(
    line: string,
    tracker: StreamTurnTracker,
    emit: (ev: NormalizedEvent) => void,
  ): void {
    const obj = safeJsonParse(line);
    tracker.finalReply = null;
    if (!obj) {
      tracker.textParts.push(line);
      emit({ kind: "text", content: line });
      return;
    }

    const sid = extractSessionIdFromObj(obj);
    if (sid) tracker.sessionId = sid;

    const type = (strVal(obj.type) ?? "").toLowerCase();

    if (type === "system") {
      const subtype = (strVal(obj.subtype) ?? "").toLowerCase();
      if (!subtype || subtype === "init") {
        const model = strVal(obj.model);
        if (model) tracker.actualModel = model;
      }
      return;
    }

    if (type === "assistant" || type === "user") {
      const msg = obj.message as Record<string, unknown> | undefined;
      const msgModel = strVal(msg?.model) ?? strVal(obj.model);
      if (type === "assistant" && msgModel) tracker.actualModel = msgModel;
      const blocks = Array.isArray(msg?.content)
        ? msg.content
        : Array.isArray(obj.content)
          ? obj.content
          : [];
      for (const rawBlock of blocks) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as Record<string, unknown>;
        const blockType = (strVal(block.type) ?? "").toLowerCase();
        if (blockType === "text") {
          const text = extractTextContent(block.text ?? block);
          if (text) {
            tracker.textParts.push(text);
            emit({ kind: "text", content: text });
          }
          continue;
        }
        if (blockType === "thinking" || blockType === "reasoning") {
          const thinking = extractTextContent(block.thinking ?? block.text ?? block);
          if (thinking) emit({ kind: "thought", title: "Thinking", content: thinking });
          continue;
        }
        if (blockType === "tool_use") {
          tracker.toolCallsCount += 1;
          const toolName = strVal(block.name) ?? "tool";
          if (CLAUDE_WRITE_TOOLS.has(toolName)) tracker.hadFileChange = true;
          const toolInput = block.input ?? "";
          emit({
            kind: "tool_call",
            title: toolName,
            content: (typeof toolInput === "string" ? toolInput : JSON.stringify(toolInput)).slice(0, 2000),
            meta: { callId: strVal(block.id) ?? undefined },
          });
          continue;
        }
        if (blockType === "tool_result") {
          const out = extractTextContent(block.content ?? block.text ?? block);
          emit({
            kind: "tool_result",
            title: strVal(block.tool_use_id) ?? "tool_result",
            content: (out || JSON.stringify(block)).slice(0, 2000),
            meta: {
              callId: strVal(block.tool_use_id) ?? undefined,
              isError: block.is_error === true,
              status: block.is_error === true ? "failed" : "completed",
            },
          });
        }
      }
      return;
    }

    if (type === "result") {
      const resModel = strVal(obj.model);
      if (resModel) tracker.actualModel = resModel;
      const usage = extractUsageFromObj(obj);
      if (usage) {
        tracker.usage = usage;
        emit({
          kind: "usage",
          title: "Claude Usage",
          content: `in=${usage.input_tokens} out=${usage.output_tokens} cache_r=${usage.cache_read_tokens ?? 0} cache_w=${usage.cache_write_tokens ?? 0}`,
          meta: usage as unknown as Record<string, unknown>,
        });
      }
      if (obj.structured_output !== undefined) {
        tracker.structuredJson = JSON.stringify(obj.structured_output);
      }
      const errorsArray = Array.isArray(obj.errors) ? obj.errors : [];
      if (obj.is_error === true || errorsArray.length > 0) {
        const subtype = strVal(obj.subtype);
        const parts = [
          errorTextOf(obj.result),
          errorTextOf(obj.error),
          errorTextOf(obj.message),
          ...errorsArray.map((entry) => errorTextOf(entry)),
        ].filter((part) => part.length > 0);
        const errorText =
          [...new Set(parts)].join("; ") || `Claude Code reported ${subtype ?? "an error"}`;
        tracker.lastErrorText = errorText;
        tracker.hasFatalError = true;
        emit({ kind: "error", title: "Claude Code Error", content: errorText });
        return;
      }
      const resultText = extractTextContent(obj.result ?? obj.text ?? obj.output);
      if (resultText) {
        tracker.lastResultText = resultText;
        if (!obj.subtype || obj.subtype === "success") tracker.finalReply = resultText;
        if (tracker.textParts.length === 0) {
          emit({ kind: "text", title: "Result", content: resultText });
        }
      }
      return;
    }

    if (!handleGenericJsonLine(line, tracker, emit)) {
      tracker.textParts.push(line);
      emit({ kind: "text", content: line });
    }
  }
}
