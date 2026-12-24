import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ApprovalDecision,
  ApprovalOptionItem,
  ApprovalReasonCode,
  BackendHealth,
  BackendId,
  BackendModelOption,
  ErrorKind,
  EventKind,
  ProviderCreditsScope,
  ProviderCreditsStatus,
  UsageAccuracy,
} from "../../shared/types.js";
import { buildAugmentedPath, type BackendOverrideConfig } from "../config.js";
import { agyProfileCommand, type AgyLaunchProfile } from "../agy_accounts.js";
import { isAgyAccountVerificationRequired } from "../agy_account_verification.js";

const execFileAsync = promisify(execFile);

export interface NormalizedEvent {
  kind: EventKind;
  title?: string;
  content: string;
  meta?: Record<string, unknown>;
}

export interface ProviderCreditsSnapshot {
  credits: number;
  scope: ProviderCreditsScope;
  status: ProviderCreditsStatus;
}

export type UsageSnapshotScope = "thread_cumulative" | "turn_delta";

export interface UsageSnapshotFrame {
  scope: UsageSnapshotScope;
  backend?: BackendId;
  threadId?: string | null;
  seq: number;
  vendorSeq?: number | null;
  logicalTurnIndex?: number;
  vendorTurnId?: string | null;
  accuracy: UsageAccuracy;
  input_tokens?: number | null;
  output_tokens?: number | null;
  reasoning_tokens?: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  total_tokens?: number | null;
  cost_usd?: number | null;
}

export interface UsageSummary {
  accuracy: UsageAccuracy;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  total_tokens?: number;
  cost_usd?: number | null;
  provider_credits?: number | null;
  provider_credits_scope?: ProviderCreditsScope | null;
  provider_credits_status?: ProviderCreditsStatus | null;
  usageSnapshots?: UsageSnapshotFrame[];
}

export interface AdapterApprovalRequest {
  rpcId: string | number;
  connectionId: string;
  vendorTurnId?: string | null;
  toolCallId?: string | null;
  toolName?: string | null;
  actionKind: string;
  title: string;
  preview: string;
  rawTargetPaths?: string[];
  options: ApprovalOptionItem[];
}

export interface AdapterApprovalResolution {
  approvalId: string;
  decision: ApprovalDecision;
  selectedOptionId: string | null;
  reasonCode: ApprovalReasonCode;
}

export interface AdapterTurnApprovalBridge {
  requestApproval: (req: AdapterApprovalRequest, signal?: AbortSignal) => Promise<AdapterApprovalResolution>;
  markDelivery?: (approvalId: string, status: "sent" | "failed" | "unknown") => void;
}

/** Resolved per-company isolation passed to adapters by the engine. */
export interface AdapterCompanyProfile {
  companyId: string;
  profileDir?: string | null;
  envVars?: Record<string, string>;
}

export interface AdapterRunInput {
  cwd: string;
  prompt: string;
  /** Host-authored offsets into prompt, excluding pinned patches and private evidence appended to the brief. */
  workspaceBrief?: { start: number; end: number; requiredFiles?: string[] };
  mode: "readonly" | "write";
  /** The host has attached evidence for a formal review of a fixed revision. */
  formalReview?: boolean;
  /** Engine-controlled: both synthetic qualification and the matching isolated author turn. */
  commitRequired?: boolean;
  sessionId?: string | null;
  model?: string | null;
  effort?: string | null;
  jsonSchema?: Record<string, unknown> | null;
  timeoutMs: number;
  idleTimeoutMs?: number;
  hookMetricsDir: string;
  override?: BackendOverrideConfig;
  agyProfile?: AgyLaunchProfile;
  companyProfile?: AdapterCompanyProfile;
  signal?: AbortSignal;
  approvalBridge?: AdapterTurnApprovalBridge;
  onEvent: (event: NormalizedEvent) => void;
}

export interface AdapterRunResult {
  ok: boolean;
  /** Continuing this session could repeat a denied workspace read. */
  deniedWorkspaceRead?: boolean;
  outputText: string;
  /** Terminal assistant reply only; null means the stream did not prove a completed reply. */
  finalReply?: string | null;
  structuredJson?: string | null;
  sessionId?: string | null;
  actualModel?: string | null;
  errorKind: ErrorKind;
  errorMessage?: string | null;
  usage: UsageSummary;
  usageSnapshots?: UsageSnapshotFrame[];
  durationMs: number;
  toolCallsCount: number;
  hadFileChange?: boolean;
  exitCode: number | null;
}

