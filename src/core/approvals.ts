import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  AdapterApprovalRequest,
  AdapterApprovalResolution,
} from "./adapters/base.js";
import type { PolySwarmDB } from "./db.js";
import type {
  ApprovalDecision,
  ApprovalDecisionSource,
  ApprovalOptionItem,
  ApprovalReasonCode,
  BackendId,
  ToolApprovalRecord,
  ToolApprovalSummary,
} from "../shared/types.js";

const DEFAULT_APPROVAL_TIMEOUT_MS = 600_000;
const SAFE_READONLY_TOOLS = new Set(["Read", "Glob", "Grep", "LS"]);

export interface ApprovalTurnContext {
  swarmId: string;
  workerName: string;
  turnId: string;
  ownerInstanceId: string | null;
  backend: BackendId;
  protocol: "acp" | "app_server";
  connectionId: string;
  mode: "readonly" | "write";
  workspacePath: string;
  sessionId: string | null;
  remainingTurnMs?: number;
}

interface LiveApproval {
  resolve: (value: AdapterApprovalResolution) => void;
  timer: NodeJS.Timeout | null;
  signal?: AbortSignal;
  onAbort?: () => void;
  turnId: string;
  swarmId: string;
}

function parseOptions(optionsJson: string): ApprovalOptionItem[] {
  try {
    const parsed = JSON.parse(optionsJson) as unknown;
    if (!Array.isArray(parsed)) return [];
    const options: ApprovalOptionItem[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      if (typeof row.option_id !== "string" || typeof row.kind !== "string") continue;
      options.push({
        option_id: row.option_id,
        label: typeof row.label === "string" ? row.label : row.option_id,
        kind: row.kind as ApprovalOptionItem["kind"],
      });
    }
    return options;
  } catch {
    return [];
  }
}

function findOption(options: ApprovalOptionItem[], kind: ApprovalOptionItem["kind"]): ApprovalOptionItem | null {
  return options.find((item) => item.kind === kind) ?? null;
}

function isInsideRealWorkspace(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function errnoCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

/** On POSIX a backslash is a filename character. Only Windows treats it as a separator. */
const PATH_SEGMENT_RE = process.platform === "win32" ? /[\\/]+/ : /\/+/;

function rawPathSegments(targetPath: string): string[] {
  return targetPath.split(PATH_SEGMENT_RE).filter((segment) => segment !== "" && segment !== ".");
}

/** Kernel realpath. The JS implementation collapses `..` before resolving a symlink. */
function realpathNative(target: string): string {
  return fs.realpathSync.native(target);
}

/** Follow the path the OS would open. Do not lexically collapse `..` before symlink resolution. */
function targetStaysInWorkspace(realWorkspace: string, targetPath: string): boolean {
  if (typeof targetPath !== "string" || targetPath.trim() === "" || targetPath.includes("\0")) return false;
  const rawJoined = path.isAbsolute(targetPath)
    ? targetPath
    : realWorkspace.endsWith(path.sep)
      ? realWorkspace + targetPath
      : realWorkspace + path.sep + targetPath;
  try {
    return isInsideRealWorkspace(realWorkspace, realpathNative(rawJoined));
  } catch {
    // The path is missing or unresolvable. `..` after that point is not a confirmed boundary.
  }
  if (targetPath.split(PATH_SEGMENT_RE).includes("..")) return false;

  let segments: string[];
  if (path.isAbsolute(targetPath)) {
    if (!isInsideRealWorkspace(realWorkspace, targetPath)) return false;
    segments = rawPathSegments(path.relative(realWorkspace, targetPath));
  } else {
    segments = rawPathSegments(targetPath);
  }
  let cursor = realWorkspace;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment || segment === ".." || segment.includes("\0") || path.isAbsolute(segment)) return false;
    const next = path.join(cursor, segment);
    try {
      fs.lstatSync(next);
    } catch (err) {
      if (errnoCode(err) !== "ENOENT") return false;
      const rest = segments.slice(index);
      if (rest.some((part) => !part || part === ".." || part === "." || part.includes("\0") || path.isAbsolute(part))) {
        return false;
      }
      return isInsideRealWorkspace(realWorkspace, cursor);
    }
    try {
      cursor = realpathNative(next);
    } catch {
      return false;
    }
    if (!isInsideRealWorkspace(realWorkspace, cursor)) return false;
  }
  return true;
}

function pathsStayInWorkspace(workspacePath: string, targetPaths: string[] | undefined): boolean {
  if (!targetPaths || targetPaths.length === 0) return false;
  let realWorkspace: string;
  try {
    realWorkspace = realpathNative(workspacePath);
  } catch {
    return false;
  }
  return targetPaths.every((target) => targetStaysInWorkspace(realWorkspace, target));
}

