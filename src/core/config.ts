import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  BackendId,
  BuiltinRealBackendId,
  CapabilityTag,
  ConfiguredProtocol,
  CustomAgentSpec,
  CustomAgentSummary,
  CustomBackendId,
  DispatchIdentityPatch,
  DispatchPolicyLayerConfig,
  PlannedGraphLink,
  RealBackendId,
  WorkerRole,
} from "../shared/types.js";

export interface BackendOverrideConfig {
  command?: string;
  defaultModel?: string;
  defaultEffort?: string;
  extraArgs?: string[];
  env?: Record<string, string>;
  envFiles?: Record<string, string>;
  enabled?: boolean;
  /** Launch setting. Only `headless_cli` and `acp` are retained. */
  protocol?: ConfiguredProtocol;
}

function configuredProtocol(value: unknown): ConfiguredProtocol | undefined {
  return value === "headless_cli" || value === "acp" ? value : undefined;
}

function normalizeBackendOverride(raw: unknown): BackendOverrideConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const copy: BackendOverrideConfig = { ...(raw as BackendOverrideConfig) };
  if (copy.protocol !== undefined) {
    const protocol = configuredProtocol(copy.protocol);
    if (protocol) copy.protocol = protocol;
    else delete copy.protocol;
  }
  return copy;
}

function launchSnapshot(raw: unknown): BackendOverrideConfig | null {
  const normalized = normalizeBackendOverride(raw);
  if (!normalized) return null;
  const out: BackendOverrideConfig = {};
  if (typeof normalized.command === "string" && normalized.command) out.command = normalized.command;
  if (Array.isArray(normalized.extraArgs) && normalized.extraArgs.length > 0) {
    out.extraArgs = [...normalized.extraArgs];
  }
  if (normalized.env && typeof normalized.env === "object") out.env = { ...normalized.env };
  if (normalized.envFiles && typeof normalized.envFiles === "object") out.envFiles = { ...normalized.envFiles };
  if (normalized.protocol) out.protocol = normalized.protocol;
  return Object.keys(out).length > 0 ? out : null;
}

/** Keep launch settings, including protocol-only backends, when model cleanup drops the key. */
export function retainBackendProtocols(
  previousBackends: unknown,
  nextBackends: Partial<Record<BackendId, BackendOverrideConfig>>,
): Partial<Record<BackendId, BackendOverrideConfig>> {
  const previous =
    previousBackends && typeof previousBackends === "object" && !Array.isArray(previousBackends)
      ? (previousBackends as Record<string, unknown>)
      : {};
  const merged: Partial<Record<BackendId, BackendOverrideConfig>> = {};
  for (const [key, entry] of Object.entries(nextBackends)) {
    if (!entry) continue;
    const cleaned = normalizeBackendOverride(entry) ?? {};
    const previousLaunch = launchSnapshot(previous[key]);
    if (previousLaunch?.protocol && !cleaned.protocol) cleaned.protocol = previousLaunch.protocol;
    if (Object.keys(cleaned).length > 0) merged[key as BackendId] = cleaned;
  }
  for (const [key, raw] of Object.entries(previous)) {
    if (merged[key as BackendId]) continue;
    const launch = launchSnapshot(raw);
    if (launch) merged[key as BackendId] = launch;
  }
  return merged;
}

export interface PolySwarmConfig {
  configPath: string;
  routes: Record<CapabilityTag, BackendId[]>;
  backends: Partial<Record<BackendId, BackendOverrideConfig>>;
  identities?: Record<string, DispatchIdentityPatch | null>;
  topology?: PlannedGraphLink[];
  globalUiRaw?: DispatchPolicyLayerConfig;
  requireIndependentReviewForMerge?: boolean;
  maxConcurrency: number;
  defaultTurnTimeoutMs: number;
  defaultIdleTimeoutMs: number;
  cooldownMs: number;
  watchdogIntervalMs: number;
  stallThresholdMs: number;
  hookMetricsDir: string;
  historyAwareRouting?: boolean;
  customAgents?: Record<string, CustomAgentSpec>;
}