export interface AdapterCapabilities {
  supportsAcp: boolean;
  cliSupportsAcp?: boolean;
  activeProtocol?: "headless_cli" | "app_server" | "acp";
  supportsHeadless: boolean;
  supportsResume: boolean;
  supportsExactUsage: boolean;
  supportsStrictReadonly: boolean;
  hasOsReadonlySandbox?: boolean;
  defaultBinaryCandidates: string[];
  versionArgs?: string[];
}

export interface WorkerAdapter {
  readonly id: BackendId;
  readonly capabilities: AdapterCapabilities;
  buildCommand(input: AdapterRunInput, binaryPath: string): {
    args: string[];
    trailingArgs?: string[];
    env?: Record<string, string>;
    stdinText?: string;
  };
  checkHealth(override?: BackendOverrideConfig): Promise<
    Omit<BackendHealth, "cooldown_until" | "cooldown_reason">
  >;
  listAvailableModels?(override?: BackendOverrideConfig, agyProfile?: AgyLaunchProfile): Promise<BackendModelOption[]>;
  runTurn(input: AdapterRunInput): Promise<AdapterRunResult>;
}

export function safeJsonParse(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const val = JSON.parse(trimmed) as unknown;
    if (val && typeof val === "object" && !Array.isArray(val)) {
      return val as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function strVal(val: unknown): string | null {
  return typeof val === "string" && val.length > 0 ? val : null;
}

export function numVal(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

/**
 * Heuristic token estimator for backends that omit usage metrics.
 * Counts ~1.5 chars per token for CJK and ~3.8 chars per token for Latin text.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) {
      cjk += 1;
    }
  }
  const nonCjk = text.length - cjk;
  return Math.max(1, Math.ceil(cjk / 1.4 + nonCjk / 3.8));
}

export function buildEstimatedUsage(prompt: string, output: string): UsageSummary {
  const input_tokens = estimateTokens(prompt);
  const output_tokens = estimateTokens(output);
  return {
    accuracy: "estimated",
    input_tokens,
    output_tokens,
    reasoning_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: input_tokens + output_tokens,
    cost_usd: null,
  };
}

export function readCursorHookUsage(
  hookDir: string,
  sessionId: string | null | undefined,
): UsageSummary | null {
  if (!sessionId || !hookDir) return null;
  const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, "");
  const candidates = [
    path.join(hookDir, `cursor-${safeId}.json`),
    path.join(hookDir, `${safeId}.json`),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      const input = numVal(data.input_tokens) ?? 0;
      const output = numVal(data.output_tokens) ?? 0;
      const cacheRead = numVal(data.cache_read_tokens) ?? 0;
      const cacheWrite = numVal(data.cache_write_tokens) ?? 0;
      const reasoning = numVal(data.reasoning_tokens) ?? 0;
      if (input + output + cacheRead + cacheWrite > 0) {
        return {
          accuracy: "hook",
          input_tokens: input,
          output_tokens: output,
          reasoning_tokens: reasoning,
          cache_read_tokens: cacheRead,
          cache_write_tokens: cacheWrite,
          total_tokens: input + output + reasoning + cacheRead + cacheWrite,
          cost_usd: numVal(data.cost_usd),
        };
      }
    } catch {
      // ignore malformed hook metric file
    }
  }
  return null;
}

export function isMissingWorkerEnvironment(message: string): boolean {
  return /missing environment variable:|private environment file for/i.test(message);
}

export function readBackendEnvFiles(files: BackendOverrideConfig["envFiles"]): Record<string, string> {
  const env: Record<string, string> = Object.create(null);
  for (const [key, file] of Object.entries(files ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error("Invalid variable name in backend envFiles.");
    }
    try {
      if (!path.isAbsolute(file)) throw new Error();
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() ||
            stat.size < 1 || stat.size > 16_384) throw new Error();
        const buf = Buffer.alloc(16_385);
        const length = fs.readSync(fd, buf, 0, buf.length, 0);
        if (length > 16_384) throw new Error();
        const value = buf.toString("utf8", 0, length).replace(/\r?\n$/, "");
        if (!value.trim() || /[\r\n\0]/.test(value)) throw new Error();
        env[key] = value;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      throw new Error(`Missing, invalid or unreadable private environment file for ${key}.`);
    }
  }
  return env;
}

const COMPANY_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Variables that must never be supplied by a registered company profile:
 * process paths, loader hooks and shell startup files are all isolation or
 * code-execution vectors. The raised PATH is always preserved by the spawner.
 */
const PROTECTED_COMPANY_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "NODE_OPTIONS",
  "NODE_PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "BASH_ENV",
  "ENV",
  "SHELL",
  "PWD",
  "USER",
  "LOGNAME",
  // Native isolation variables are owned by companyProfile.profileDir only.
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "POLY_SWARM_PROFILE_DIR",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
]);

const COMPANY_PROXY_ENV_KEYS = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
]);