function actionFingerprint(req: AdapterApprovalRequest): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({
      actionKind: req.actionKind,
      toolName: req.toolName ?? null,
      title: req.title,
      paths: req.rawTargetPaths ?? [],
    }))
    .digest("hex");
}

function isSafeReadonlyRequest(ctx: ApprovalTurnContext, req: AdapterApprovalRequest): boolean {
  return ctx.backend === "codebuddy"
    && typeof req.toolName === "string"
    && SAFE_READONLY_TOOLS.has(req.toolName)
    && pathsStayInWorkspace(ctx.workspacePath, req.rawTargetPaths);
}

export class ApprovalManager {
  private readonly waiters = new Map<string, LiveApproval>();

  constructor(
    private readonly db: PolySwarmDB,
    private readonly opts?: {
      onPendingChanged?: (swarmId: string) => void;
      onWritePending?: (swarmId: string, workerName: string) => void;
      defaultTimeoutMs?: number;
    },
  ) {}

  async requestApproval(
    ctx: ApprovalTurnContext,
    req: AdapterApprovalRequest,
    signal?: AbortSignal,
  ): Promise<AdapterApprovalResolution> {
    if (signal?.aborted || !this.isTurnRunning(ctx.turnId)) {
      return this.refuseClosedTurn(ctx, req);
    }
    if (ctx.mode === "readonly") return this.decideReadonly(ctx, req);
    return this.pendWrite(ctx, req, signal);
  }

  respondApproval(params: {
    swarmId: string;
    approvalId: string;
    decision: "allow_once" | "reject_once";
    reason?: string;
  }): ToolApprovalRecord {
    const record = this.db.getToolApproval(params.approvalId);
    if (!record) throw new Error(`Approval '${params.approvalId}' not found.`);
    if (record.swarm_id !== params.swarmId) {
      throw new Error(`Approval '${params.approvalId}' does not belong to swarm '${params.swarmId}'.`);
    }
    if (record.mode === "readonly") {
      throw new Error(`Readonly approval '${params.approvalId}' cannot be granted or rejected by a user.`);
    }
    if (record.status === "resolved") {
      if (record.decision === params.decision) return record;
      throw new Error(`Approval '${params.approvalId}' is already resolved with '${record.decision ?? "none"}'.`);
    }
    if (record.expires_at <= Date.now()) throw new Error(`Approval '${params.approvalId}' has expired.`);
    if (!this.waiters.has(record.id)) {
      throw new Error(`Approval '${params.approvalId}' is not pending on this instance.`);
    }
    const option = findOption(parseOptions(record.options_json), params.decision);
    if (!option) throw new Error(`Approval '${params.approvalId}' has no ${params.decision} option.`);
    if (params.decision === "allow_once" && !this.isTurnRunning(record.turn_id)) {
      throw new Error(`Approval '${params.approvalId}' cannot be allowed because the turn is not running.`);
    }
    const won = this.finish(record.id, {
      decision: params.decision,
      selectedOptionId: option.option_id,
      source: "user",
      reason: params.decision === "allow_once" ? "user_approved" : "user_rejected",
    });
    const updated = this.db.getToolApproval(record.id);
    if (!updated) throw new Error(`Approval '${params.approvalId}' not found.`);
    if (!won) {
      if (updated.decision === params.decision) return updated;
      throw new Error(`Approval '${params.approvalId}' was resolved concurrently.`);
    }
    return updated;
  }

  cancelForTurn(turnId: string, reasonCode: ApprovalReasonCode = "turn_cancelled"): number {
    const pending = this.db.listTurnApprovals(turnId).filter((row) => row.status === "pending");
    let settled = 0;
    for (const row of pending) {
      if (this.finish(row.id, {
        decision: "cancelled",
        selectedOptionId: null,
        source: "system",
        reason: reasonCode,
      })) settled += 1;
    }
    for (const [id, waiter] of [...this.waiters.entries()]) {
      if (waiter.turnId !== turnId || !this.waiters.has(id)) continue;
      this.releaseLocalWaiter(id, reasonCode);
      settled += 1;
    }
    return settled;
  }

  shutdownAll(): number {
    let settled = 0;
    for (const id of [...this.waiters.keys()]) {
      if (this.finish(id, {
        decision: "cancelled",
        selectedOptionId: null,
        source: "system",
        reason: "shutdown",
      })) settled += 1;
    }
    return settled;
  }

  markDelivery(approvalId: string, status: "sent" | "failed" | "unknown"): void {
    if (!this.db.updateToolApprovalDelivery(approvalId, status)) {
      throw new Error(`Approval '${approvalId}' not found.`);
    }
  }

