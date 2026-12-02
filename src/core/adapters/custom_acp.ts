import type { BackendModelOption, CustomAgentSpec, CustomBackendId } from "../../shared/types.js";
import type { BackendOverrideConfig } from "../config.js";
import { runAcpTurn } from "./acp_client.js";
import {
  buildCompanyEnv,
  buildEstimatedUsage,
  findBinaryInPath,
  probeBinaryVersion,
  readBackendEnvFiles,
  sanitizeCompanyEnvVars,
  type AdapterCapabilities,
  type AdapterRunInput,
  type AdapterRunResult,
  type WorkerAdapter,
} from "./base.js";

/**
 * Bridges a user-level custom ACP agent (custom:<slug>) into the shared
 * runAcpTurn loop. The spec is already validated and redacted at the config
 * boundary; this adapter only launches it and forwards approvals.
 */
export class CustomAcpAdapter implements WorkerAdapter {
  readonly id: CustomBackendId;
  readonly capabilities: AdapterCapabilities;

  constructor(private readonly spec: CustomAgentSpec) {
    this.id = spec.id;
    this.capabilities = {
      supportsAcp: true,
      cliSupportsAcp: true,
      activeProtocol: "acp",
      supportsHeadless: false,
      supportsResume: true,
      supportsExactUsage: true,
      supportsStrictReadonly: spec.supports_strict_readonly === true,
      defaultBinaryCandidates: [spec.command],
      versionArgs: ["--version"],
    };
  }

  buildCommand(input: AdapterRunInput): { args: string[] } {
    return { args: [...(this.spec.args ?? []), ...(input.override?.extraArgs ?? [])] };
  }

  async checkHealth(
    override?: BackendOverrideConfig,
  ): Promise<{
    backend: CustomBackendId;
    installed: number;
    binary_path: string | null;
    version: string | null;
    supports_acp: number;
    cli_supports_acp: number;
    active_protocol: "acp";
    supports_headless: number;
    supports_resume: number;
    supports_exact_usage: number;
    supports_strict_readonly: number;
    vendor_family?: string;
    last_checked_at: number;
  }> {
    const binaryPath = findBinaryInPath(this.capabilities.defaultBinaryCandidates, override?.command);
    const version = binaryPath ? await probeBinaryVersion(binaryPath, this.capabilities.versionArgs) : null;
    return {
      backend: this.id,
      installed: binaryPath ? 1 : 0,
      binary_path: binaryPath,
      version,
      supports_acp: 1,
      cli_supports_acp: 1,
      active_protocol: "acp",
      supports_headless: 0,
      supports_resume: 1,
      supports_exact_usage: 1,
      supports_strict_readonly: this.capabilities.supportsStrictReadonly ? 1 : 0,
      ...(this.spec.vendor_family ? { vendor_family: this.spec.vendor_family } : {}),
      last_checked_at: Date.now(),
    };
  }

  async listAvailableModels(override?: BackendOverrideConfig): Promise<BackendModelOption[]> {
    const model = this.spec.default_model ?? override?.defaultModel;
    return typeof model === "string" && model.trim()
      ? [{ id: model.trim(), label: model.trim(), source: "fallback" }]
      : [];
  }

  async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
    const binaryPath = findBinaryInPath(
      this.capabilities.defaultBinaryCandidates,
      input.override?.command,
    );
    if (!binaryPath) {
      const message = `Custom agent binary not found for '${this.id}' (tried: ${this.spec.command})`;
      input.onEvent({ kind: "error", title: "Binary Missing", content: message });
      return {
        ok: false,
        outputText: "",
        actualModel: null,
        errorKind: "binary_missing",
        errorMessage: message,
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
        actualModel: null,
        errorKind: "config_error",
        errorMessage: message,
        usage: buildEstimatedUsage(input.prompt, ""),
        durationMs: 0,
        toolCallsCount: 0,
        exitCode: null,
      };
    }

    const model = input.model ?? this.spec.default_model ?? input.override?.defaultModel ?? null;
    return runAcpTurn({
      command: binaryPath,
      args: [...(this.spec.args ?? []), ...(input.override?.extraArgs ?? [])],
      cwd: input.cwd,
      env: {
        ...sanitizeCompanyEnvVars(this.spec.env),
        ...(input.override?.env ?? {}),
        ...envFiles,
        ...buildCompanyEnv(this.id, input),
      },
      prompt: input.prompt,
      sessionId: input.sessionId,
      model,
      timeoutMs: input.timeoutMs,
      idleTimeoutMs: input.idleTimeoutMs,
      signal: input.signal,
      approvalBridge: input.approvalBridge,
      onEvent: input.onEvent,
    });
  }
}