export const DEFAULT_ROUTES: Record<CapabilityTag, BackendId[]> = {
  architect: ["agy", "claude-code", "cursor", "codex", "grok", "trae", "opencode", "qoder", "codebuddy"],
  author: ["cursor", "codex", "claude-code", "agy", "trae", "qoder", "opencode", "grok", "codebuddy"],
  verifier: ["agy", "claude-code", "grok", "cursor", "codex", "trae", "opencode", "qoder", "codebuddy"],
  research: ["grok", "opencode", "agy", "claude-code", "cursor", "trae", "qoder"],
  enterprise: ["codebuddy", "trae", "agy", "qoder", "opencode"],
  fanout: ["opencode", "agy", "qoder", "grok", "codex", "claude-code", "trae"],
};

export const BUILTIN_REAL_BACKEND_IDS: readonly BuiltinRealBackendId[] = [
  "agy",
  "claude-code",
  "codex",
  "cursor",
  "grok",
  "opencode",
  "qoder",
  "codebuddy",
  "trae",
];

const CUSTOM_BACKEND_ID_RE = /^custom:[a-z0-9][a-z0-9_-]{0,23}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isCustomBackendId(id: string): id is CustomBackendId {
  return CUSTOM_BACKEND_ID_RE.test(id);
}

export function isValidBackendId(id: string): id is BackendId {
  return id === "mock" || (BUILTIN_REAL_BACKEND_IDS as readonly string[]).includes(id) || isCustomBackendId(id);
}

export function validateCustomAgentSpec(input: unknown): CustomAgentSpec {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Custom agent spec must be an object.");
  }
  const raw = input as Record<string, unknown>;
  if (typeof raw.id !== "string" || !isCustomBackendId(raw.id)) {
    throw new Error(`Invalid custom agent id '${String(raw.id)}'. Expected custom:<slug>.`);
  }
  if (raw.protocol !== "acp_stdio") {
    throw new Error("Custom agent protocol must be acp_stdio.");
  }
  if (typeof raw.command !== "string" || raw.command.trim() === "" || raw.command.includes("\0") || /[\r\n]/.test(raw.command)) {
    throw new Error("Custom agent command must be a non-empty string without NUL or newlines.");
  }
  let args: string[] | undefined;
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.some((item) => typeof item !== "string" || item.includes("\0"))) {
      throw new Error("Custom agent args must be an array of strings without NUL.");
    }
    args = [...raw.args];
  }
  let env: Record<string, string> | undefined;
  if (raw.env !== undefined) {
    if (!raw.env || typeof raw.env !== "object" || Array.isArray(raw.env)) {
      throw new Error("Custom agent env must be an object.");
    }
    env = {};
    for (const [key, value] of Object.entries(raw.env)) {
      if (!ENV_KEY_RE.test(key) || typeof value !== "string" || value.includes("\0")) {
        throw new Error(`Invalid custom agent env entry '${key}'.`);
      }
      env[key] = value;
    }
  }
  const now = Date.now();
  const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : raw.id;
  const optionalText = (value: unknown): string | null => {
    if (value === null || value === undefined) return null;
    if (typeof value !== "string") throw new Error("Custom agent text fields must be strings or null.");
    const trimmed = value.trim();
    return trimmed || null;
  };
  return {
    id: raw.id,
    label,
    protocol: "acp_stdio",
    command: raw.command,
    ...(args ? { args } : {}),
    ...(env ? { env } : {}),
    default_model: optionalText(raw.default_model),
    default_effort: optionalText(raw.default_effort),
    vendor_family: optionalText(raw.vendor_family),
    supports_strict_readonly: raw.supports_strict_readonly === true,
    enabled: raw.enabled !== false,
    created_at: typeof raw.created_at === "number" && Number.isFinite(raw.created_at) ? raw.created_at : now,
    updated_at: typeof raw.updated_at === "number" && Number.isFinite(raw.updated_at) ? raw.updated_at : now,
  };
}

export function toCustomAgentSummary(spec: CustomAgentSpec): CustomAgentSummary {
  return {
    id: spec.id,
    label: spec.label,
    protocol: spec.protocol,
    command_basename: path.basename(spec.command),
    args_count: spec.args?.length ?? 0,
    env_keys: Object.keys(spec.env ?? {}).sort(),
    default_model: spec.default_model ?? null,
    default_effort: spec.default_effort ?? null,
    vendor_family: spec.vendor_family ?? null,
    supports_strict_readonly: spec.supports_strict_readonly === true,
    enabled: spec.enabled,
    created_at: spec.created_at,
    updated_at: spec.updated_at,
  };
}