/** Drop invalid names, empty/NUL values and protected isolation keys. */
export function sanitizeCompanyEnvVars(raw: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!COMPANY_ENV_KEY_RE.test(key)) continue;
    if (PROTECTED_COMPANY_ENV_KEYS.has(key.toUpperCase())) continue;
    if (typeof value !== "string" || value.length === 0 || value.includes("\0")) continue;
    out[key] = value;
  }
  return out;
}

function sanitizeProfileDir(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\0") || /[\r\n]/.test(trimmed) || !path.isAbsolute(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Build the per-company environment for a CLI or ACP adapter. Company profile
 * directories are mapped to each backend's native home variable; other
 * backends receive POLY_SWARM_PROFILE_DIR for informational isolation.
 */
export function buildCompanyEnv(backend: BackendId, input: AdapterRunInput): Record<string, string> {
  const env = sanitizeCompanyEnvVars(input.companyProfile?.envVars);
  const profileDir = sanitizeProfileDir(input.companyProfile?.profileDir);
  if (profileDir) {
    if (backend === "claude-code") env.CLAUDE_CONFIG_DIR = profileDir;
    else if (backend === "codex") env.CODEX_HOME = profileDir;
    else env.POLY_SWARM_PROFILE_DIR = profileDir;
  }
  return env;
}

/**
 * A managed AGY profile already owns HOME/TMPDIR and the token store. Only
 * proxy tuning can be layered on top of it; anything else must be rejected
 * instead of silently dropped.
 */
function hasManagedAgyProfileConflict(input: AdapterRunInput): boolean {
  const companyProfile = input.companyProfile;
  if (!companyProfile) return false;
  if (typeof companyProfile.profileDir === "string" && companyProfile.profileDir.trim()) return true;
  for (const key of Object.keys(companyProfile.envVars ?? {})) {
    // Must match agyProxyEnv's exact-case lookup; mixed-case keys would be
    // dropped there and silently fall back to the backend default proxy.
    if (!COMPANY_PROXY_ENV_KEYS.has(key)) return true;
  }
  return false;
}

const CURSOR_USAGE_LIMIT_RE =
  /^.*?(?:^|\n)\s*(?:error:\s*)?actionrequirederror:\s*increase limits for faster responses[.!]?\s*you['’]re out of usage\b/i;

function stripAnsi(text: string): string {
  return text.replace(/\u001b(?:\[[0-9;]*m|\][^\u0007]*(?:\u0007|\u001b\\))/g, "");
}

function matchesCursorUsageLimit(text: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const normalized = stripAnsi(line).replace(/[^\S\n]+/g, " ").trim();
    return normalized.length > 0 && CURSOR_USAGE_LIMIT_RE.test(normalized);
  });
}

