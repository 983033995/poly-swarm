import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import type { ApprovalOptionItem, ApprovalOptionKind } from "../../shared/types.js";
import {
  accumulateUsage,
  extractUsageFromObj,
} from "./json_helpers.js";
import {
  buildEstimatedUsage,
  classifyError,
  workerProcessEnv,
  createTurnTracker,
  extractTextContent,
  isChildAgentFrame,
  strVal,
  type AdapterApprovalRequest,
  type AdapterRunResult,
  type AdapterTurnApprovalBridge,
  type NormalizedEvent,
  type StreamTurnTracker,
} from "./base.js";

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const SHUTDOWN_GRACE_MS = 400;
const REAP_GRACE_MS = 1000;
const PIPE_EXIT_DRAIN_MS = 250;
const KILL_EXIT_DRAIN_MS = 300;
const OPTION_KINDS = new Set<ApprovalOptionKind>([
  "allow_once",
  "allow_always",
  "reject_once",
  "reject_always",
  "unknown",
]);

export interface AcpToolRequestExtract {
  toolName?: string;
  actionKind: string;
  title: string;
  preview: string;
  rawTargetPaths?: string[];
}

export interface RunAcpTurnParams {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  prompt: string;
  sessionId?: string | null;
  model?: string | null;
  timeoutMs: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  approvalBridge?: AdapterTurnApprovalBridge;
  onEvent: (ev: NormalizedEvent) => void;
  extractToolRequest?: (params: Record<string, unknown>) => AcpToolRequestExtract;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

interface AcpCapabilities {
  load: boolean;
  resume: boolean;
  setConfig: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function rpcKey(id: string | number): string {
  return `${typeof id}:${id}`;
}

function rpcErrorText(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error;
  return strVal(asRecord(error)?.message) ?? "ACP session/prompt failed";
}

function collectMethods(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 5 || value == null) return;
  if (typeof value === "string") {
    if (value.startsWith("session/")) out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectMethods(item, out, depth + 1);
    return;
  }
  const obj = asRecord(value);
  if (!obj) return;
  for (const [key, child] of Object.entries(obj)) {
    if (key.startsWith("session/")) out.add(key);
    collectMethods(child, out, depth + 1);
  }
}

/** ACP advertises a capability as `true` or a non-null plain object such as `{}`. */
function capabilityEnabled(value: unknown): boolean {
  if (value === true) return true;
  if (value === false || value == null) return false;
  return typeof value === "object" && !Array.isArray(value);
}

function readCapabilities(result: unknown): AcpCapabilities {
  const root = asRecord(result) ?? {};
  const caps = asRecord(root.agentCapabilities) ?? {};
  const session = {
    ...(asRecord(caps.sessionCapabilities) ?? {}),
    ...(asRecord(caps.session) ?? {}),
  };
  const methods = new Set<string>();
  collectMethods(root, methods);
  return {
    load: capabilityEnabled(caps.loadSession)
      || capabilityEnabled(session.load)
      || capabilityEnabled(session.loadSession)
      || methods.has("session/load"),
    resume: capabilityEnabled(caps.resumeSession)
      || capabilityEnabled(session.resume)
      || capabilityEnabled(session.resumeSession)
      || methods.has("session/resume"),
    setConfig: capabilityEnabled(caps.setConfigOption)
      || capabilityEnabled(session.setConfigOption)
      || capabilityEnabled(session.set_config_option)
      || methods.has("session/set_config_option"),
  };
}

/** Prefer the only advertised resume method. When both exist, session/load stays the v1 path. */
function pickResumeMethod(caps: AcpCapabilities): "session/load" | "session/resume" | null {
  if (caps.load && !caps.resume) return "session/load";
  if (caps.resume && !caps.load) return "session/resume";
  if (caps.load && caps.resume) return "session/load";
  return null;
}

function mapOptionKind(value: unknown): ApprovalOptionKind {
  const kind = typeof value === "string" ? value.trim().toLowerCase() : "";
  return OPTION_KINDS.has(kind as ApprovalOptionKind) ? kind as ApprovalOptionKind : "unknown";
}

function mapOptions(raw: unknown): ApprovalOptionItem[] {
  if (!Array.isArray(raw)) return [];
  const options: ApprovalOptionItem[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const row = asRecord(raw[index]);
    if (!row) continue;
    const optionId = strVal(row.optionId) ?? strVal(row.option_id) ?? strVal(row.id) ?? `opt-${index}`;
    options.push({
      option_id: optionId,
      label: strVal(row.name) ?? strVal(row.label) ?? optionId,
      kind: mapOptionKind(row.kind ?? row.optionKind),
    });
  }
  return options;
}

const PATH_FIELDS = ["file_path", "path", "target_file", "filePath", "targetPath"];

function pushPath(target: string[], value: unknown): void {
  const text = strVal(value);
  if (text) target.push(text);
}

export function extractAcpToolRequest(params: Record<string, unknown>): AcpToolRequestExtract {
  const toolCall = asRecord(params.toolCall ?? params.tool_call) ?? {};
  const rawInput = asRecord(toolCall.rawInput ?? toolCall.raw_input ?? toolCall.input) ?? {};
  const paths: string[] = [];
  for (const key of PATH_FIELDS) pushPath(paths, rawInput[key]);
  const locations = toolCall.locations ?? rawInput.locations ?? params.locations;
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      if (typeof loc === "string") pushPath(paths, loc);
      else {
        const row = asRecord(loc);
        if (row) pushPath(paths, row.path ?? row.uri ?? row.file);
      }
    }
  }
  const toolName = strVal(toolCall.toolName)
    ?? strVal(toolCall.name)
    ?? strVal(rawInput.toolName)
    ?? strVal(rawInput.name)
    ?? undefined;
  const title = strVal(toolCall.title) ?? toolName ?? "tool";
  return {
    toolName,
    actionKind: strVal(toolCall.kind) ?? strVal(params.kind) ?? "tool",
    title,
    preview: paths[0] ?? title,
    rawTargetPaths: paths.length > 0 ? paths : undefined,
  };
}

