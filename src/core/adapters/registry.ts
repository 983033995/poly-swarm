import type { BackendHealth, BackendId, CustomAgentSpec, RealBackendId } from "../../shared/types.js";
import { isCustomBackendId, type PolySwarmConfig } from "../config.js";
import type { PolySwarmDB } from "../db.js";
import { AgyAdapter } from "./agy.js";
import type { WorkerAdapter } from "./base.js";
import { ClaudeCodeAdapter } from "./claude_code.js";
import { CodeBuddyAdapter } from "./codebuddy.js";
import { CodexAdapter } from "./codex.js";
import { CursorAdapter } from "./cursor.js";
import { CustomAcpAdapter } from "./custom_acp.js";
import { GrokAdapter } from "./grok.js";
import { MockAdapter } from "./mock.js";
import { OpenCodeAdapter } from "./opencode.js";
import { QoderAdapter } from "./qoder.js";
import { TraeAdapter } from "./trae.js";

export const REAL_BACKEND_IDS: RealBackendId[] = [
  "agy",
  "claude-code",
  "cursor",
  "grok",
  "opencode",
  "codex",
  "qoder",
  "codebuddy",
  "trae",
];

export class AdapterRegistry {
  private readonly adapters = new Map<BackendId, WorkerAdapter>();
  private readonly customAdapterIds = new Set<BackendId>();

  constructor() {
    const list: WorkerAdapter[] = [
      new AgyAdapter(),
      new ClaudeCodeAdapter(),
      new CursorAdapter(),
      new GrokAdapter(),
      new OpenCodeAdapter(),
      new CodexAdapter(),
      new QoderAdapter(),
      new CodeBuddyAdapter(),
      new TraeAdapter(),
      new MockAdapter(),
    ];
    for (const adapter of list) {
      this.adapters.set(adapter.id, adapter);
    }
  }

  get(id: BackendId): WorkerAdapter {
    const found = this.adapters.get(id);
    if (!found) {
      throw new Error(`Unknown backend adapter: '${id}'`);
    }
    return found;
  }

  /**
   * Reconcile custom ACP adapters against the user-level spec list. Built-in
   * adapters are never removed; disabled or deleted custom agents are.
   */
  syncCustomAdapters(specs: CustomAgentSpec[]): void {
    const keep = new Set<BackendId>();
    for (const spec of specs) {
      if (!isCustomBackendId(spec.id) || !spec.enabled) continue;
      this.adapters.set(spec.id, new CustomAcpAdapter(spec));
      this.customAdapterIds.add(spec.id);
      keep.add(spec.id);
    }
    for (const id of [...this.customAdapterIds]) {
      if (keep.has(id)) continue;
      this.adapters.delete(id);
      this.customAdapterIds.delete(id);
    }
  }

  listIds(includeMock = false, includeCustom = false): BackendId[] {
    const ids: BackendId[] = [...REAL_BACKEND_IDS];
    if (includeCustom) ids.push(...this.customAdapterIds);
    if (includeMock) ids.push("mock");
    return ids;
  }

  async detectAllBackends(
    db: PolySwarmDB,
    config: PolySwarmConfig,
    includeMock = false,
  ): Promise<BackendHealth[]> {
    const enabledCustomSpecs = Object.values(config.customAgents ?? {}).filter(
      (spec): spec is CustomAgentSpec => Boolean(spec) && spec.enabled === true && isCustomBackendId(spec.id),
    );
    this.syncCustomAdapters(enabledCustomSpecs);
    const ids = this.listIds(includeMock, true);
    const checks = await Promise.all(
      ids.map(async (id) => {
        const adapter = this.get(id);
        const override = config.backends[id];
        const supports_strict_readonly = adapter.capabilities.supportsStrictReadonly ? 1 : 0;
        if (override?.enabled === false) {
          return {
            backend: id,
            installed: 0,
            binary_path: null,
            version: "disabled in config",
            supports_acp: adapter.capabilities.supportsAcp ? 1 : 0,
            cli_supports_acp: adapter.capabilities.cliSupportsAcp ? 1 : 0,
            active_protocol: adapter.capabilities.activeProtocol ?? "headless_cli",
            supports_headless: adapter.capabilities.supportsHeadless ? 1 : 0,
            supports_resume: adapter.capabilities.supportsResume ? 1 : 0,
            supports_exact_usage: adapter.capabilities.supportsExactUsage ? 1 : 0,
            supports_strict_readonly,
            last_checked_at: Date.now(),
          };
        }
        return { ...(await adapter.checkHealth(override)), supports_strict_readonly };
      }),
    );

    for (const item of checks) {
      db.upsertBackendHealth(item);
    }
    return db.listBackendHealth();
  }
}