export function classifyError(params: {
  exitCode: number | null;
  stderr: string;
  lastErrorText?: string | null;
  hasFatalError?: boolean;
  hasOutput?: boolean;
  timedOut: boolean;
  cancelled: boolean;
  backend?: BackendId;
}): ErrorKind {
  if (params.cancelled) return "cancelled";
  if (params.timedOut) return "timeout";
  if (
    params.exitCode === 0 &&
    !params.hasFatalError &&
    !params.lastErrorText &&
    params.hasOutput !== false
  ) {
    return "none";
  }

  if (!params.backend || params.backend === "cursor") {
    const parts = [params.lastErrorText, params.stderr].filter(
      (part): part is string => typeof part === "string" && part.length > 0,
    );
    if (parts.some((part) => matchesCursorUsageLimit(part))) return "quota_exhausted";
  }

  const combined = `${params.lastErrorText ?? ""}\n${params.stderr}`.toLowerCase();

  if (isMissingWorkerEnvironment(combined)) return "config_error";
  const genericPermissionDenial =
    /permission check failed for unsandboxed|permission required:.*headless run cannot ask for approval/.test(combined);
  // Claude reports tool denials in prose. HTTP 401/403 from the provider must
  // stay on the auth path, so this narrower pattern is backend-scoped.
  const claudeToolDenial =
    params.backend === "claude-code" &&
    !/\b401\b|\b403\b/.test(combined) &&
    /permission (?:denied|has been denied|to use [^\n]* (?:has been|was) denied)|tool [^\n]* (?:is )?not allowed|disallowed (?:tool|by permission)/.test(
      combined,
    );
  if (genericPermissionDenial || claudeToolDenial) {
    return "permission_denied";
  }
  if (/agent turn stopped after repeated resume attempts made no progress|^\s*(?:error:\s*)?\[unavailable\]\s*$/m.test(combined)) {
    return "connection_error";
  }
  if (params.backend === "agy" && isAgyAccountVerificationRequired(combined)) return "auth_error";
  if (
    /\b401\b|\b403\b|unauthorized|not logged in|login required|authentication required|please use \/login|please run \/login|invalid api key|auth_unavailable|not authenticated|workspace trust required|do you trust the contents of this directory|no trae auth token|headless codebase git authentication failed/.test(
      combined,
    )
  ) {
    return "auth_error";
  }
  if (
    /\b429\b|rate[ _-]?limit|\bquota\b|insufficient[ _-]?(?:quota|credits?)|usage[ _-]?limit|out of credits?|credit[ _-]?(?:limit|exhausted)|resource has been exhausted|too many requests|\boverloaded\b|\bcapacity\b/.test(
      combined,
    )
  ) {
    return "quota_exhausted";
  }
  if (
    /\b400\b[\s\S]{0,160}model|model\s+\[?[^\]]+\]?\s+(?:service info )?not found|ambiguous model|specify a model key|unknown model|invalid model|unsupported model/.test(
      combined,
    )
  ) {
    return "config_error";
  }
  if (params.exitCode === 0) {
    return params.hasFatalError ? "unknown" : "none";
  }
  return "unknown";
}

export function findBinaryInPath(candidates: string[], overrideCmd?: string): string | null {
  const list = overrideCmd ? [overrideCmd, ...candidates] : candidates;
  const searchDirs = buildAugmentedPath().split(path.delimiter).filter(Boolean);

  for (const candidate of list) {
    if (!candidate) continue;
    if (path.isAbsolute(candidate)) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    }
    for (const dir of searchDirs) {
      const full = path.join(dir, candidate);
      try {
        const stat = fs.statSync(full);
        if (stat.isFile()) {
          fs.accessSync(full, fs.constants.X_OK);
          return full;
        }
      } catch {
        // continue
      }
    }
  }
  return null;
}

export async function probeBinaryVersion(
  binaryPath: string,
  versionArgs: string[] = ["--version"],
): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, versionArgs, {
      timeout: 3000,
      env: workerProcessEnv(),
    });
    const text = (stdout || stderr || "").trim();
    return text.split(/\r?\n/)[0]?.slice(0, 120) || null;
  } catch {
    return null;
  }
}

export interface SpawnStreamingResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  timeoutReason?: "hard" | "idle" | null;
  cancelled: boolean;
  durationMs: number;
}

export interface IdleTimeoutControl {
  pauseIdle(): void;
  resumeIdle(): void;
}

const CLI_KILL_GRACE_MS = 3_000;
const CLI_KILL_DRAIN_MS = 300;

/** A worker is a new seat, not a continuation of its host conversation. Only
 * an explicitly supplied per-seat profile directory survives this filter. */
export function workerProcessEnv(overrides: Record<string, string> = {}, replace = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(replace ? {} : process.env), PATH: buildAugmentedPath(), ...overrides };
  for (const key of Object.keys(env)) {
    if (/^(?:POLY_SWARM_|ANTIGRAVITY_|CODEX_THREAD_ID$)/i.test(key) &&
        !(key === "POLY_SWARM_PROFILE_DIR" && Object.hasOwn(overrides, key))) {
      delete env[key];
    }
  }
  return env;
}