export const EXTRA_BIN_DIRS: string[] = [
  path.join(os.homedir(), ".local", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  path.join(os.homedir(), ".npm-global", "bin"),
  path.join(os.homedir(), ".bun", "bin"),
  path.join(os.homedir(), ".cargo", "bin"),
  path.join(os.homedir(), ".claude", "local"),
];

export function buildAugmentedPath(basePath = process.env.PATH ?? ""): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const dir of [...EXTRA_BIN_DIRS, ...basePath.split(path.delimiter)]) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      parts.push(dir);
    }
  }
  return parts.join(path.delimiter);
}

export function roleToDefaultCapability(role: WorkerRole): CapabilityTag {
  switch (role) {
    case "verifier":
      return "verifier";
    case "researcher":
      return "research";
    case "author":
      return "author";
    default:
      return "author";
  }
}

export function defaultConfigPath(): string {
  return path.join(os.homedir(), ".poly-swarm", "backends.json");
}

export function defaultHookMetricsDir(): string {
  return path.join(os.homedir(), ".poly-swarm", "hooks");
}

export function writeJsonAtomic(target: string, payload: unknown, mode = 0o600): void {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(target).replace(/[^a-zA-Z0-9._-]/g, "_");
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      mode,
    });
    fs.renameSync(tmpPath, target);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