function mergeToolRequest(
  params: Record<string, unknown>,
  extract?: (params: Record<string, unknown>) => AcpToolRequestExtract,
): AcpToolRequestExtract {
  const builtin = extractAcpToolRequest(params);
  const custom = extract?.(params);
  if (!custom) return builtin;
  return {
    toolName: custom.toolName ?? builtin.toolName,
    actionKind: custom.actionKind || builtin.actionKind,
    title: custom.title || builtin.title,
    preview: custom.preview || builtin.preview,
    rawTargetPaths: custom.rawTargetPaths ?? builtin.rawTargetPaths,
  };
}

function permissionResult(id: string | number, decisionCancelled: boolean, optionId: string | null): Record<string, unknown> {
  const outcome = decisionCancelled || !optionId
    ? { outcome: "cancelled" }
    : { outcome: "selected", optionId };
  return { jsonrpc: "2.0", id, result: { outcome } };
}

function signalGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The process group is already gone.
    }
  }
}

function cancelledResult(prompt: string, message: string): AdapterRunResult {
  return {
    ok: false,
    outputText: "",
    actualModel: null,
    errorKind: "cancelled",
    errorMessage: message,
    usage: buildEstimatedUsage(prompt, ""),
    durationMs: 0,
    toolCallsCount: 0,
    exitCode: null,
  };
}

/**
 * Speak ACP over a spawned agent stdin/stdout. Permission requests are answered
 * off the read loop so a waiting approval cannot stall NDJSON framing.
 */