export function spawnStreamingCli(params: {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  replaceEnv?: boolean;
  stdinText?: string;
  timeoutMs: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  /** Replaced synchronously with controls that pause only the idle timer. */
  idleControl?: IdleTimeoutControl;
  onLine: (stream: "stdout" | "stderr", line: string) => void;
}): Promise<SpawnStreamingResult> {
  const started = Date.now();
  const useStdinPipe = params.stdinText !== undefined;

  return new Promise((resolve, reject) => {
    const child = spawn(params.command, params.args, {
      cwd: params.cwd,
      env: workerProcessEnv(params.env, params.replaceEnv),
      detached: true,
      stdio: [useStdinPipe ? "pipe" : "ignore", "pipe", "pipe"],
    });

    if (useStdinPipe && child.stdin) {
      child.stdin.on("error", () => {
        // ignore EPIPE if child exits early
      });
      child.stdin.end(params.stdinText, "utf8");
    }

    let timedOut = false;
    let timeoutReason: "hard" | "idle" | null = null;
    let cancelled = false;
    let closed = false;
    let closeCode: number | null | undefined;
    let pauseCount = 0;
    let killEscalation: NodeJS.Timeout | null = null;
    let killDrainTimer: NodeJS.Timeout | null = null;
    let hardTimer: NodeJS.Timeout | null = null;
    let idleTimer: NodeJS.Timeout | null = null;
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    const clearTimers = () => {
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const signalGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill(signal);
        }
      }
    };

    const processGroupExists = () => {
      if (!child.pid || process.platform === "win32") return false;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code !== "ESRCH";
      }
    };

    const terminateGroup = (reason: "hard" | "idle" | null, markCancel: boolean) => {
      clearTimers();
      if (reason) {
        timedOut = true;
        if (!timeoutReason) timeoutReason = reason;
      }
      if (markCancel) cancelled = true;
      if (!child.pid || killEscalation || killDrainTimer) return;
      signalGroup("SIGTERM");
      // Keep the timer referenced: the leader may leave no other active handles.
      killEscalation = setTimeout(() => {
        killEscalation = null;
        signalGroup("SIGKILL");
        if (closeCode !== undefined) {
          finish(closeCode);
          return;
        }
        killDrainTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(child.exitCode);
        }, CLI_KILL_DRAIN_MS);
      }, CLI_KILL_GRACE_MS);
    };

    const idleMs = params.idleTimeoutMs ?? 0;
    const armIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (pauseCount > 0 || closed || timedOut || cancelled) return;
      if (
        idleMs > 0 &&
        (params.timeoutMs <= 0 || idleMs < params.timeoutMs)
      ) {
        idleTimer = setTimeout(() => terminateGroup("idle", false), idleMs);
      }
    };
    const pauseIdle = () => {
      pauseCount += 1;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const resumeIdle = () => {
      if (pauseCount <= 0) return;
      pauseCount -= 1;
      if (pauseCount === 0 && !closed && !timedOut && !cancelled) armIdleTimer();
    };
    if (params.idleControl) {
      params.idleControl.pauseIdle = pauseIdle;
      params.idleControl.resumeIdle = resumeIdle;
    }

    if (params.timeoutMs > 0) {
      hardTimer = setTimeout(() => terminateGroup("hard", false), params.timeoutMs);
    }
    armIdleTimer();

    const onAbort = () => terminateGroup(null, true);
    if (params.signal) {
      if (params.signal.aborted) {
        terminateGroup(null, true);
      } else {
        params.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const bindReader = (
      stream: NodeJS.ReadableStream | null,
      name: "stdout" | "stderr",
      collector: string[],
    ) => {
      if (!stream) return;
      let buf = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        if (name === "stdout" && chunk.trim().length > 0 && pauseCount === 0 && !closed && !timedOut && !cancelled) {
          armIdleTimer();
        }
        collector.push(chunk);
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          if (line.length > 0) params.onLine(name, line);
        }
      });
      stream.on("end", () => {
        if (buf.length > 0) {
          params.onLine(name, buf.replace(/\r$/, ""));
          buf = "";
        }
      });
    };

    bindReader(child.stdout, "stdout", stdoutChunks);
    bindReader(child.stderr, "stderr", stderrChunks);

    const cleanup = () => {
      closed = true;
      clearTimers();
      if (killEscalation) clearTimeout(killEscalation);
      if (killDrainTimer) clearTimeout(killDrainTimer);
      params.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (code: number | null) => {
      if (closed) return;
      cleanup();
      resolve({
        exitCode: code,
        stdout: stdoutChunks.join(""),
        stderr: stderrChunks.join(""),
        timedOut,
        timeoutReason,
        cancelled,
        durationMs: Date.now() - started,
      });
    };

    child.on("error", (err) => {
      if (closed) return;
      cleanup();
      reject(err);
    });

    child.on("close", (code) => {
      if (closed) return;
      closeCode = code;
      params.signal?.removeEventListener("abort", onAbort);
      // Closing the leader's pipes says nothing about descendants with their own stdio.
      if (killEscalation && processGroupExists()) return;
      finish(code);
    });
  });
}