export function loadPolySwarmConfig(configPath?: string): PolySwarmConfig {
  const target = configPath || process.env.POLY_SWARM_CONFIG || defaultConfigPath();
  const globalUiRaw: DispatchPolicyLayerConfig = {};
  const base: PolySwarmConfig = {
    configPath: target,
    routes: structuredClone(DEFAULT_ROUTES),
    backends: {},
    globalUiRaw,
    requireIndependentReviewForMerge: true,
    maxConcurrency: 4,
    defaultTurnTimeoutMs: 30 * 60 * 1000,
    defaultIdleTimeoutMs: 10 * 60 * 1000,
    cooldownMs: 5 * 60 * 1000,
    watchdogIntervalMs: 30 * 1000,
    stallThresholdMs: 90 * 1000,
    hookMetricsDir: defaultHookMetricsDir(),
  };

  if (!fs.existsSync(target)) {
    return base;
  }

  try {
    const raw = fs.readFileSync(target, "utf8");
    const parsed = JSON.parse(raw) as Partial<PolySwarmConfig>;
    if (parsed.routes && typeof parsed.routes === "object") {
      const rawRoutes: Partial<Record<CapabilityTag, BackendId[]>> = {};
      for (const key of Object.keys(base.routes) as CapabilityTag[]) {
        const list = parsed.routes[key];
        if (Array.isArray(list) && list.length > 0) {
          base.routes[key] = list;
          rawRoutes[key] = [...list];
        }
      }
      if (Object.keys(rawRoutes).length > 0) {
        globalUiRaw.routes = rawRoutes;
      }
    }
    if (parsed.backends && typeof parsed.backends === "object" && !Array.isArray(parsed.backends)) {
      const backends: Partial<Record<BackendId, BackendOverrideConfig>> = {};
      for (const [bKey, bCfg] of Object.entries(parsed.backends)) {
        const normalized = normalizeBackendOverride(bCfg);
        if (normalized) backends[bKey as BackendId] = normalized;
      }
      base.backends = backends;
      const rawBackends: NonNullable<DispatchPolicyLayerConfig["backends"]> = {};
      for (const [bKey, bCfg] of Object.entries(parsed.backends)) {
        if (!bCfg || typeof bCfg !== "object") continue;
        const entry: { enabled?: boolean; defaultModel?: string | null; defaultEffort?: string | null } = {};
        if (typeof bCfg.enabled === "boolean") entry.enabled = bCfg.enabled;
        if (typeof bCfg.defaultModel === "string") entry.defaultModel = bCfg.defaultModel;
        if (typeof bCfg.defaultEffort === "string") entry.defaultEffort = bCfg.defaultEffort;
        if (Object.keys(entry).length > 0) {
          rawBackends[bKey as BackendId] = entry;
        }
      }
      if (Object.keys(rawBackends).length > 0) {
        globalUiRaw.backends = rawBackends;
      }
    }
    if (parsed.identities && typeof parsed.identities === "object" && !Array.isArray(parsed.identities)) {
      base.identities = structuredClone(parsed.identities);
      globalUiRaw.identities = structuredClone(parsed.identities);
    }
    if (Array.isArray(parsed.topology)) {
      base.topology = structuredClone(parsed.topology);
      globalUiRaw.topology = structuredClone(parsed.topology);
    }
    if (parsed.requireIndependentReviewForMerge === false) {
      base.requireIndependentReviewForMerge = false;
    }
    if (typeof parsed.maxConcurrency === "number" && parsed.maxConcurrency >= 1) {
      base.maxConcurrency = Math.min(16, Math.floor(parsed.maxConcurrency));
    }
    if (typeof parsed.defaultTurnTimeoutMs === "number" && parsed.defaultTurnTimeoutMs >= 1000) {
      base.defaultTurnTimeoutMs = parsed.defaultTurnTimeoutMs;
    }
    if (
      typeof parsed.defaultIdleTimeoutMs === "number" &&
      (parsed.defaultIdleTimeoutMs === 0 || parsed.defaultIdleTimeoutMs >= 1000)
    ) {
      base.defaultIdleTimeoutMs = parsed.defaultIdleTimeoutMs;
    }
    if (typeof parsed.cooldownMs === "number" && parsed.cooldownMs >= 1000) {
      base.cooldownMs = parsed.cooldownMs;
    }
    if (typeof parsed.watchdogIntervalMs === "number" && parsed.watchdogIntervalMs >= 500) {
      base.watchdogIntervalMs = parsed.watchdogIntervalMs;
    }
    if (typeof parsed.stallThresholdMs === "number" && parsed.stallThresholdMs >= 1000) {
      base.stallThresholdMs = parsed.stallThresholdMs;
    }
    if (parsed.historyAwareRouting === true) base.historyAwareRouting = true;
    if (parsed.customAgents && typeof parsed.customAgents === "object" && !Array.isArray(parsed.customAgents)) {
      const customAgents: Record<string, CustomAgentSpec> = {};
      for (const [key, value] of Object.entries(parsed.customAgents)) {
        try {
          const spec = validateCustomAgentSpec(value);
          customAgents[spec.id] = spec;
          if (key !== spec.id) {
            console.error(`[poly-swarm] custom agent key '${key}' does not match id '${spec.id}', stored under id.`);
          }
        } catch (err) {
          console.error(`[poly-swarm] ignored invalid custom agent '${key}':`, err);
        }
      }
      if (Object.keys(customAgents).length > 0) base.customAgents = customAgents;
    }
    if (typeof parsed.hookMetricsDir === "string" && parsed.hookMetricsDir.trim()) {
      base.hookMetricsDir = parsed.hookMetricsDir;
    }
  } catch (err) {
    console.error(`[poly-swarm] failed to parse config at ${target}:`, err);
  }
  const envTurnMs = Number(process.env.POLY_SWARM_TURN_TIMEOUT_MS);
  if (Number.isFinite(envTurnMs) && envTurnMs >= 1000) {
    base.defaultTurnTimeoutMs = Math.floor(envTurnMs);
  }
  const envIdleRaw = process.env.POLY_SWARM_IDLE_TIMEOUT_MS;
  if (envIdleRaw !== undefined && envIdleRaw.trim() !== "") {
    const envIdleMs = Number(envIdleRaw);
    if (Number.isFinite(envIdleMs) && (envIdleMs === 0 || envIdleMs >= 1000)) {
      base.defaultIdleTimeoutMs = Math.floor(envIdleMs);
    }
  }
  return base;
}

export function updateBackendOverride(
  config: PolySwarmConfig,
  backend: RealBackendId,
  patch: {
    enabled?: boolean;
    defaultModel?: string | null;
    defaultEffort?: string | null;
  },
): BackendOverrideConfig {
  const previous = { ...config.backends };
  const prev = config.backends[backend] ? { ...config.backends[backend] } : {};
  if (patch.enabled !== undefined) {
    if (patch.enabled) {
      delete prev.enabled;
    } else {
      prev.enabled = false;
    }
  }
  if (patch.defaultModel !== undefined) {
    const trimmed = typeof patch.defaultModel === "string" ? patch.defaultModel.trim() : "";
    if (trimmed) {
      prev.defaultModel = trimmed;
    } else {
      delete prev.defaultModel;
    }
  }
  if (patch.defaultEffort !== undefined) {
    const trimmed = typeof patch.defaultEffort === "string" ? patch.defaultEffort.trim() : "";
    if (trimmed) {
      prev.defaultEffort = trimmed;
    } else {
      delete prev.defaultEffort;
    }
  }
  if (Object.keys(prev).length > 0) config.backends[backend] = prev;
  else delete config.backends[backend];
  config.backends = retainBackendProtocols(previous, config.backends);
  return config.backends[backend] ?? {};
}