  toSummary(record: ToolApprovalRecord): ToolApprovalSummary {
    const options = parseOptions(record.options_json);
    return {
      id: record.id,
      swarm_id: record.swarm_id,
      worker_name: record.worker_name,
      turn_id: record.turn_id,
      backend: record.backend,
      protocol: record.protocol,
      mode: record.mode,
      action_kind: record.action_kind,
      title: record.title,
      preview: record.preview,
      status: record.status,
      decision: record.decision,
      decision_source: record.decision_source,
      reason_code: record.reason_code,
      can_allow_once: record.mode === "write" && options.some((item) => item.kind === "allow_once"),
      can_reject_once: options.some((item) => item.kind === "reject_once"),
      created_at: record.created_at,
      expires_at: record.expires_at,
      resolved_at: record.resolved_at,
    };
  }

  private decideReadonly(ctx: ApprovalTurnContext, req: AdapterApprovalRequest): AdapterApprovalResolution {
    const options = req.options;
    const allowOnce = isSafeReadonlyRequest(ctx, req) ? findOption(options, "allow_once") : null;
    const rejectOnce = findOption(options, "reject_once");
    const now = Date.now();
    if (allowOnce) {
      const record = this.buildRecord(ctx, req, {
        status: "resolved",
        decision: "allow_once",
        decision_source: "policy",
        reason_code: "readonly_safe_tool",
        selected_option_id: allowOnce.option_id,
        resolved_at: now,
        expires_at: now,
      });
      if (!this.db.insertToolApprovalIfTurnRunning(record)) {
        return {
          approvalId: record.id,
          decision: "cancelled",
          selectedOptionId: null,
          reasonCode: "turn_cancelled",
        };
      }
      return {
        approvalId: record.id,
        decision: "allow_once",
        selectedOptionId: allowOnce.option_id,
        reasonCode: "readonly_safe_tool",
      };
    }
    const decision: ApprovalDecision = rejectOnce ? "reject_once" : "cancelled";
    const record = this.insertDecision(ctx, req, {
      status: "resolved",
      decision,
      decision_source: "policy",
      reason_code: "readonly_blocked",
      selected_option_id: rejectOnce?.option_id ?? null,
      resolved_at: now,
      expires_at: now,
    });
    return {
      approvalId: record.id,
      decision,
      selectedOptionId: rejectOnce?.option_id ?? null,
      reasonCode: "readonly_blocked",
    };
  }

  private pendWrite(
    ctx: ApprovalTurnContext,
    req: AdapterApprovalRequest,
    signal?: AbortSignal,
  ): Promise<AdapterApprovalResolution> {
    const timeoutMs = this.timeoutMs(ctx);
    const now = Date.now();
    const record = this.insertDecision(ctx, req, {
      status: "pending",
      decision: null,
      decision_source: null,
      reason_code: null,
      selected_option_id: null,
      resolved_at: null,
      expires_at: now + timeoutMs,
      created_at: now,
    });
    return new Promise((resolve) => {
      const live: LiveApproval = { resolve, timer: null, signal, turnId: ctx.turnId, swarmId: ctx.swarmId };
      const onAbort = () => {
        this.finish(record.id, {
          decision: "cancelled",
          selectedOptionId: null,
          source: "system",
          reason: "turn_cancelled",
        });
      };
      live.onAbort = onAbort;
      live.timer = setTimeout(() => this.finishTimeout(record.id), timeoutMs);
      this.waiters.set(record.id, live);
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      if (this.waiters.has(record.id)) this.opts?.onWritePending?.(ctx.swarmId, ctx.workerName);
      this.opts?.onPendingChanged?.(ctx.swarmId);
    });
  }

  private timeoutMs(ctx: ApprovalTurnContext): number {
    const remaining = typeof ctx.remainingTurnMs === "number" && Number.isFinite(ctx.remainingTurnMs)
      ? ctx.remainingTurnMs
      : DEFAULT_APPROVAL_TIMEOUT_MS;
    const cap = typeof this.opts?.defaultTimeoutMs === "number" && Number.isFinite(this.opts.defaultTimeoutMs)
      ? this.opts.defaultTimeoutMs
      : DEFAULT_APPROVAL_TIMEOUT_MS;
    return Math.max(0, Math.min(remaining, cap));
  }

  private isTurnRunning(turnId: string): boolean {
    return this.db.getTurn(turnId)?.status === "running";
  }

  private refuseClosedTurn(ctx: ApprovalTurnContext, req: AdapterApprovalRequest): AdapterApprovalResolution {
    const resolution: AdapterApprovalResolution = {
      approvalId: "",
      decision: "cancelled",
      selectedOptionId: null,
      reasonCode: "turn_cancelled",
    };
    if (!this.db.getTurn(ctx.turnId)) return resolution;
    const record = this.insertDecision(ctx, req, {
      status: "resolved",
      decision: "cancelled",
      decision_source: "system",
      reason_code: "turn_cancelled",
      selected_option_id: null,
      resolved_at: Date.now(),
      expires_at: Date.now(),
    });
    return { ...resolution, approvalId: record.id };
  }