export interface StreamTurnTracker {
  sessionId: string | null;
  actualModel: string | null;
  textParts: string[];
  replyStart?: number;
  pendingResultReply?: string | null;
  pendingResultJson?: string | null;
  finalReply?: string | null;
  lastResultText: string | null;
  structuredJson: string | null;
  lastErrorText: string | null;
  hasFatalError: boolean;
  toolCallsCount: number;
  hadFileChange: boolean;
  usage: UsageSummary | null;
  usageSnapshots: UsageSnapshotFrame[];
  providerCredits: ProviderCreditsSnapshot | null;
}

export function createTurnTracker(): StreamTurnTracker {
  return {
    sessionId: null,
    actualModel: null,
    textParts: [],
    lastResultText: null,
    structuredJson: null,
    lastErrorText: null,
    hasFatalError: false,
    toolCallsCount: 0,
    hadFileChange: false,
    usage: null,
    usageSnapshots: [],
    providerCredits: null,
  };
}

/** Nested provider activity is visible progress, never this seat's own proof. */
export function isChildAgentFrame(frame: Record<string, unknown>): boolean {
  return [frame.parent_tool_use_id, frame.parentToolUseId, frame.parent_thread_id, frame.parentThreadId,
    frame.subagent_id, frame.subagentId, frame.sub_agent_id, frame.subAgentId].some(id => typeof id === "string" && id.length > 0);
}

// These options can replace the adapter's readonly policy. Compare option
// names only, covering both separated and inline values and camelCase aliases.
const READONLY_RESERVED_OPTIONS = new Set([
  "yolo", "force", "bypasspermissions", "dangerouslyskippermissions", "allowdangerouslyskippermissions",
  "mode", "permissionmode", "approvalmode", "sandbox", "sandboxmode", "subagents",
  "tools", "allowedtools", "disallowedtools", "allowtools", "disallowtools", "denytools", "allow", "deny",
  "acp", "config", "settings", "settingsources", "mcpconfig", "strictmcpconfig", "adddir",
]);

function conflictsWithReadonlyExtraArg(raw: string): boolean {
  const [flag = ""] = raw.trim().split("=", 1);
  if (flag === "--" || flag === "bypassPermissions" || /^-[pv]*[yf]/i.test(flag)) return true;
  if (!flag.startsWith("--")) return false;
  const name = flag.slice(2).replace(/[-_]/g, "").toLowerCase();
  return READONLY_RESERVED_OPTIONS.has(name) ||
    (name.startsWith("no") && READONLY_RESERVED_OPTIONS.has(name.slice(2)));
}

export abstract class BaseCliAdapter implements WorkerAdapter {
  abstract readonly id: BackendId;
  abstract readonly capabilities: AdapterCapabilities;
  protected readonly guardReadonlyExtraArgs: boolean = false;

  abstract buildCommand(input: AdapterRunInput, binaryPath: string): {
    args: string[];
    trailingArgs?: string[];
    env?: Record<string, string>;
    stdinText?: string;
  };

  protected abstract handleStdoutLine(
    line: string,
    tracker: StreamTurnTracker,
    emit: (ev: NormalizedEvent) => void,
  ): void;

  async checkHealth(
    override?: BackendOverrideConfig,
  ): Promise<Omit<BackendHealth, "cooldown_until" | "cooldown_reason">> {
    const binaryPath = findBinaryInPath(
      this.capabilities.defaultBinaryCandidates,
      override?.command,
    );
    const version = binaryPath
      ? await probeBinaryVersion(binaryPath, this.capabilities.versionArgs)
      : null;

    return {
      backend: this.id,
      installed: binaryPath ? 1 : 0,
      binary_path: binaryPath,
      version,
      supports_acp: this.capabilities.supportsAcp ? 1 : 0,
      cli_supports_acp: this.capabilities.cliSupportsAcp ? 1 : 0,
      active_protocol: this.capabilities.activeProtocol ?? "headless_cli",
      supports_headless: this.capabilities.supportsHeadless ? 1 : 0,
      supports_resume: this.capabilities.supportsResume ? 1 : 0,
      supports_exact_usage: this.capabilities.supportsExactUsage ? 1 : 0,
      last_checked_at: Date.now(),
    };
  }