export async function runAcpTurn(params: RunAcpTurnParams): Promise<AdapterRunResult> {
  if (params.signal?.aborted) return cancelledResult(params.prompt, "Cancelled");

  const started = Date.now();
  const tracker = createTurnTracker();
  const connectionId = `acp-${crypto.randomUUID()}`;
  const pending = new Map<string, PendingRpc>();
  const approvalAborts = new Set<AbortController>();
  let sessionId = params.sessionId ?? null;
  let replaying = false;
  let nextId = 1;
  let pauseCount = 0;
  let closed = false;
  let exited = false;
  let timedOut = false;
  let timeoutReason: "hard" | "idle" | null = null;
  let cancelled = false;
  let promptCompleted = false;
  let inPrompt = false;
  let promptRpcKey: string | null = null;
  let stopReason = "";
  let assistantReplyParts: string[] = [];
  let killScheduled = false;
  let oversized = false;
  let exitCode: number | null = null;
  let stdoutBuf = "";
  const stderrChunks: string[] = [];
  let hardTimer: NodeJS.Timeout | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let graceTimer: NodeJS.Timeout | null = null;
  let termTimer: NodeJS.Timeout | null = null;
  let killTimer: NodeJS.Timeout | null = null;
  let exitDrainTimer: NodeJS.Timeout | null = null;
  let killDrainTimer: NodeJS.Timeout | null = null;
  let finishTurn = () => {};

  params.onEvent({
    kind: "system",
    title: "Start acp",
    content: `${path.basename(params.command)} (acp)`,
    meta: { session_id: sessionId },
  });

  const child = spawn(params.command, params.args, {
    cwd: params.cwd,
    env: workerProcessEnv(params.env),
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const clearActivityTimers = () => {
    if (hardTimer) clearTimeout(hardTimer);
    if (idleTimer) clearTimeout(idleTimer);
    hardTimer = null;
    idleTimer = null;
  };

  const clearTimers = () => {
    clearActivityTimers();
    if (graceTimer) clearTimeout(graceTimer);
    if (termTimer) clearTimeout(termTimer);
    if (killTimer) clearTimeout(killTimer);
    if (exitDrainTimer) clearTimeout(exitDrainTimer);
    if (killDrainTimer) clearTimeout(killDrainTimer);
    graceTimer = null;
    termTimer = null;
    killTimer = null;
    exitDrainTimer = null;
    killDrainTimer = null;
  };

  const forceClosePipes = () => {
    if (closed) return;
    try { child.stdout.destroy(); } catch { /* already closed */ }
    try { child.stderr.destroy(); } catch { /* already closed */ }
    finishTurn();
  };

  const armIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const idleMs = params.idleTimeoutMs ?? 0;
    if (pauseCount > 0 || closed || exited || timedOut || cancelled || promptCompleted || oversized) return;
    if (idleMs > 0 && (params.timeoutMs <= 0 || idleMs < params.timeoutMs)) {
      idleTimer = setTimeout(() => beginShutdown("idle"), idleMs);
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
    if (pauseCount === 0) armIdle();
  };

  const writeFrame = (msg: unknown): Promise<"sent" | "failed" | "unknown"> => {
    const stdin = child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded || exited || closed) {
      return Promise.resolve("unknown");
    }
    const payload = `${JSON.stringify(msg)}\n`;
    return new Promise((resolve) => {
      let settled = false;
      const done = (status: "sent" | "failed" | "unknown") => {
        if (settled) return;
        settled = true;
        resolve(status);
      };
      try {
        stdin.write(payload, (err) => {
          if (err) done(exited || closed ? "unknown" : "failed");
          else done("sent");
        });
      } catch {
        done(exited || closed ? "unknown" : "failed");
      }
    });
  };

  const rejectPending = (message: string) => {
    for (const [key, rpc] of pending) {
      pending.delete(key);
      rpc.reject(new Error(message));
    }
  };

  const abortApprovals = () => {
    for (const controller of approvalAborts) controller.abort();
  };

  const scheduleForceKill = () => {
    if (killScheduled || closed) return;
    killScheduled = true;
    if (termTimer) {
      clearTimeout(termTimer);
      termTimer = null;
    }
    if (exitDrainTimer) {
      clearTimeout(exitDrainTimer);
      exitDrainTimer = null;
    }
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (closed) return;
      signalGroup(child, "SIGTERM");
      killTimer = setTimeout(() => {
        killTimer = null;
        if (!closed) signalGroup(child, "SIGKILL");
        if (killDrainTimer) clearTimeout(killDrainTimer);
        killDrainTimer = setTimeout(() => {
          killDrainTimer = null;
          if (!closed) forceClosePipes();
        }, KILL_EXIT_DRAIN_MS);
      }, SHUTDOWN_GRACE_MS);
    }, SHUTDOWN_GRACE_MS);
  };

  const turnStopped = () => cancelled || timedOut || closed || exited || oversized;

  const beginShutdown = (reason: "hard" | "idle" | "cancel") => {
    if (closed || oversized) return;
    if (promptCompleted) {
      if (reason === "cancel") scheduleForceKill();
      return;
    }
    inPrompt = false;
    if (reason === "cancel") cancelled = true;
    else {
      timedOut = true;
      if (!timeoutReason) timeoutReason = reason;
    }
    clearActivityTimers();
    abortApprovals();
    if (sessionId) void writeFrame({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    scheduleForceKill();
  };

  const settlePromptMessage = (message: Record<string, unknown>) => {
    inPrompt = false;
    clearActivityTimers();
    abortApprovals();
    if (message.error !== undefined && message.error !== null) {
      promptCompleted = false;
      tracker.finalReply = null;
      tracker.hasFatalError = true;
      tracker.lastErrorText = rpcErrorText(message.error);
      return;
    }
    const resObj = asRecord(message.result);
    stopReason = strVal(resObj?.stopReason) ?? "";
    if (stopReason === "cancelled" || stopReason === "canceled") {
      cancelled = true;
      promptCompleted = false;
      tracker.finalReply = null;
      return;
    }
    if (stopReason === "refusal") {
      tracker.hasFatalError = true;
      tracker.finalReply = null;
      tracker.lastErrorText = strVal(resObj?.message) ?? "ACP agent refused the prompt";
      promptCompleted = false;
      return;
    }
    if (stopReason === "error") {
      tracker.hasFatalError = true;
      tracker.finalReply = null;
      tracker.lastErrorText = strVal(resObj?.message) ?? strVal(resObj?.error) ?? "ACP session/prompt failed";
      promptCompleted = false;
      return;
    }
    promptCompleted = true;
    tracker.finalReply = stopReason === "end_turn"
      ? assistantReplyParts.join("").trim() || null
      : null;
  };

  const request = (method: string, rpcParams: unknown): Promise<unknown> => {
    if (turnStopped() || promptCompleted) {
      return Promise.reject(new Error(`ACP turn stopped before ${method}`));
    }
    const id = nextId;
    nextId += 1;
    const key = rpcKey(id);
    if (method === "session/prompt") promptRpcKey = key;
    return new Promise((resolve, reject) => {
      let finished = false;
      pending.set(key, {
        resolve: (value) => {
          finished = true;
          resolve(value);
        },
        reject: (reason) => {
          finished = true;
          reject(reason);
        },
      });
      void writeFrame({ jsonrpc: "2.0", id, method, params: rpcParams }).then((status) => {
        if (status !== "sent" && !finished) {
          pending.delete(key);
          reject(new Error(`Failed to write ACP ${method}`));
        }
      });
    });
  };

  const handleUpdate = (frameParams: Record<string, unknown>) => {
    const sid = strVal(frameParams.sessionId) ?? strVal(frameParams.session_id);
    if (!sessionId || sid !== sessionId) return;
    if (replaying || (!inPrompt && !promptCompleted)) return;
    const update = asRecord(frameParams.update) ?? frameParams;
    if (isChildAgentFrame(frameParams) || isChildAgentFrame(update)) {
      assistantReplyParts = [];
      return;
    }
    const kind = (strVal(update.sessionUpdate) ?? strVal(update.type) ?? "").toLowerCase();
    if (kind === "agent_message_chunk" || kind === "agent_message") {
      const text = extractTextContent(update.content ?? update.text ?? update.message);
      if (!text) return;
      tracker.textParts.push(text);
      // Late text can still be useful for the activity trace while reaping the
      // process, but cannot change the reply frozen at session/prompt completion.
      if (inPrompt) {
        if (kind === "agent_message") assistantReplyParts = [text];
        else assistantReplyParts.push(text);
      }
      params.onEvent({ kind: "text", content: text });
      return;
    }
    if (promptCompleted) return;
    if (kind === "agent_thought_chunk" || kind === "agent_thought") {
      assistantReplyParts = [];
      const text = extractTextContent(update.content ?? update.text);
      if (text) params.onEvent({ kind: "thought", title: "Thinking", content: text });
      return;
    }
    if (kind === "tool_call") {
      assistantReplyParts = [];
      tracker.toolCallsCount += 1;
      const call = asRecord(update.toolCall) ?? update;
      const title = strVal(call.title) ?? strVal(call.toolName) ?? strVal(update.title) ?? "tool";
      const content = extractTextContent(call.rawInput ?? call.content ?? update.content ?? call);
      params.onEvent({ kind: "tool_call", title, content: content.slice(0, 2000) });
      return;
    }
    if (kind === "tool_call_update") {
      assistantReplyParts = [];
      const call = asRecord(update.toolCall) ?? update;
      const title = strVal(call.title) ?? strVal(update.toolCallId) ?? strVal(update.title) ?? "tool";
      const status = (strVal(call.status) ?? strVal(update.status) ?? "").toLowerCase();
      const content = extractTextContent(call.content ?? call.rawOutput ?? update.content ?? update.rawOutput ?? "");
      const failed = status === "failed" || status === "error";
      params.onEvent({
        kind: failed ? "error" : "tool_result",
        title,
        content: (content || status || "update").slice(0, 2000),
      });
      return;
    }
    if (kind === "usage" || kind === "usage_update") {
      const usagePayload = asRecord(update.usage) ?? asRecord(update.used) ?? update;
      const usage = extractUsageFromObj({ usage: usagePayload });
      if (!usage) return;
      tracker.usage = accumulateUsage(tracker.usage, usage);
      params.onEvent({
        kind: "usage",
        title: "ACP Usage",
        content: `in=${usage.input_tokens} out=${usage.output_tokens}`,
        meta: usage as unknown as Record<string, unknown>,
      });
    }
  };

  const handlePermission = async (id: string | number, frameParams: Record<string, unknown>) => {
    const requestSessionId = strVal(frameParams.sessionId) ?? strVal(frameParams.session_id);
    const promptActive = inPrompt && !replaying && !promptCompleted && !closed && !cancelled && !timedOut && !exited;
    if (!promptActive || !sessionId || requestSessionId !== sessionId) {
      await writeFrame(permissionResult(id, true, null));
      return;
    }
    assistantReplyParts = [];
    const toolCall = asRecord(frameParams.toolCall ?? frameParams.tool_call) ?? {};
    const extracted = mergeToolRequest(frameParams, params.extractToolRequest);
    const approvalReq: AdapterApprovalRequest = {
      rpcId: id,
      connectionId,
      vendorTurnId: sessionId,
      toolCallId: strVal(toolCall.toolCallId) ?? strVal(toolCall.tool_call_id) ?? strVal(frameParams.toolCallId),
      toolName: extracted.toolName ?? null,
      actionKind: extracted.actionKind,
      title: extracted.title,
      preview: extracted.preview,
      rawTargetPaths: extracted.rawTargetPaths,
      options: mapOptions(frameParams.options),
    };
    const controller = new AbortController();
    approvalAborts.add(controller);
    const onParentAbort = () => controller.abort();
    params.signal?.addEventListener("abort", onParentAbort, { once: true });
    pauseIdle();
    try {
      if (!params.approvalBridge) {
        const status = await writeFrame(permissionResult(id, true, null));
        void status;
        return;
      }
      const resolution = await params.approvalBridge.requestApproval(approvalReq, controller.signal);
      const stopDelivery = exited || closed || controller.signal.aborted || promptCompleted || oversized || timedOut || cancelled || !inPrompt;
      if (stopDelivery) {
        if (!closed && !promptCompleted && !exited) {
          await writeFrame(permissionResult(id, true, null));
        }
        try {
          params.approvalBridge.markDelivery?.(resolution.approvalId, "unknown");
        } catch {
          // A missing approval row must not fall through into a selected response.
        }
        return;
      }
      const cancelledDecision = resolution.decision === "cancelled" || !resolution.selectedOptionId;
      const status = await writeFrame(permissionResult(id, cancelledDecision, resolution.selectedOptionId));
      const delivery = status === "sent" ? "sent" : exited || closed || status === "unknown" ? "unknown" : "failed";
      try {
        params.approvalBridge.markDelivery?.(resolution.approvalId, delivery);
      } catch {
        // Delivery bookkeeping must not emit a second response for this RPC id.
      }
    } catch (err) {
      const status = await writeFrame(permissionResult(id, true, null));
      const message = err instanceof Error ? err.message : "ACP permission request failed";
      if (!tracker.lastErrorText) tracker.lastErrorText = message;
      if (params.approvalBridge && status !== "sent") {
        // The approval id is unknown when requestApproval itself throws.
      }
    } finally {
      approvalAborts.delete(controller);
      params.signal?.removeEventListener("abort", onParentAbort);
      resumeIdle();
    }
  };

  const handleLine = (line: string) => {
    let message: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      const record = asRecord(parsed);
      if (!record) return;
      message = record;
    } catch {
      params.onEvent({ kind: "raw", title: "stdout", content: line.slice(0, 1200) });
      return;
    }
    const method = strVal(message.method);
    const id = message.id;
    const hasId = typeof id === "string" || typeof id === "number";
    if (method && hasId) {
      if (method === "session/request_permission") {
        void handlePermission(id, asRecord(message.params) ?? {});
        return;
      }
      void writeFrame({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not supported" },
      });
      return;
    }
    if (method === "session/update") {
      handleUpdate(asRecord(message.params) ?? {});
      return;
    }
    if (hasId && (Object.prototype.hasOwnProperty.call(message, "result") || Object.prototype.hasOwnProperty.call(message, "error"))) {
      const key = rpcKey(id);
      const rpc = pending.get(key);
      if (!rpc) return;
      pending.delete(key);
      if (key === promptRpcKey) settlePromptMessage(message);
      if (message.error !== undefined && message.error !== null) rpc.reject(message.error);
      else rpc.resolve(message.result);
    }
  };

  const failOversize = () => {
    if (oversized) return;
    oversized = true;
    stdoutBuf = "";
    tracker.hasFatalError = true;
    tracker.lastErrorText = "ACP message exceeded 4 MiB";
    inPrompt = false;
    clearActivityTimers();
    rejectPending("ACP message exceeded 4 MiB");
    abortApprovals();
    scheduleForceKill();
  };

  const consumeStdout = (chunk: string) => {
    if (oversized || closed) return;
    if (pauseCount === 0 && !exited && !timedOut && !cancelled && !promptCompleted) armIdle();
    stdoutBuf += chunk;
    let idx = stdoutBuf.indexOf("\n");
    while (idx !== -1) {
      const line = stdoutBuf.slice(0, idx).replace(/\r$/, "");
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
        failOversize();
        return;
      }
      if (line.trim()) handleLine(line);
      idx = stdoutBuf.indexOf("\n");
    }
    const pendingCr = stdoutBuf.endsWith("\r") ? 1 : 0;
    if (Buffer.byteLength(stdoutBuf) - pendingCr > MAX_FRAME_BYTES) failOversize();
  };

  const resultPromise = new Promise<AdapterRunResult>((resolve) => {
    const finish = () => {
      if (closed) return;
      closed = true;
      clearTimers();
      abortApprovals();
      rejectPending("ACP process closed");
      params.signal?.removeEventListener("abort", onAbort);

      if (!promptCompleted && !timedOut && !cancelled && !tracker.lastErrorText) {
        tracker.hasFatalError = true;
        tracker.lastErrorText = "ACP stream closed before session/prompt completed";
      }
      const stderr = stderrChunks.join("");
      const outputText = (tracker.lastResultText ?? tracker.textParts.join("")).trim();
      let errorKind = classifyError({
        exitCode,
        stderr,
        lastErrorText: tracker.lastErrorText,
        hasFatalError: tracker.hasFatalError,
        hasOutput: outputText.length > 0,
        timedOut,
        cancelled,
      });
      const badStop = stopReason === "cancelled" || stopReason === "canceled" || stopReason === "refusal" || stopReason === "error";
      const promptSucceeded = promptCompleted && !tracker.hasFatalError && !timedOut && !cancelled && !badStop;
      if (promptSucceeded && (errorKind === "unknown" || errorKind === "none")) errorKind = "none";
      const ok = promptSucceeded && errorKind === "none";
      const idleMs = params.idleTimeoutMs ?? 0;
      const idleLimitLabel = idleMs >= 1000 ? `${Math.round(idleMs / 1000)}s` : `${idleMs}ms`;
      const errorMessage = ok
        ? null
        : timedOut
          ? timeoutReason === "idle"
            ? `Timed out after ${Math.round((Date.now() - started) / 1000)}s (idle limit ${idleLimitLabel} with no stdout activity)`
            : `Timed out after ${params.timeoutMs}ms (hard turn limit)`
          : cancelled
            ? "Cancelled"
            : tracker.lastErrorText || stderr.trim() || `Process exited with code ${exitCode}`;
      resolve({
        ok,
        outputText,
        finalReply: ok ? tracker.finalReply ?? null : null,
        sessionId: tracker.sessionId ?? sessionId,
        actualModel: tracker.actualModel ?? params.model ?? null,
        errorKind,
        errorMessage,
        usage: tracker.usage ?? buildEstimatedUsage(params.prompt, outputText),
        durationMs: Date.now() - started,
        toolCallsCount: tracker.toolCallsCount,
        exitCode,
      });
    };

    const onAbort = () => beginShutdown("cancel");
    finishTurn = finish;

    child.on("error", (err) => {
      tracker.hasFatalError = true;
      tracker.lastErrorText = err.message;
      exited = true;
      exitCode = null;
      finish();
    });

    child.on("exit", (code) => {
      exited = true;
      exitCode = code;
      // A scheduled group kill must finish SIGTERM -> SIGKILL. Closing on the
      // leader's exit would drop the SIGKILL for descendants that ignore SIGTERM.
      if (closed || killScheduled || exitDrainTimer) return;
      exitDrainTimer = setTimeout(() => {
        exitDrainTimer = null;
        if (!closed && !killScheduled) forceClosePipes();
      }, PIPE_EXIT_DRAIN_MS);
    });

    child.on("close", (code) => {
      exited = true;
      exitCode = code;
      // Leader exit can close its own stdio while a same-group descendant is
      // still running. Let the scheduled SIGKILL finish before settling.
      if (killScheduled && !closed) return;
      finish();
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => consumeStdout(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrChunks.push(chunk);
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) params.onEvent({ kind: "raw", title: "stderr", content: line });
      }
    });
    child.stdin.on("error", () => {
      // EPIPE after the agent exits is expected.
    });

    if (params.timeoutMs > 0) hardTimer = setTimeout(() => beginShutdown("hard"), params.timeoutMs);
    armIdle();
    if (params.signal) params.signal.addEventListener("abort", onAbort, { once: true });

    void (async () => {
      try {
        if (turnStopped()) return;
        const init = await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
        if (turnStopped()) return;
        const caps = readCapabilities(init);
        const cwd = path.resolve(params.cwd);
        if (params.sessionId) {
          const method = pickResumeMethod(caps);
          if (!method) throw new Error("ACP agent does not advertise session/load or session/resume");
          if (turnStopped()) return;
          sessionId = params.sessionId;
          tracker.sessionId = sessionId;
          replaying = true;
          try {
            const loaded = asRecord(await request(method, { sessionId, cwd, mcpServers: [] }));
            if (turnStopped()) return;
            sessionId = strVal(loaded?.sessionId) ?? sessionId;
            tracker.sessionId = sessionId;
          } finally {
            replaying = false;
          }
        } else {
          if (turnStopped()) return;
          const created = asRecord(await request("session/new", { cwd, mcpServers: [] }));
          if (turnStopped()) return;
          sessionId = strVal(created?.sessionId);
          if (!sessionId) throw new Error("ACP session/new did not return a sessionId");
          tracker.sessionId = sessionId;
        }
        if (turnStopped()) return;
        if (params.model && caps.setConfig) {
          await request("session/set_config_option", {
            sessionId,
            configId: "model",
            value: params.model,
          });
          if (turnStopped()) return;
          tracker.actualModel = params.model;
        }
        if (turnStopped()) return;
        inPrompt = true;
        const promptResult = asRecord(await request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: params.prompt }],
        }));
        // Refusal and RPC errors are classified in handleLine before this
        // resumes. `exited` must not skip that classification, but a live
        // process still needs its stdin closed and the short reap armed.
        if (closed || oversized || timedOut || exited) return;
        if (!stopReason) stopReason = strVal(promptResult?.stopReason) ?? "";
        if (stopReason === "cancelled" || stopReason === "canceled") cancelled = true;
        else if (stopReason === "refusal") {
          tracker.hasFatalError = true;
          tracker.lastErrorText = strVal(promptResult?.message) ?? "ACP agent refused the prompt";
        } else if (stopReason === "error") {
          tracker.hasFatalError = true;
          tracker.lastErrorText = strVal(promptResult?.message) ?? strVal(promptResult?.error) ?? "ACP session/prompt failed";
        }
        try { child.stdin.end(); } catch { /* already closed */ }
        if (!killScheduled && !exited) {
          termTimer = setTimeout(() => {
            termTimer = null;
            if (!exited) scheduleForceKill();
          }, REAP_GRACE_MS);
        }
      } catch (err) {
        inPrompt = false;
        if (exited || closed || timedOut || cancelled || oversized) return;
        const message = err instanceof Error
          ? err.message
          : asRecord(err) && strVal(asRecord(err)?.message)
            ? strVal(asRecord(err)?.message) ?? "ACP request failed"
            : "ACP request failed";
        tracker.hasFatalError = true;
        if (!tracker.lastErrorText) tracker.lastErrorText = message;
        scheduleForceKill();
      }
    })();
  });

  return resultPromise;
}