export function savePolySwarmConfig(configPath: string, config: PolySwarmConfig): void {
  const target = configPath || config.configPath || defaultConfigPath();

  let existing: Record<string, unknown> = {};
  if (fs.existsSync(target)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }
  }

  config.backends = retainBackendProtocols(existing.backends, config.backends);
  const nextPayload: Record<string, unknown> = {
    ...existing,
    routes: config.routes,
    backends: config.backends,
  };
  if (config.identities && Object.keys(config.identities).length > 0) {
    nextPayload.identities = config.identities;
  } else {
    delete nextPayload.identities;
  }
  if (config.topology && config.topology.length > 0) {
    nextPayload.topology = config.topology;
  } else {
    delete nextPayload.topology;
  }
  // customAgents stays as read from disk. upsert/delete own that field, so a
  // stale in-memory snapshot cannot restore or drop agents.
  if (!Object.prototype.hasOwnProperty.call(existing, "customAgents")) {
    delete nextPayload.customAgents;
  }

  writeJsonAtomic(target, nextPayload, 0o600);
}

function readConfigDocument(configPath?: string): { target: string; existing: Record<string, unknown> } {
  const target = configPath || process.env.POLY_SWARM_CONFIG || defaultConfigPath();
  if (!fs.existsSync(target)) return { target, existing: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { target, existing: parsed as Record<string, unknown> };
    }
  } catch (err) {
    console.error(`[poly-swarm] failed to parse config at ${target}:`, err);
  }
  return { target, existing: {} };
}

function customAgentMap(existing: Record<string, unknown>): Record<string, unknown> {
  const raw = existing.customAgents;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return { ...(raw as Record<string, unknown>) };
}

export function listCustomAgentSpecs(configPath?: string): CustomAgentSpec[] {
  const { existing } = readConfigDocument(configPath);
  const specs: CustomAgentSpec[] = [];
  for (const [key, value] of Object.entries(customAgentMap(existing))) {
    try {
      const spec = validateCustomAgentSpec(value);
      specs.push(spec);
      if (key !== spec.id) {
        console.error(`[poly-swarm] custom agent key '${key}' does not match id '${spec.id}'.`);
      }
    } catch (err) {
      console.error(`[poly-swarm] ignored invalid custom agent '${key}':`, err);
    }
  }
  return specs.sort((a, b) => a.id.localeCompare(b.id));
}

export function upsertCustomAgentSpec(spec: CustomAgentSpec, configPath?: string): CustomAgentSpec {
  const clean = validateCustomAgentSpec(spec);
  const { target, existing } = readConfigDocument(configPath);
  const current = customAgentMap(existing);
  const previous = current[clean.id];
  const createdAt =
    previous && typeof previous === "object" && !Array.isArray(previous) &&
    typeof (previous as CustomAgentSpec).created_at === "number"
      ? (previous as CustomAgentSpec).created_at
      : clean.created_at;
  const next: CustomAgentSpec = { ...clean, created_at: createdAt, updated_at: Date.now() };
  current[next.id] = next;
  existing.customAgents = current;
  writeJsonAtomic(target, existing, 0o600);
  return next;
}

export function deleteCustomAgentSpec(id: string, configPath?: string): boolean {
  if (!isCustomBackendId(id)) {
    throw new Error(`Invalid custom agent id '${id}'.`);
  }
  const { target, existing } = readConfigDocument(configPath);
  const current = customAgentMap(existing);
  if (!Object.prototype.hasOwnProperty.call(current, id)) return false;
  delete current[id];
  if (Object.keys(current).length > 0) existing.customAgents = current;
  else delete existing.customAgents;
  writeJsonAtomic(target, existing, 0o600);
  return true;
}