  private finishTimeout(id: string): void {
    const record = this.db.getToolApproval(id);
    if (!record || record.status !== "pending") {
      this.releaseLocalWaiter(id, "turn_cancelled");
      return;
    }
    const rejectOnce = findOption(parseOptions(record.options_json), "reject_once");
    this.finish(id, {
      decision: rejectOnce ? "reject_once" : "cancelled",
      selectedOptionId: rejectOnce?.option_id ?? null,
      source: "system",
      reason: "timeout",
    });
  }

  private releaseLocalWaiter(id: string, reason: ApprovalReasonCode): void {
    const live = this.waiters.get(id);
    if (!live) return;
    this.waiters.delete(id);
    this.clearLive(live);
    live.resolve({
      approvalId: id,
      decision: "cancelled",
      selectedOptionId: null,
      reasonCode: reason,
    });
  }

  private finish(
    id: string,
    outcome: {
      decision: ApprovalDecision;
      selectedOptionId: string | null;
      source: ApprovalDecisionSource;
      reason: ApprovalReasonCode;
    },
  ): boolean {
    const won = this.db.resolveToolApprovalAtomic({
      id,
      status: "resolved",
      decision: outcome.decision,
      decision_source: outcome.source,
      reason_code: outcome.reason,
      selected_option_id: outcome.selectedOptionId,
      resolved_at: Date.now(),
    });
    const live = this.waiters.get(id);
    if (live) {
      this.waiters.delete(id);
      this.clearLive(live);
    }
    if (!won) {
      live?.resolve({
        approvalId: id,
        decision: "cancelled",
        selectedOptionId: null,
        reasonCode: outcome.decision === "allow_once" ? "turn_cancelled" : outcome.reason,
      });
      return false;
    }
    live?.resolve({
      approvalId: id,
      decision: outcome.decision,
      selectedOptionId: outcome.selectedOptionId,
      reasonCode: outcome.reason,
    });
    const record = this.db.getToolApproval(id);
    if (record) this.opts?.onPendingChanged?.(record.swarm_id);
    return true;
  }

  private clearLive(live: LiveApproval): void {
    if (live.timer) clearTimeout(live.timer);
    live.timer = null;
    if (live.signal && live.onAbort) live.signal.removeEventListener("abort", live.onAbort);
  }

  private buildRecord(
    ctx: ApprovalTurnContext,
    req: AdapterApprovalRequest,
    outcome: {
      status: "pending" | "resolved";
      decision: ApprovalDecision | null;
      decision_source: ApprovalDecisionSource | null;
      reason_code: ApprovalReasonCode | null;
      selected_option_id: string | null;
      resolved_at: number | null;
      expires_at: number;
      created_at?: number;
    },
  ): ToolApprovalRecord {
    const now = outcome.created_at ?? Date.now();
    return {
      id: `appr-${crypto.randomUUID()}`,
      swarm_id: ctx.swarmId,
      worker_name: ctx.workerName,
      turn_id: ctx.turnId,
      owner_instance_id: ctx.ownerInstanceId,
      backend: ctx.backend,
      protocol: ctx.protocol,
      connection_id: ctx.connectionId,
      rpc_id_json: JSON.stringify(req.rpcId),
      session_id: ctx.sessionId,
      vendor_turn_id: req.vendorTurnId ?? null,
      tool_call_id: req.toolCallId ?? null,
      mode: ctx.mode,
      action_kind: req.actionKind,
      title: req.title,
      preview: req.preview,
      action_fingerprint: actionFingerprint(req),
      options_json: JSON.stringify(req.options),
      status: outcome.status,
      decision: outcome.decision,
      decision_source: outcome.decision_source,
      reason_code: outcome.reason_code,
      selected_option_id: outcome.selected_option_id,
      created_at: now,
      expires_at: outcome.expires_at,
      resolved_at: outcome.resolved_at,
      delivery_status: "pending",
    };
  }

  private insertDecision(
    ctx: ApprovalTurnContext,
    req: AdapterApprovalRequest,
    outcome: {
      status: "pending" | "resolved";
      decision: ApprovalDecision | null;
      decision_source: ApprovalDecisionSource | null;
      reason_code: ApprovalReasonCode | null;
      selected_option_id: string | null;
      resolved_at: number | null;
      expires_at: number;
      created_at?: number;
    },
  ): ToolApprovalRecord {
    return this.db.insertToolApproval(this.buildRecord(ctx, req, outcome));
  }
}