  async listAvailableModels(override?: BackendOverrideConfig): Promise<BackendModelOption[]> {
    return [];
  }

  protected resolveFinalUsage(
    input: AdapterRunInput,
    tracker: StreamTurnTracker,
    outputText: string,
  ): UsageSummary {
    const base = tracker.usage ?? buildEstimatedUsage(input.prompt, outputText);
    const withSnapshots = tracker.usageSnapshots.length > 0
      ? { ...base, usageSnapshots: [...tracker.usageSnapshots] }
      : base;
    if (!tracker.providerCredits) return withSnapshots;
    return {
      ...withSnapshots,
      provider_credits: tracker.providerCredits.credits,
      provider_credits_scope: tracker.providerCredits.scope,
      provider_credits_status: tracker.providerCredits.status,
    };
  }

  protected rejectReadonlyExtraArgs(input: AdapterRunInput): AdapterRunResult | null {
    if (input.mode !== "readonly" || !input.override?.extraArgs?.some(conflictsWithReadonlyExtraArg)) return null;
    const message = "Refusing readonly run: override extraArgs contains a permission, sandbox or tool policy option.";
    input.onEvent({ kind: "error", title: "Readonly Escalation Rejected", content: message });
    return {
      ok: false, outputText: "", sessionId: input.sessionId ?? null, actualModel: null,
      errorKind: "config_error", errorMessage: message, usage: buildEstimatedUsage(input.prompt, ""),
      durationMs: 0, toolCallsCount: 0, exitCode: null,
    };
  }

  async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
    if (this.guardReadonlyExtraArgs) {
      const rejected = this.rejectReadonlyExtraArgs(input);
      if (rejected) return rejected;
    }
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

    const profile = this.id === "agy" ? input.agyProfile : undefined;
    let envFiles: Record<string, string>;
    try {
      envFiles = profile ? {} : readBackendEnvFiles(input.override?.envFiles);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unable to prepare backend environment.";
      input.onEvent({ kind: "error", title: "Backend Environment", content: message });
      return {
        ok: false, outputText: "", errorKind: "config_error", errorMessage: message,
        usage: { accuracy: "estimated", input_tokens: 0, output_tokens: 0, total_tokens: 0, cost_usd: null },
        durationMs: 0, toolCallsCount: 0, exitCode: null,
      };
    }

    if (profile && hasManagedAgyProfileConflict(input)) {
      const message =
        "Managed AGY profiles cannot be combined with a company profile directory or non-proxy environment variables.";
      input.onEvent({ kind: "error", title: "Company Profile Conflict", content: message });
      return {
        ok: false, outputText: "", errorKind: "config_error", errorMessage: message,
        usage: { accuracy: "estimated", input_tokens: 0, output_tokens: 0, total_tokens: 0, cost_usd: null },
        durationMs: 0, toolCallsCount: 0, exitCode: null,
      };
    }

    const { args, trailingArgs, env, stdinText } = this.buildCommand(input, binaryPath);
    const finalArgs = [...args, ...(input.override?.extraArgs ?? []), ...(trailingArgs ?? [])];
    const mergedEnv = {
      ...(input.override?.env ?? {}),
      ...envFiles,
      ...buildCompanyEnv(this.id, input),
      ...(env ?? {}),
    };
    const launch = profile
      ? agyProfileCommand(profile, binaryPath, [...args, ...(trailingArgs ?? [])], {
          ...(input.override?.env ?? {}),
          ...buildCompanyEnv(this.id, input),
        })
      : { command: binaryPath, args: finalArgs, env: mergedEnv };

    const tracker = createTurnTracker();
    input.onEvent({
      kind: "system",
      title: `Start ${this.id}`,
      content: `${path.basename(binaryPath)} (${input.mode})`,
      meta: { backend: this.id, model: input.model ?? null, session_id: input.sessionId ?? null },
    });

