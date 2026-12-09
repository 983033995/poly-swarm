import type { BackendModelOption } from "../../shared/types.js";
import type { BackendOverrideConfig } from "../config.js";
import {
  BaseCliAdapter,
  findBinaryInPath,
  safeJsonParse,
  strVal,
  type AdapterCapabilities,
  type AdapterRunInput,
  type NormalizedEvent,
  type ProviderCreditsSnapshot,
  type StreamTurnTracker,
} from "./base.js";
import { handleGenericJsonLine } from "./json_helpers.js";
import {
  getStaticFallbackModels,
  mergeModelOptions,
  parseQoderModelsOutput,
  runCliListCmd,
} from "./models.js";

/**
 * Extract Qoder CLI session-cumulative credits strictly from terminal `result.total_credits`.
 * Assistant message usage credits and account quota fields are never mixed in.
 */
export function extractQoderResultCredits(
  obj: Record<string, unknown>,
): ProviderCreditsSnapshot | null {
  const type = (strVal(obj.type) ?? strVal(obj.event) ?? "").toLowerCase();
  if (type !== "result") return null;
  const totalCredits = obj.total_credits;
  if (typeof totalCredits !== "number" || !Number.isFinite(totalCredits) || totalCredits < 0) {
    return null;
  }
  return {
    credits: totalCredits,
    scope: "session",
    status: "known",
  };
}

export class QoderAdapter extends BaseCliAdapter {
  readonly id = "qoder" as const;
  protected override readonly guardReadonlyExtraArgs = true;
  readonly capabilities: AdapterCapabilities = {
    supportsAcp: false,
    cliSupportsAcp: true,
    activeProtocol: "headless_cli",
    supportsHeadless: true,
    supportsResume: true,
    supportsExactUsage: false,
    supportsStrictReadonly: true,
    defaultBinaryCandidates: ["qodercli"],
    versionArgs: ["--version"],
  };

  override async listAvailableModels(override?: BackendOverrideConfig): Promise<BackendModelOption[]> {
    const fallback = getStaticFallbackModels("qoder", override);
    const bin = findBinaryInPath(this.capabilities.defaultBinaryCandidates, override?.command);
    if (!bin) return fallback;
    const raw = await runCliListCmd(bin, ["--list-models"], 6000);
    if (!raw) return fallback;
    const detected = parseQoderModelsOutput(raw);
    if (detected.length === 0) return fallback;
    return mergeModelOptions(detected, fallback, override?.defaultModel, Date.now());
  }

  buildCommand(input: AdapterRunInput): { args: string[]; trailingArgs: string[] } {
    const args: string[] = [
      "-p",
      "-w",
      input.cwd,
      "-o",
      "stream-json",
    ];
    if (input.sessionId) {
      args.push("-r", input.sessionId);
    }
    if (input.mode === "readonly") {
      args.push("--permission-mode", "dont_ask", "--disallowed-tools", "Write,Edit,MultiEdit,NotebookEdit,Bash");
    } else {
      args.push("--yolo");
    }
    const model = input.model ?? input.override?.defaultModel;
    if (model) args.push("-m", model);
    const effort = input.effort ?? input.override?.defaultEffort;
    if (effort) args.push("--reasoning-effort", effort);
    return { args, trailingArgs: ["--", input.prompt] };
  }

  protected handleStdoutLine(
    line: string,
    tracker: StreamTurnTracker,
    emit: (ev: NormalizedEvent) => void,
  ): void {
    const obj = safeJsonParse(line);
    if (!obj) tracker.finalReply = null;
    const credits = obj ? extractQoderResultCredits(obj) : null;
    if (credits) tracker.providerCredits = credits;
    if (!handleGenericJsonLine(line, tracker, emit)) {
      tracker.textParts.push(line);
      emit({ kind: "text", content: line });
      return;
    }
    if (credits && tracker.usage) {
      tracker.usage = {
        ...tracker.usage,
        provider_credits: credits.credits,
        provider_credits_scope: credits.scope,
        provider_credits_status: credits.status,
      };
    }
  }
}