    const spawnStarted = Date.now();
    let spawnRes: SpawnStreamingResult;
    try {
      spawnRes = await spawnStreamingCli({
        ...launch,
        cwd: input.cwd,
        stdinText,
        timeoutMs: input.timeoutMs,
        idleTimeoutMs: input.idleTimeoutMs,
        signal: input.signal,
        onLine: (stream, line) => {
          if (stream === "stderr") {
            input.onEvent({ kind: "raw", title: "stderr", content: line });
            return;
          }
          if (/parent|sub_?agent/i.test(line)) {
            const frame = safeJsonParse(line);
            const item = frame?.item;
            if (frame && (isChildAgentFrame(frame) || (item && typeof item === "object" && isChildAgentFrame(item as Record<string, unknown>)))) {
              tracker.replyStart = undefined;
              tracker.pendingResultReply = null;
              tracker.pendingResultJson = null;
              tracker.finalReply = null;
              tracker.structuredJson = null;
              input.onEvent({ kind: "system", title: "Subagent activity", content: "Nested event excluded from seat evidence." });
              return;
            }
          }
          // A structured result must also belong to the terminal response.
          // Grok stages it separately until the enclosing end_turn arrives.
          tracker.structuredJson = null;
          this.handleStdoutLine(line, tracker, input.onEvent);
        },
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      const errorKind: ErrorKind = code === "ENOENT" ? "binary_missing"
        : code === "E2BIG" || code === "EACCES" || code === "EPERM" ? "config_error"
        : "unknown";
      const reason = code === "E2BIG" ? "arguments or environment exceed the OS limit (E2BIG)"
        : code === "ENOENT" ? "executable, interpreter or working directory not found (ENOENT)"
        : code && /^[A-Z][A-Z0-9_]*$/.test(code) ? `spawn failed (${code})`
        : "spawn failed";
      const message = `Unable to start ${this.id} CLI: ${reason}.`;
      input.onEvent({ kind: "error", title: "CLI Spawn Failed", content: message });
      return {
        ok: false, outputText: "", sessionId: input.sessionId ?? null, actualModel: null,
        errorKind, errorMessage: message, usage: buildEstimatedUsage(input.prompt, ""),
        durationMs: Date.now() - spawnStarted, toolCallsCount: 0, exitCode: null,
      };
    }

    const outputText = (tracker.lastResultText ?? tracker.textParts.join("")).trim();
    const errorKind = classifyError({
      exitCode: spawnRes.exitCode,
      stderr: spawnRes.stderr,
      lastErrorText: tracker.lastErrorText,
      hasFatalError: tracker.hasFatalError,
      hasOutput: outputText.length > 0,
      timedOut: spawnRes.timedOut,
      cancelled: spawnRes.cancelled,
      backend: this.id,
    });

    const ok =
      !spawnRes.timedOut &&
      !spawnRes.cancelled &&
      spawnRes.exitCode === 0 &&
      !tracker.hasFatalError &&
      errorKind === "none";

    const usage = this.resolveFinalUsage(input, tracker, outputText);
    const idleLimitLabel =
      (input.idleTimeoutMs ?? 0) >= 1000
        ? `${Math.round((input.idleTimeoutMs ?? 0) / 1000)}s`
        : `${input.idleTimeoutMs ?? 0}ms`;
    const errorMessage = ok
      ? null
      : spawnRes.timedOut
        ? spawnRes.timeoutReason === "idle"
          ? `Timed out after ${Math.round(spawnRes.durationMs / 1000)}s (idle limit ${idleLimitLabel} with no stdout activity)`
          : `Timed out after ${input.timeoutMs}ms (hard turn limit)`
        : spawnRes.cancelled
          ? "Cancelled"
          : tracker.lastErrorText || spawnRes.stderr.trim() || `Process exited with code ${spawnRes.exitCode}`;

    return {
      ok,
      outputText,
      finalReply: ok ? tracker.finalReply ?? null : null,
      structuredJson: tracker.structuredJson,
      sessionId: tracker.sessionId ?? input.sessionId ?? null,
      actualModel: tracker.actualModel,
      errorKind,
      errorMessage,
      usage,
      ...(tracker.usageSnapshots.length > 0 ? { usageSnapshots: [...tracker.usageSnapshots] } : {}),
      durationMs: spawnRes.durationMs,
      toolCallsCount: tracker.toolCallsCount,
      hadFileChange: tracker.hadFileChange,
      exitCode: spawnRes.exitCode,
    };
  }
}

export function extractTextContent(val: unknown): string {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    return val.map((item) => extractTextContent(item)).filter(Boolean).join("");
  }
  if (val && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.content === "string") return obj.content;
    if (typeof obj.delta === "string") return obj.delta;
    if (obj.content && typeof obj.content === "object") return extractTextContent(obj.content);
  }
  return "";
}
