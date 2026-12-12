import crypto from "node:crypto";
import type {
  BackendId,
  BoardMessage,
  DeliverableState,
  MessageTag,
  RepeatedFindingGateSummary,
  RepairRecoveryInput,
  SwarmRecord,
  WorkerAssignmentRecord,
  WorkerDeliverableRecord,
  WorkerRecord,
  WorkerSeatLifecycleRecord,
} from "../shared/types.js";
import type { ParsedMessageSignals, PolySwarmDB } from "./db.js";
import type { StaffScheduleReceipt } from "./staff_scheduler.js";
import { extractTopLevelFindingIds } from "./task_brief.js";

export const FULL_HEX_OID_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
export const STABLE_FINDING_ID_RE = /^[A-Za-z][A-Za-z0-9._/-]{2,63}$/;

export type ReviewIntentStatus = "queued" | "running";
export type ReviewDispatchMode = "auto" | "explicit";

export interface ReviewIntentRecord {
  intent_id: string;
  swarm_id: string;
  author_id: string;
  author_name: string;
  reviewer_id: string;
  reviewer_name: string;
  deliverable_id: string | null;
  source_oid: string | null;
  start_oid: string | null;
  review_epoch: number | null;
  trigger_seq: number;
  mode: ReviewDispatchMode;
  status: ReviewIntentStatus;
  assignment_id: string | null;
  turn_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface PendingReviewTarget {
  deliverable_id: string;
  source_oid: string;
  start_oid: string | null;
  review_epoch: number;
  trigger_seq: number;
  mode: ReviewDispatchMode;
  requested_reviewer_name: string | null;
  waiting_on_reviewer_name?: string | null;
  waiting_on_trigger_seq?: number | null;
  updated_at: number;
}

export interface AuthorReviewSlotState {
  version: 1;
  swarm_id: string;
  author_id: string;
  author_name: string;
  active_intent: ReviewIntentRecord | null;
  pending_target: PendingReviewTarget | null;
  updated_at: number;
}

export interface AutoReviewDispatchRecord {
  swarm_id: string;
  author_id: string;
  author_name: string;
  source_oid: string;
  deliverable_id: string;
  reviewer_id: string;
  reviewer_name: string;
  trigger_seq: number;
  review_epoch: number;
  created_at: number;
}

export type IsolatedSubmissionFailureReason =
  | "not_isolated"
  | "inactive_seat"
  | "author_working"
  | "author_error"
  | "invalid_turn"
  | "missing_workspace"
  | "missing_branch"
  | "wrong_branch"
  | "dirty_worktree"
  | "invalid_oid"
  | "source_oid_mismatch"
  | "initial_oid"
  | "already_merged"
  | "already_ancestor";

export interface IsolatedSubmissionEvaluation {
  ok: boolean;
  reason: IsolatedSubmissionFailureReason | null;
  headOid: string | null;
  branch: string | null;
  dirty: boolean;
  openDeliverable: WorkerDeliverableRecord | null;
  latestMerged: WorkerDeliverableRecord | null;
}

export interface PinnedReviewTarget {
  authorId: string;
  authorName: string;
  deliverableId: string;
  sourceOid: string;
  startOid: string | null;
  reviewEpoch: number;
  mode: ReviewDispatchMode;
  intentId: string | null;
}

export interface ReviewSchedulingHost {
  db: PolySwarmDB;
  isSeatActive: (worker: WorkerRecord, seatMap?: Map<string, WorkerSeatLifecycleRecord>) => boolean;
  isSwarmOpen: (swarmId: string) => boolean;
  isWorkerRunningLocally: (swarmId: string, workerName: string) => boolean;
  isReviewedChangeTask?: (swarmId: string) => boolean;
  isInstanceAlive?: (instanceId: string | null | undefined) => boolean;
  isAutomaticSeat: (worker: WorkerRecord) => { key: string; phase: "primary" | "review" | "read" } | undefined;
  requiresExplicitRetry: (worker: WorkerRecord) => boolean;
  supportsStrictReadonly: (backend: BackendId) => boolean;
  isBackendEnabledInPolicy: (swarmId: string, worker: WorkerRecord) => boolean;
  requiresCrossVendorForVerifier: (swarmId: string, verifier: WorkerRecord) => boolean;
  isVerifierIndependent: (swarmId: string, verifier: WorkerRecord, author: WorkerRecord) => boolean;
  inspectAuthorWorkspace: (author: WorkerRecord) => {
    exists: boolean;
    branch: string | null;
    headOid: string | null;
    dirty: boolean;
    gitUnverified?: boolean;
  };
  repoContainsHead: (swarm: SwarmRecord, headOid: string) => boolean;
}

export function sameOid(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function isFullHexOid(oid: string | null | undefined): oid is string {
  return Boolean(oid && FULL_HEX_OID_RE.test(oid.trim()));
}

export function reviewSlotKey(swarmId: string, authorName: string): string {
  return `review_slot:${swarmId}:${authorName}`;
}

export function autoReviewDispatchKey(swarmId: string, authorName: string, oid: string): string {
  return `review_auto_dispatch:${swarmId}:${authorName}:${oid.trim().toLowerCase()}`;
}

export function scheduledReviewKey(swarmId: string, verifierName: string): string {
  return `scheduled_review:${swarmId}:${verifierName}`;
}

export interface FormalReviewBlockRecord {
  version: 1;
  swarm_id: string;
  author_id: string;
  author_name: string;
  reviewer_name: string;
  deliverable_id: string;
  source_oid: string;
  review_epoch: number;
  board_seq: number | null;
  turn_id: string | null;
  intent_id: string | null;
  had_effective_pass: boolean;
  reason?: string | null;
  recorded_at: number;
}

export function formalReviewBlockKey(swarmId: string, authorName: string): string {
  return `review_block:${swarmId}:${authorName}`;
}

export function getFormalReviewBlock(
  db: PolySwarmDB,
  swarmId: string,
  authorName: string,
): FormalReviewBlockRecord | null {
  return db.getAppKv<FormalReviewBlockRecord>(formalReviewBlockKey(swarmId, authorName));
}

export function setFormalReviewBlock(db: PolySwarmDB, block: FormalReviewBlockRecord): void {
  db.setAppKv(formalReviewBlockKey(block.swarm_id, block.author_name), block);
}

export function clearFormalReviewBlock(db: PolySwarmDB, swarmId: string, authorName: string): void {
  db.deleteAppKv(formalReviewBlockKey(swarmId, authorName));
}

export interface RepeatedFindingRepairGateRecord {
  version: 1;
  swarm_id: string;
  author_id: string;
  author_name: string;
  deliverable_id: string;
  source_oid: string;
  review_epoch: number;
  verdict_seq: number;
  verdict_review_id: string | null;
  previous_oid: string;
  previous_seq: number;
  finding_ids: string[];
  stall_seq: number | null;
  status: "paused" | "scheduled";
  scheduled_seq: number | null;
  scheduled_request_id: string | null;
  scheduled_at: number | null;
  consumed_at?: number | null;
  triggered_at: number;
  updated_at: number;
}

export interface RepeatedFindingGateClearedRecord {
  version: 1;
  cleared_up_to_seq: number;
  cleared_at: number;
}

export interface RepeatedFindingChainResetRecord {
  version: 1;
  reset_up_to_seq: number;
  reset_at: number;
}

export function repeatedFindingChainResetKey(swarmId: string): string {
  return `repeat_repair_chain_reset:${swarmId}`;
}

export function getRepeatedFindingChainResetSeq(db: PolySwarmDB, swarmId: string): number {
  return db.getAppKv<RepeatedFindingChainResetRecord>(repeatedFindingChainResetKey(swarmId))?.reset_up_to_seq ?? 0;
}

export function setRepeatedFindingChainResetSeq(db: PolySwarmDB, swarmId: string, seq: number): void {
  if (!Number.isInteger(seq) || seq <= 0) return;
  const prev = getRepeatedFindingChainResetSeq(db, swarmId);
  db.setAppKv<RepeatedFindingChainResetRecord>(repeatedFindingChainResetKey(swarmId), {
    version: 1,
    reset_up_to_seq: Math.max(prev, seq),
    reset_at: Date.now(),
  });
}

export function repeatedFindingGateKey(swarmId: string, authorName: string): string {
  return `repeat_repair_gate:${swarmId}:${authorName}`;
}

export function repeatedFindingGateClearedKey(swarmId: string, authorName: string): string {
  return `repeat_repair_gate_cleared:${swarmId}:${authorName}`;
}

export function getRepeatedFindingRepairGate(
  db: PolySwarmDB,
  swarmId: string,
  authorName: string,
): RepeatedFindingRepairGateRecord | null {
  return db.getAppKv<RepeatedFindingRepairGateRecord>(repeatedFindingGateKey(swarmId, authorName));
}

export function setRepeatedFindingRepairGate(
  db: PolySwarmDB,
  gate: RepeatedFindingRepairGateRecord,
): void {
  db.setAppKv(repeatedFindingGateKey(gate.swarm_id, gate.author_name), gate);
}

export function clearRepeatedFindingRepairGate(
  db: PolySwarmDB,
  swarmId: string,
  authorName: string,
): void {
  const existing = getRepeatedFindingRepairGate(db, swarmId, authorName);
  const tail = db.readBoardTail(swarmId, 1);
  const tailSeq = tail[tail.length - 1]?.seq ?? 0;
  const prevCleared = db.getAppKv<RepeatedFindingGateClearedRecord>(
    repeatedFindingGateClearedKey(swarmId, authorName),
  );
  const clearedUpToSeq = Math.max(
    prevCleared?.cleared_up_to_seq ?? 0,
    existing?.stall_seq ?? 0,
    existing?.verdict_seq ?? 0,
    tailSeq,
  );
  db.deleteAppKv(repeatedFindingGateKey(swarmId, authorName));
  if (clearedUpToSeq > 0) {
    db.setAppKv<RepeatedFindingGateClearedRecord>(
      repeatedFindingGateClearedKey(swarmId, authorName),
      {
        version: 1,
        cleared_up_to_seq: clearedUpToSeq,
        cleared_at: Date.now(),
      },
    );
  }
}

export function toRepeatedFindingGateSummary(
  gate: RepeatedFindingRepairGateRecord,
): RepeatedFindingGateSummary {
  return {
    status: gate.status,
    source_oid: gate.source_oid,
    verdict_seq: gate.verdict_seq,
    finding_ids: [...gate.finding_ids],
    previous_oid: gate.previous_oid,
    previous_seq: gate.previous_seq,
    stall_seq: gate.stall_seq,
    scheduled_seq: gate.scheduled_seq,
  };
}

export function isRepeatedFindingGateMatchingDeliverable(
  gate: RepeatedFindingRepairGateRecord | null | undefined,
  openDeliverable: Pick<WorkerDeliverableRecord, "id" | "state" | "source_oid"> | null | undefined,
): gate is RepeatedFindingRepairGateRecord {
  if (!gate || !openDeliverable || !isFullHexOid(openDeliverable.source_oid)) return false;
  if (openDeliverable.state !== "submitted" && openDeliverable.state !== "changes_requested") {
    return false;
  }
  return gate.deliverable_id === openDeliverable.id && sameOid(gate.source_oid, openDeliverable.source_oid);
}

function findLegacyRepeatedFindingGate(
  db: PolySwarmDB,
  swarmId: string,
  author: Pick<WorkerRecord, "id" | "name" | "role">,
  openDeliverable: WorkerDeliverableRecord | null | undefined,
): RepeatedFindingRepairGateRecord | null {
  if (!openDeliverable || (openDeliverable.state !== "submitted" && openDeliverable.state !== "changes_requested")) {
    return null;
  }
  if (!isFullHexOid(openDeliverable.source_oid)) return null;
  const chainResetSeq = getRepeatedFindingChainResetSeq(db, swarmId);
  const stallMessages = db.listBoardMessagesByFilter(swarmId, {
    sender: "coordinator",
    tags: ["stall"],
    sinceSeq: chainResetSeq,
  });
  const escapedName = author.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const repeatedFindingRe = new RegExp(
    `Finding ([A-Za-z][A-Za-z0-9._/-]{2,63}) was reported again for @${escapedName} after a different revision: #([0-9]+) ([a-f0-9]{40}|[a-f0-9]{64}) -> #([0-9]+) ([a-f0-9]{40}|[a-f0-9]{64})\\.`,
    "i",
  );
  const candidate = [...stallMessages].reverse().find((message) => repeatedFindingRe.test(message.text));
  if (!candidate) return null;
  const match = repeatedFindingRe.exec(candidate.text);
  if (!match) return null;
  const findingId = match[1]!.toUpperCase();
  const previousSeq = Number(match[2]);
  const previousOid = match[3]!.toLowerCase();
  const verdictSeqFromStall = Number(match[4]);
  const stalledSha = match[5]!.toLowerCase();
  if (!sameOid(stalledSha, openDeliverable.source_oid)) return null;

  const cleared = db.getAppKv<RepeatedFindingGateClearedRecord>(
    repeatedFindingGateClearedKey(swarmId, author.name),
  );
  if (cleared && candidate.seq <= cleared.cleared_up_to_seq) {
    return null;
  }

  if (db.getSwarm(swarmId)?.status !== "active") return null;
  const seat = db.getSeatLifecycle(author.id);
  if (seat && (seat.seat_state === "retired" || seat.seat_state === "superseded")) {
    return null;
  }
  const deliverables = db.listWorkerDeliverables(author.id);
  if (
    deliverables.some(
      (d) =>
        d.revision_no > openDeliverable.revision_no &&
        (d.state === "merged" || d.state === "discarded"),
    )
  ) {
    return null;
  }
  const switchedBackendSinceStall = db.listWorkerSwitchEdges(swarmId, 200).some((edge) => {
    if (edge.from_node !== author.name || (edge.seq ?? 0) <= candidate.seq) return false;
    if (!edge.meta_json) return false;
    try {
      const meta = JSON.parse(edge.meta_json) as { from_backend?: string; to_backend?: string };
      return Boolean(meta.from_backend && meta.to_backend && meta.from_backend !== meta.to_backend);
    } catch {
      return false;
    }
  });
  if (switchedBackendSinceStall) return null;

  const reviews = db
    .listDeliverableReviews(openDeliverable.id)
    .filter((review) => hasEffectiveReviewEvidence(db, review) && sameOid(review.reviewed_oid, openDeliverable.source_oid));
  const passedSinceStall = reviews.some(
    (review) => review.board_seq != null && review.board_seq > candidate.seq && review.decision === "pass",
  );
  if (passedSinceStall) return null;
  const latestFail = [...reviews]
    .filter((review) => review.decision === "fail" && review.board_seq != null)
    .sort((a, b) => (b.board_seq ?? 0) - (a.board_seq ?? 0) || b.created_at - a.created_at)[0];
  const latestFailMsg =
    latestFail?.board_seq != null ? db.getMessagesBySeqs(swarmId, [latestFail.board_seq])[0] : undefined;
  const latestFailIds = latestFailMsg ? [...extractStableReviewFindingIds(latestFailMsg.text)] : null;
  const legacyFindingIds =
    latestFail?.board_seq != null && latestFail.board_seq > candidate.seq
      ? (latestFailIds ?? [])
      : (latestFailIds && latestFailIds.length > 0 ? latestFailIds : [findingId]);

  return {
    version: 1,
    swarm_id: swarmId,
    author_id: author.id,
    author_name: author.name,
    deliverable_id: openDeliverable.id,
    source_oid: openDeliverable.source_oid.toLowerCase(),
    review_epoch: openDeliverable.review_epoch,
    verdict_seq: latestFail?.board_seq ?? verdictSeqFromStall,
    verdict_review_id: latestFail?.id ?? null,
    previous_oid: previousOid,
    previous_seq: previousSeq,
    finding_ids: legacyFindingIds,
    stall_seq: candidate.seq,
    status: "paused",
    scheduled_seq: null,
    scheduled_request_id: null,
    scheduled_at: null,
    consumed_at: null,
    triggered_at: candidate.created_at,
    updated_at: candidate.created_at,
  };
}

export function getActiveRepeatedFindingGate(
  db: PolySwarmDB,
  swarmId: string,
  author: Pick<WorkerRecord, "id" | "name" | "role">,
  openDeliverable?: WorkerDeliverableRecord | null,
): RepeatedFindingRepairGateRecord | null {
  if (author.role !== "author" && author.role !== "worker") return null;
  const open = openDeliverable !== undefined ? openDeliverable : db.getOpenDeliverable(author.id);
  const stored = getRepeatedFindingRepairGate(db, swarmId, author.name);
  if (stored) {
    return isRepeatedFindingGateMatchingDeliverable(stored, open) ? stored : null;
  }
  return findLegacyRepeatedFindingGate(db, swarmId, author, open);
}

export function hasRepeatedFindingScheduledTriggerConsumed(
  db: PolySwarmDB,
  swarmId: string,
  authorName: string,
  gate: Pick<RepeatedFindingRepairGateRecord, "scheduled_seq" | "consumed_at">,
): boolean {
  if (gate.consumed_at != null) return true;
  if (gate.scheduled_seq == null) return false;
  return db.hasStartedWorkerTriggerTurn(swarmId, authorName, gate.scheduled_seq);
}

export function validateClaimedRepeatedFindingGateForPendingDispatch(
  db: PolySwarmDB,
  swarmId: string,
  worker: Pick<WorkerRecord, "id" | "name" | "role">,
  triggerSeq: number,
  options?: { allowSameClaimRetry?: boolean },
): { allowed: boolean; gate: RepeatedFindingRepairGateRecord | null } {
  const gate = getActiveRepeatedFindingGate(db, swarmId, worker);
  if (!gate) return { allowed: true, gate: null };
  if (gate.status !== "scheduled" || gate.scheduled_seq !== triggerSeq) {
    return { allowed: false, gate };
  }
  if (
    !options?.allowSameClaimRetry &&
    hasRepeatedFindingScheduledTriggerConsumed(db, swarmId, worker.name, gate)
  ) {
    return { allowed: false, gate };
  }
  return { allowed: true, gate };
}

export function consumeRepeatedFindingGateOnTurnStartInTx(
  db: PolySwarmDB,
  swarmId: string,
  worker: Pick<WorkerRecord, "id" | "name" | "role">,
  triggerSeq: number,
  ownerInstanceId: string,
  allowSameClaimRetry = false,
): { allowed: boolean } {
  const check = validateClaimedRepeatedFindingGateForPendingDispatch(db, swarmId, worker, triggerSeq, {
    allowSameClaimRetry,
  });
  if (!check.allowed || !check.gate) return { allowed: check.allowed };
  const pending = db.getPendingDispatch(swarmId, worker.name);
  if (
    !pending ||
    pending.status !== "claimed" ||
    pending.trigger_seq !== triggerSeq ||
    pending.owner_instance_id !== ownerInstanceId
  ) {
    return { allowed: false };
  }
  if (check.gate.consumed_at == null) {
    const now = Date.now();
    setRepeatedFindingRepairGate(db, {
      ...check.gate,
      consumed_at: now,
      updated_at: now,
    });
  }
  return { allowed: true };
}

export function releaseScheduledRepeatedFindingGateBeforeStartInTx(
  db: PolySwarmDB,
  swarmId: string,
  worker: Pick<WorkerRecord, "id" | "name" | "role">,
  expectedTriggerSeq?: number,
): boolean {
  const gate = getActiveRepeatedFindingGate(db, swarmId, worker);
  if (!gate || gate.status !== "scheduled") return false;
  if (expectedTriggerSeq !== undefined && gate.scheduled_seq !== expectedTriggerSeq) {
    return false;
  }
  if (hasRepeatedFindingScheduledTriggerConsumed(db, swarmId, worker.name, gate)) {
    return false;
  }
  setRepeatedFindingRepairGate(db, {
    ...gate,
    status: "paused",
    scheduled_seq: null,
    scheduled_request_id: null,
    scheduled_at: null,
    consumed_at: null,
    updated_at: Date.now(),
  });
  return true;
}

export function isTriggerBlockedByRepeatedFindingGate(
  db: PolySwarmDB,
  swarmId: string,
  worker: Pick<WorkerRecord, "id" | "name" | "role">,
  triggerSeq: number,
  options?: { activeClaimInstanceId?: string },
): boolean {
  const gate = getActiveRepeatedFindingGate(db, swarmId, worker);
  if (!gate) return false;
  if (gate.status !== "scheduled" || gate.scheduled_seq !== triggerSeq) return true;
  if (!hasRepeatedFindingScheduledTriggerConsumed(db, swarmId, worker.name, gate)) {
    return false;
  }
  if (options?.activeClaimInstanceId) {
    const pending = db.getPendingDispatch(swarmId, worker.name);
    if (
      pending &&
      pending.status === "claimed" &&
      pending.trigger_seq === triggerSeq &&
      pending.owner_instance_id === options.activeClaimInstanceId
    ) {
      return false;
    }
  }
  return true;
}

export function validateRepairRecoveryAttempt(params: {
  db: PolySwarmDB;
  swarmId: string;
  author: Pick<WorkerRecord, "id" | "name" | "role">;
  sender: string;
  tag: MessageTag;
  suppressWake: boolean;
  signals: ParsedMessageSignals;
  repairInput: RepairRecoveryInput;
  plainTextConflict?: string | null;
  openDeliverable: WorkerDeliverableRecord | null;
  gate: RepeatedFindingRepairGateRecord | null;
}):
  | { ok: true; gate: RepeatedFindingRepairGateRecord | null }
  | { ok: false; reason: string; missing?: string[] } {
  const {
    db,
    swarmId,
    author,
    sender,
    tag,
    suppressWake,
    signals,
    repairInput,
    plainTextConflict,
    openDeliverable,
    gate,
  } = params;

  if (sender !== "coordinator" && sender !== "user") {
    return { ok: false, reason: "repair_recovery_requires_coordinator_or_user" };
  }
  if (suppressWake || tag !== "brief") {
    return { ok: false, reason: "repair_recovery_requires_waking_brief" };
  }
  if (repairInput.recipient !== undefined) {
    const normalizedRecipient = repairInput.recipient.trim().toLowerCase().replace(/^@/, "");
    if (!normalizedRecipient || normalizedRecipient !== author.name) {
      return { ok: false, reason: "mismatched_recipient" };
    }
  }
  if (
    signals.hasAll ||
    signals.channelMentions.length > 0 ||
    !signals.mentions.includes(author.name) ||
    signals.mentions.some((m) => m !== author.name && m !== "coordinator")
  ) {
    return { ok: false, reason: "ambiguous_target" };
  }
  if (plainTextConflict) {
    return { ok: false, reason: plainTextConflict };
  }

  const missing: string[] = [];
  const targetSha = typeof repairInput.target_sha === "string" ? repairInput.target_sha.trim() : "";
  if (!isFullHexOid(targetSha)) missing.push("target_sha");
  const verdictSeq = repairInput.verdict_seq;
  if (typeof verdictSeq !== "number" || !Number.isInteger(verdictSeq) || verdictSeq <= 0) {
    missing.push("verdict_seq");
  }
  const rawFinding = typeof repairInput.finding_id === "string" ? repairInput.finding_id.trim() : "";
  if (!STABLE_FINDING_ID_RE.test(rawFinding)) missing.push("finding_id");
  const violatedRule = typeof repairInput.violated_rule === "string" ? repairInput.violated_rule.trim() : "";
  if (!violatedRule) missing.push("violated_rule");
  const blockedCounterexample =
    typeof repairInput.blocked_counterexample === "string" ? repairInput.blocked_counterexample.trim() : "";
  if (!blockedCounterexample) missing.push("blocked_counterexample");
  const preservedPositiveCase =
    typeof repairInput.preserved_positive_case === "string" ? repairInput.preserved_positive_case.trim() : "";
  if (!preservedPositiveCase) missing.push("preserved_positive_case");
  const reverification = typeof repairInput.reverification === "string" ? repairInput.reverification.trim() : "";
  if (!reverification) missing.push("reverification");

  if (missing.length > 0) {
    return { ok: false, reason: "incomplete_repair_recovery", missing };
  }

  if (
    !openDeliverable ||
    openDeliverable.state === "draft" ||
    openDeliverable.state === "approved" ||
    !isFullHexOid(openDeliverable.source_oid)
  ) {
    return { ok: false, reason: "expired_or_mismatched_sha" };
  }
  if (!sameOid(targetSha, openDeliverable.source_oid)) {
    return { ok: false, reason: "expired_or_mismatched_sha" };
  }

  const normalizedFinding = rawFinding.toUpperCase();
  if (gate) {
    if (gate.status === "scheduled") {
      return { ok: false, reason: "already_scheduled_for_verdict" };
    }
    if (verdictSeq !== gate.verdict_seq) {
      return { ok: false, reason: "expired_or_mismatched_verdict" };
    }
    if (!gate.finding_ids.includes(normalizedFinding)) {
      return { ok: false, reason: "mismatched_finding_id" };
    }
    const gateVerdictMsg = db.getMessagesBySeqs(swarmId, [gate.verdict_seq])[0];
    if (gateVerdictMsg && !extractStableReviewFindingIds(gateVerdictMsg.text).has(normalizedFinding)) {
      return { ok: false, reason: "mismatched_finding_id" };
    }
    return { ok: true, gate };
  }

  if (openDeliverable.state !== "changes_requested") {
    return { ok: false, reason: "expired_or_mismatched_verdict" };
  }
  const appliedFails = db
    .listDeliverableReviews(openDeliverable.id)
    .filter(
      (r) =>
        r.decision === "fail" &&
        r.review_epoch === openDeliverable.review_epoch &&
        sameOid(r.reviewed_oid, openDeliverable.source_oid) &&
        r.board_seq != null &&
        hasEffectiveReviewEvidence(db, r),
    )
    .sort((a, b) => (b.board_seq ?? 0) - (a.board_seq ?? 0) || b.created_at - a.created_at);
  const latestFail = appliedFails[0];
  if (!latestFail || latestFail.board_seq !== verdictSeq) {
    return { ok: false, reason: "expired_or_mismatched_verdict" };
  }
  const verdictMsg: BoardMessage | undefined =
    latestFail.board_seq != null ? db.getMessagesBySeqs(swarmId, [latestFail.board_seq])[0] : undefined;
  const verdictFindings = verdictMsg ? extractStableReviewFindingIds(verdictMsg.text) : new Set<string>();
  if (verdictFindings.size > 0 && !verdictFindings.has(normalizedFinding)) {
    return { ok: false, reason: "mismatched_finding_id" };
  }
  return { ok: true, gate: null };
}

function recordPendingTargetReviewBlockInTx(
  host: ReviewSchedulingHost,
  params: {
    swarmId: string;
    author: WorkerRecord;
    open: WorkerDeliverableRecord | null | undefined;
    pendingTarget: PendingReviewTarget;
    fallbackReviewerName: string;
    reason: string;
    now: number;
  },
): void {
  const { swarmId, author, open, pendingTarget, fallbackReviewerName, reason, now } = params;
  if (
    !isIsolatedWriteSeat(author) ||
    !open ||
    open.state === "draft" ||
    !isFullHexOid(open.source_oid) ||
    !matchesDeliverableTarget(pendingTarget, open)
  ) {
    return;
  }
  const existingReviews = host.db.listDeliverableReviews(open.id);
  const maxExistingReviewSeq = existingReviews.reduce(
    (max, r) => (r.board_seq != null && r.board_seq > max ? r.board_seq : max),
    0,
  );
  const maxExistingReviewAt = existingReviews.reduce(
    (max, r) => (r.created_at > max ? r.created_at : max),
    0,
  );
  setFormalReviewBlock(host.db, {
    version: 1,
    swarm_id: swarmId,
    author_id: author.id,
    author_name: author.name,
    reviewer_name: pendingTarget.requested_reviewer_name ?? fallbackReviewerName,
    deliverable_id: open.id,
    source_oid: open.source_oid,
    review_epoch: open.review_epoch,
    board_seq: Math.max(pendingTarget.trigger_seq, maxExistingReviewSeq),
    turn_id: null,
    intent_id: null,
    had_effective_pass: hasEffectivePassForOpenDeliverable(host.db, author.id, open.source_oid),
    reason,
    recorded_at: Math.max(now, maxExistingReviewAt),
  });
}

export function matchesDeliverableTarget(
  target: {
    deliverable_id: string | null | undefined;
    source_oid: string | null | undefined;
    review_epoch: number | null | undefined;
  } | null | undefined,
  deliverable: Pick<WorkerDeliverableRecord, "id" | "source_oid" | "review_epoch"> | null | undefined,
): boolean {
  if (!target || !deliverable || !deliverable.source_oid) return false;
  return (
    target.deliverable_id === deliverable.id &&
    target.review_epoch === deliverable.review_epoch &&
    sameOid(target.source_oid, deliverable.source_oid)
  );
}

export function inspectReviewIntentLiveness(
  host: ReviewSchedulingHost,
  swarmId: string,
  author: WorkerRecord,
  intent: ReviewIntentRecord | null | undefined,
  workers: WorkerRecord[],
  seatMap: Map<string, WorkerSeatLifecycleRecord>,
): { live: boolean; phase: "running" | "queued" | null } {
  if (!intent) return { live: false, phase: null };
  const reviewer = workers.find((w) => w.name === intent.reviewer_name);
  if (!reviewer || !host.isSeatActive(reviewer, seatMap) || reviewer.review_of !== author.name) {
    return { live: false, phase: null };
  }
  const instanceAlive = (instanceId: string | null | undefined): boolean =>
    !instanceId ? false : host.isInstanceAlive ? host.isInstanceAlive(instanceId) : true;

  const turns = host.db.listWorkerTurns(swarmId, reviewer.name, 25);
  const boundTurn = intent.turn_id
    ? (turns.find((t) => t.id === intent.turn_id) ?? host.db.getTurn(intent.turn_id))
    : intent.assignment_id
      ? (turns.find((t) => t.assignment_id === intent.assignment_id) ?? null)
      : (turns.find((t) => t.trigger_seq === intent.trigger_seq && t.started_at >= intent.created_at) ?? null);

  if (boundTurn && boundTurn.status === "running" && instanceAlive(boundTurn.owner_instance_id)) {
    return { live: true, phase: "running" };
  }

  const asgId = intent.assignment_id ?? boundTurn?.assignment_id ?? null;
  const boundAsg = asgId
    ? (host.db.listSwarmAssignments(swarmId, { worker_id: reviewer.id }).find((a) => a.id === asgId) ?? null)
    : null;
  if (
    boundTurn &&
    boundTurn.status === "completed" &&
    boundAsg?.state === "active" &&
    (host.isWorkerRunningLocally(swarmId, reviewer.name) || instanceAlive(boundTurn.owner_instance_id))
  ) {
    return { live: true, phase: "running" };
  }

  const pending = host.db.getPendingDispatch(swarmId, reviewer.name);
  if (pending && pending.trigger_seq === intent.trigger_seq) {
    if (pending.status === "claimed" && instanceAlive(pending.owner_instance_id)) {
      return { live: true, phase: "queued" };
    }
    if (
      pending.status === "pending" &&
      isVerifierEligibleForAuthor(host, swarmId, reviewer, author, seatMap, {
        allowExplicitRetry: intent.mode === "explicit",
      })
    ) {
      return { live: true, phase: "queued" };
    }
  }
  return { live: false, phase: null };
}

export function isReviewIntentLive(
  host: ReviewSchedulingHost,
  swarmId: string,
  author: WorkerRecord,
  intent: ReviewIntentRecord | null | undefined,
  workers: WorkerRecord[],
  seatMap: Map<string, WorkerSeatLifecycleRecord>,
): boolean {
  return inspectReviewIntentLiveness(host, swarmId, author, intent, workers, seatMap).live;
}

export function evaluatePromotablePendingReviewTarget(
  host: ReviewSchedulingHost,
  swarmId: string,
  author: WorkerRecord,
  slot: AuthorReviewSlotState | null | undefined,
  deliverable: WorkerDeliverableRecord | null | undefined,
  workers: WorkerRecord[],
  seatMap: Map<string, WorkerSeatLifecycleRecord>,
): { valid: boolean; reviewerName: string | null } {
  const pendingTarget = slot?.pending_target ?? null;
  if (
    !pendingTarget ||
    !host.isSwarmOpen(swarmId) ||
    !host.isSeatActive(author, seatMap) ||
    !isIsolatedWriteSeat(author) ||
    !deliverable ||
    deliverable.state === "draft" ||
    !isFullHexOid(deliverable.source_oid) ||
    !matchesDeliverableTarget(pendingTarget, deliverable)
  ) {
    return { valid: false, reviewerName: null };
  }

  const allowExplicitRetry = pendingTarget.mode === "explicit";
  const requestedName = pendingTarget.requested_reviewer_name;
  let eligibleVerifiers: WorkerRecord[] = [];
  if (requestedName) {
    const reqWorker = workers.find((w) => w.name === requestedName);
    if (
      reqWorker &&
      isVerifierEligibleForAuthor(host, swarmId, reqWorker, author, seatMap, { allowExplicitRetry })
    ) {
      eligibleVerifiers = [reqWorker];
    }
  }
  if (eligibleVerifiers.length === 0 && !(requestedName && allowExplicitRetry)) {
    eligibleVerifiers = workers.filter((w) =>
      isVerifierEligibleForAuthor(host, swarmId, w, author, seatMap, { allowExplicitRetry }),
    );
  }

  if (
    slot?.active_intent &&
    inspectReviewIntentLiveness(host, swarmId, author, slot.active_intent, workers, seatMap).live
  ) {
    return {
      valid: true,
      reviewerName: eligibleVerifiers[0]?.name ?? requestedName ?? slot.active_intent.reviewer_name,
    };
  }

  const instanceAlive = (instanceId: string | null | undefined): boolean =>
    !instanceId ? false : host.isInstanceAlive ? host.isInstanceAlive(instanceId) : true;
  const hasStartedExecutionForTrigger = (
    verifier: WorkerRecord,
    triggerSeq: number,
    minStartedAt?: number,
    options?: { allowUnclaimedPending?: boolean },
  ): boolean => {
    const pending = host.db.getPendingDispatch(swarmId, verifier.name);
    if (pending && pending.trigger_seq === triggerSeq) {
      if (options?.allowUnclaimedPending && pending.status === "pending") return true;
      if (pending.status === "claimed" && instanceAlive(pending.owner_instance_id)) {
        return true;
      }
    }
    const matchingTurn = host.db
      .listWorkerTurns(swarmId, verifier.name, 25)
      .find((t) => t.trigger_seq === triggerSeq && (minStartedAt == null || t.started_at >= minStartedAt));
    if (!matchingTurn) return false;
    if (matchingTurn.status === "running" && instanceAlive(matchingTurn.owner_instance_id)) {
      return true;
    }
    if (
      matchingTurn.status === "completed" &&
      matchingTurn.assignment_id &&
      (host.isWorkerRunningLocally(swarmId, verifier.name) || instanceAlive(matchingTurn.owner_instance_id))
    ) {
      const asg = host.db
        .listSwarmAssignments(swarmId, { worker_id: verifier.id })
        .find((a) => a.id === matchingTurn.assignment_id);
      if (asg?.state === "active") return true;
    }
    return false;
  };
  const isExecutionLiveForTrigger = (
    verifier: WorkerRecord,
    triggerSeq: number,
    minStartedAt?: number,
  ): boolean =>
    hasStartedExecutionForTrigger(verifier, triggerSeq, minStartedAt, { allowUnclaimedPending: true });

  if (pendingTarget.waiting_on_reviewer_name && pendingTarget.waiting_on_trigger_seq != null) {
    const waiter = workers.find((w) => w.name === pendingTarget.waiting_on_reviewer_name);
    if (
      waiter &&
      host.isSeatActive(waiter, seatMap) &&
      isExecutionLiveForTrigger(waiter, pendingTarget.waiting_on_trigger_seq)
    ) {
      const chosenWaiter =
        eligibleVerifiers.find((v) => v.name === waiter.name)?.name ??
        eligibleVerifiers[0]?.name ??
        requestedName ??
        waiter.name;
      return { valid: true, reviewerName: chosenWaiter };
    }
  }

  const liveEligible = eligibleVerifiers.find((verifier) =>
    isExecutionLiveForTrigger(verifier, pendingTarget.trigger_seq, pendingTarget.updated_at),
  );
  if (liveEligible) {
    return { valid: true, reviewerName: liveEligible.name };
  }

  const liveStartedIneligible = workers.find(
    (w) =>
      w.role === "verifier" &&
      w.review_of === author.name &&
      host.isSeatActive(w, seatMap) &&
      (!(requestedName && allowExplicitRetry) || w.name === requestedName) &&
      hasStartedExecutionForTrigger(w, pendingTarget.trigger_seq, pendingTarget.updated_at, {
        allowUnclaimedPending: false,
      }),
  );
  if (liveStartedIneligible) {
    return { valid: true, reviewerName: liveStartedIneligible.name };
  }

  return { valid: false, reviewerName: null };
}

export type TemplateReviewPauseEvaluation =
  | { kind: "none" }
  | {
      kind: "in_flight";
      sourceOid: string;
      reviewerName: string | null;
      status: ReviewIntentStatus;
      triggerSeq: number;
    }
  | {
      kind: "blocked";
      block: FormalReviewBlockRecord;
    };

export function evaluateTemplateReviewPause(
  host: ReviewSchedulingHost,
  swarmId: string,
  author: WorkerRecord,
  deliverable: WorkerDeliverableRecord | null | undefined,
  workers: WorkerRecord[],
  seatMap: Map<string, WorkerSeatLifecycleRecord>,
): TemplateReviewPauseEvaluation {
  if (!deliverable || deliverable.state === "draft" || !isFullHexOid(deliverable.source_oid)) {
    return { kind: "none" };
  }
  const slot = getAuthorReviewSlot(host.db, swarmId, author.name);
  const activeLiveness =
    slot?.active_intent && matchesDeliverableTarget(slot.active_intent, deliverable)
      ? inspectReviewIntentLiveness(host, swarmId, author, slot.active_intent, workers, seatMap)
      : { live: false, phase: null };
  if (slot?.active_intent && activeLiveness.live) {
    return {
      kind: "in_flight",
      sourceOid: deliverable.source_oid,
      reviewerName: slot.active_intent.reviewer_name,
      status: activeLiveness.phase === "running" ? "running" : "queued",
      triggerSeq: slot.active_intent.trigger_seq,
    };
  }
  const pendingCheck = evaluatePromotablePendingReviewTarget(
    host,
    swarmId,
    author,
    slot,
    deliverable,
    workers,
    seatMap,
  );
  if (slot?.pending_target && pendingCheck.valid) {
    return {
      kind: "in_flight",
      sourceOid: deliverable.source_oid,
      reviewerName: pendingCheck.reviewerName ?? slot.pending_target.requested_reviewer_name,
      status: "queued",
      triggerSeq: slot.pending_target.trigger_seq,
    };
  }
  const block = getFormalReviewBlock(host.db, swarmId, author.name);
  if (block && matchesDeliverableTarget(block, deliverable)) {
    const newerEffectiveReview = host.db.listDeliverableReviews(deliverable.id).some(
      (rev) =>
        rev.review_epoch === deliverable.review_epoch &&
        sameOid(rev.reviewed_oid, deliverable.source_oid) &&
        hasEffectiveReviewEvidence(host.db, rev) &&
        ((block.board_seq != null && rev.board_seq != null && rev.board_seq > block.board_seq) ||
          rev.created_at > block.recorded_at),
    );
    if (!newerEffectiveReview) {
      return { kind: "blocked", block };
    }
  }
  return { kind: "none" };
}

export function getAuthorReviewSlot(
  db: PolySwarmDB,
  swarmId: string,
  authorName: string,
): AuthorReviewSlotState | null {
  return db.getAppKv<AuthorReviewSlotState>(reviewSlotKey(swarmId, authorName));
}

export function setAuthorReviewSlot(db: PolySwarmDB, slot: AuthorReviewSlotState): void {
  db.setAppKv(reviewSlotKey(slot.swarm_id, slot.author_name), slot);
}

export function buildPinnedReviewContextPrefix(sourceOid: string, startOid: string | null): string {
  return `Review the submitted Git object: ${sourceOid}. Inspect it by SHA in this repository (git show); this checkout itself may be on another branch. Compare against ${startOid ?? "the parent"}.`;
}

export function buildAuthorDeliveryProtocol(): string {
  return [
    "DELIVERY PROTOCOL (applies to initial and resumed turns):",
    "- Wait until ALL local build, typecheck, and test commands/subtasks have completely exited and passed before posting [done].",
    "- In your [done] post, list the exact commands you executed and their real observed results, and confirm your isolated worktree is clean with a complete committed Git HEAD.",
    "- For concurrency, recovery or permission changes, validate the invariant across entry points and event orderings, not just the reported example. On rework, cite each finding ID, the affected paths and the observed closure test.",
    "- While any local check or background build/test is still running or unverified, post [update] only; NEVER post [done] prematurely.",
  ].join("\n");
}

export function buildVerifierReviewProtocol(options?: {
  isReReview?: boolean;
  pinnedOid?: string | null;
}): string {
  const phaseNote = options?.isReReview
    ? "Current review phase: RE-REVIEW (focus on prior P0/P1 fixes, new revision diff, and regressions)."
    : "Current review phase: FIRST-ROUND REVIEW (full diff coverage required before issuing any verdict).";
  const pinnedLine = options?.pinnedOid
    ? `Target commit SHA pinned for this review: ${options.pinnedOid}.`
    : "Bind your review to the single full 40/64-char commit SHA under review.";
  return [
    "VERIFIER REVIEW PROTOCOL (applies to initial and resumed turns):",
    phaseNote,
    pinnedLine,
    "- Poly Swarm publishes your final reply to the board and records eligible verdicts. Do not call poly_board_post, request permission to post, or send a second copy. Refer to other workers by plain name to avoid unintended wake-ups.",
    "- First-round review rule: Read the ENTIRE diff and full list of changed files before reporting a verdict. Report ALL P0/P1 blocking issues together in one consolidated review (with file path, line number, impact, and concrete evidence). NEVER stop early and report [review_fail] after finding a single issue. If evidence is insufficient to cover the whole change, report [blocked] detailing what is missing.",
    "- Check the original required acceptance conditions as well as the focus of the latest brief. If a required observation is missing, report [blocked] with the missing evidence for this SHA; do not turn it into an optional suggestion or request code changes without a confirmed defect.",
    "- Re-review rule: Prioritize verifying whether prior P0/P1 findings are fixed, inspecting the new revision's delta, and checking related regressions. Any newly raised blocker must explicitly explain whether it was introduced by the new revision or newly observed with concrete evidence.",
    "- Give each blocker a stable ID on its own top-level line using exactly `Finding-ID: <stable-id>` (for example, `Finding-ID: AUTH-INPUT-VALIDATION`). Use a semantic ID, not a round number. Reuse that ID on re-review and distinguish unresolved, newly introduced and previously missed issues. Include the failing scenario, invariant, closure test, and other affected transitions before requesting another patch.",
    "- For incomplete coverage, report [blocked] to the coordinator with the covered and remaining scope; continue the same SHA without asking the author to edit. Put the sole verdict and full commit SHA on the first line of your final reply.",
    "- Output binding rule: [review_pass] and [review_fail] must bind exactly ONE full 40/64-char commit SHA (`commit: <full-sha>`).",
  ].join("\n");
}

/** Extract only explicit top-level finding declarations, never IDs copied from quoted or code examples. */
export function extractStableReviewFindingIds(text: string): Set<string> {
  return extractTopLevelFindingIds(text);
}

export function isIsolatedWriteSeat(worker: Pick<WorkerRecord, "workspace_mode">): boolean {
  return worker.workspace_mode === "share" || worker.workspace_mode === "branch";
}

export function hasEffectiveReviewEvidence(db: PolySwarmDB, review: {
  applied_to_state?: number;
  turn_id: string | null;
  assignment_id: string | null;
  verification_json: string | null;
}): boolean {
  if (review.applied_to_state !== 1) return false;
  if (!review.turn_id) return false;
  const turn = db.getTurn(review.turn_id);
  if (!turn || turn.mode !== "readonly" || turn.status !== "completed" || turn.error_kind !== "none") {
    return false;
  }
  if (review.verification_json) {
    try {
      const parsed = JSON.parse(review.verification_json) as { unpinned?: boolean };
      if (parsed?.unpinned === true) return false;
    } catch {
      // ignore invalid json
    }
  }
  if (review.assignment_id) {
    const asgs = db.listSwarmAssignments(turn.swarm_id);
    const asg = asgs.find((a) => a.id === review.assignment_id);
    if (asg && (asg.state === "aborted" || asg.state === "superseded")) {
      return false;
    }
  }
  return true;
}

export function hasValidHistoricalReviewForOid(
  db: PolySwarmDB,
  authorId: string,
  oid: string,
): { pass: boolean; fail: boolean } {
  const target = oid.trim().toLowerCase();
  let pass = false;
  let fail = false;
  for (const deliverable of db.listWorkerDeliverables(authorId)) {
    if (!deliverable.source_oid || !sameOid(deliverable.source_oid, target)) continue;
    for (const review of db.listDeliverableReviews(deliverable.id)) {
      if (!sameOid(review.reviewed_oid, target)) continue;
      if (!hasEffectiveReviewEvidence(db, review)) continue;
      if (review.decision === "pass") pass = true;
      else if (review.decision === "fail") fail = true;
    }
  }
  return { pass, fail };
}

export function hasEffectivePassForOpenDeliverable(
  db: PolySwarmDB,
  authorId: string,
  oid: string,
): boolean {
  const open = db.getOpenDeliverable(authorId);
  if (!open || !open.source_oid || !sameOid(open.source_oid, oid)) return false;
  if (open.state === "approved") return true;
  return db.listDeliverableReviews(open.id).some(
    (review) =>
      review.decision === "pass" &&
      review.review_epoch === open.review_epoch &&
      sameOid(review.reviewed_oid, oid) &&
      hasEffectiveReviewEvidence(db, review),
  );
}

export function hasAutoReviewDispatched(
  db: PolySwarmDB,
  swarmId: string,
  authorName: string,
  oid: string,
): boolean {
  return Boolean(db.getAppKv<AutoReviewDispatchRecord>(autoReviewDispatchKey(swarmId, authorName, oid)));
}

export function evaluateIsolatedAuthorSubmission(
  host: ReviewSchedulingHost,
  swarm: SwarmRecord,
  author: WorkerRecord,
  seatMap: Map<string, WorkerSeatLifecycleRecord>,
  options?: {
    turnId?: string | null;
    expectedSourceOid?: string | null;
    requireTurnIfProvided?: boolean;
  },
): IsolatedSubmissionEvaluation {
  const open = host.db.getOpenDeliverable(author.id);
  const latestMerged = host.db.getLatestMergedDeliverable(author.id);
  const fail = (
    reason: IsolatedSubmissionFailureReason,
    extra?: Partial<IsolatedSubmissionEvaluation>,
  ): IsolatedSubmissionEvaluation => ({
    ok: false,
    reason,
    headOid: null,
    branch: null,
    dirty: false,
    openDeliverable: open,
    latestMerged,
    ...extra,
  });

  if (!isIsolatedWriteSeat(author)) return fail("not_isolated");
  if (!host.isSeatActive(author, seatMap)) return fail("inactive_seat");
  if (author.state === "working") return fail("author_working");
  if (author.state === "error") return fail("author_error");

  if (options?.turnId != null) {
    const turn = host.db.getTurn(options.turnId);
    if (
      !turn ||
      turn.swarm_id !== swarm.id ||
      turn.worker_name !== author.name ||
      turn.mode !== "write" ||
      turn.status !== "completed" ||
      turn.error_kind !== "none"
    ) {
      return fail("invalid_turn");
    }
  } else {
    const latestTurn = host.db.getLatestWorkerTurn(swarm.id, author.name);
    if (
      latestTurn &&
      latestTurn.mode === "write" &&
      (latestTurn.status !== "completed" || latestTurn.error_kind !== "none")
    ) {
      return fail("invalid_turn");
    }
  }

  if (!author.worktree_branch) return fail("missing_branch");
  const git = host.inspectAuthorWorkspace(author);
  if (!git.exists) return fail("missing_workspace");
  if (git.branch !== author.worktree_branch) {
    return fail("wrong_branch", { branch: git.branch, headOid: git.headOid, dirty: git.dirty });
  }
  if (git.dirty) {
    return fail("dirty_worktree", { branch: git.branch, headOid: git.headOid, dirty: true });
  }
  if (!isFullHexOid(git.headOid)) {
    return fail("invalid_oid", { branch: git.branch, headOid: git.headOid, dirty: false });
  }

  const headOid = git.headOid.toLowerCase();
  if (options?.expectedSourceOid && !sameOid(options.expectedSourceOid, headOid)) {
    return fail("source_oid_mismatch", { branch: git.branch, headOid, dirty: false });
  }
  if (open?.start_oid && sameOid(open.start_oid, headOid)) {
    return fail("initial_oid", { branch: git.branch, headOid, dirty: false });
  }
  if (latestMerged?.source_oid && sameOid(latestMerged.source_oid, headOid)) {
    return fail("already_merged", { branch: git.branch, headOid, dirty: false });
  }
  if (host.repoContainsHead(swarm, headOid)) {
    return fail("already_ancestor", { branch: git.branch, headOid, dirty: false });
  }

  return {
    ok: true,
    reason: null,
    headOid,
    branch: git.branch,
    dirty: false,
    openDeliverable: open,
    latestMerged,
  };
}

function findQualifiedPriorReviewerId(
  db: PolySwarmDB,
  swarmId: string,
  authorId: string,
  eligibleIds: Set<string>,
): string | null {
  const deliverables = db.listWorkerDeliverables(authorId);
  const delivIds = new Set(deliverables.map((d) => d.id));
  const candidateReviews = deliverables
    .flatMap((d) => db.listDeliverableReviews(d.id))
    .filter((r) => hasEffectiveReviewEvidence(db, r) && eligibleIds.has(r.reviewer_worker_id))
    .sort((a, b) => b.created_at - a.created_at || (b.board_seq ?? 0) - (a.board_seq ?? 0));
  if (candidateReviews[0]) {
    return candidateReviews[0].reviewer_worker_id;
  }

  const assignments = db
    .listSwarmAssignments(swarmId, { state: "completed" })
    .filter((a) => a.target_deliverable_id && delivIds.has(a.target_deliverable_id) && eligibleIds.has(a.worker_id))
    .sort((a, b) => b.updated_at - a.updated_at || b.generation - a.generation);
  if (assignments[0]) {
    return assignments[0].worker_id;
  }
  return null;
}

export function isVerifierEligibleForAuthor(
  host: ReviewSchedulingHost,
  swarmId: string,
  verifier: WorkerRecord,
  author: WorkerRecord,
  seatMap: Map<string, WorkerSeatLifecycleRecord>,
  options?: { allowExplicitRetry?: boolean },
): boolean {
  if (verifier.role !== "verifier") return false;
  if (verifier.review_of !== author.name) return false;
  if (verifier.name === author.name) return false;
  if (!host.isSeatActive(verifier, seatMap)) return false;
  if (!options?.allowExplicitRetry && host.requiresExplicitRetry(verifier)) return false;

  const scheduled = host.isAutomaticSeat(verifier);
  if (scheduled) {
    if (scheduled.phase !== "review") return false;
    const receipt = host.db.getAppKv<StaffScheduleReceipt>(scheduled.key);
    if (receipt?.status !== "dispatched") return false;
  }

  if (!host.supportsStrictReadonly(verifier.backend)) return false;
  if (!host.isBackendEnabledInPolicy(swarmId, verifier)) return false;

  if (verifier.backend !== "mock" && (scheduled?.phase === "review" || host.requiresCrossVendorForVerifier(swarmId, verifier))) {
    if (!host.isVerifierIndependent(swarmId, verifier, author)) return false;
  }
  return true;
}

export function selectEligibleVerifierForAuthor(
  host: ReviewSchedulingHost,
  swarmId: string,
  author: WorkerRecord,
  workers: WorkerRecord[],
  seatMap: Map<string, WorkerSeatLifecycleRecord>,
  options?: { explicitReviewerName?: string | null; allowExplicitRetry?: boolean },
): WorkerRecord | null {
  const eligible = workers.filter((w) =>
    isVerifierEligibleForAuthor(host, swarmId, w, author, seatMap, {
      allowExplicitRetry: Boolean(
        options?.allowExplicitRetry &&
          options?.explicitReviewerName &&
          w.name === options.explicitReviewerName,
      ),
    }),
  );
  if (eligible.length === 0) return null;

  if (options?.explicitReviewerName) {
    return eligible.find((w) => w.name === options.explicitReviewerName) ?? null;
  }

  const eligibleIds = new Set(eligible.map((w) => w.id));
  const priorId = findQualifiedPriorReviewerId(host.db, swarmId, author.id, eligibleIds);
  if (priorId) {
    const prior = eligible.find((w) => w.id === priorId);
    if (prior) return prior;
  }

  const scheduledReviewer = eligible.find((w) => host.isAutomaticSeat(w)?.phase === "review");
  if (scheduledReviewer) return scheduledReviewer;

  const sorted = [...eligible].sort((a, b) => {
    if (a.created_at !== b.created_at) return a.created_at - b.created_at;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return sorted[0] ?? null;
}

export function reconcileAuthorReviewSlot(
  host: ReviewSchedulingHost,
  swarmId: string,
  author: WorkerRecord,
  workers: WorkerRecord[],
  seatMap: Map<string, WorkerSeatLifecycleRecord>,
): AuthorReviewSlotState {
  const now = Date.now();
  const existing = host.db.getAppKv<AuthorReviewSlotState>(reviewSlotKey(swarmId, author.name));
  const slot: AuthorReviewSlotState = existing
    ? { ...existing }
    : {
        version: 1,
        swarm_id: swarmId,
        author_id: author.id,
        author_name: author.name,
        active_intent: null,
        pending_target: null,
        updated_at: now,
      };

  let changed = !existing;

  if (!host.isSeatActive(author, seatMap)) {
    if (slot.active_intent !== null || slot.pending_target !== null) {
      slot.active_intent = null;
      slot.pending_target = null;
      slot.updated_at = now;
      setAuthorReviewSlot(host.db, slot);
    }
    return slot;
  }

  if (slot.active_intent) {
    const reviewer = workers.find((w) => w.name === slot.active_intent!.reviewer_name);
    const reviewerActive = Boolean(reviewer && host.isSeatActive(reviewer, seatMap) && reviewer.review_of === author.name);
    const pending = reviewerActive ? host.db.getPendingDispatch(swarmId, reviewer!.name) : null;
    const runningLocally = reviewerActive ? host.isWorkerRunningLocally(swarmId, reviewer!.name) : false;
    const latestTurn = reviewerActive ? host.db.getLatestWorkerTurn(swarmId, reviewer!.name) : null;
    const hasRunningTurn = Boolean(latestTurn && latestTurn.status === "running");

    const stillLive = reviewerActive && (
      runningLocally ||
      hasRunningTurn ||
      (pending !== null && (pending.status === "pending" || pending.status === "claimed"))
    );

    if (!stillLive) {
      slot.active_intent = null;
      slot.updated_at = now;
      changed = true;
    }
  }

  if (changed) {
    setAuthorReviewSlot(host.db, slot);
  }
  return slot;
}

export function reconcileSwarmReviewSlotsOnStartup(
  host: ReviewSchedulingHost,
  swarmId: string,
): Array<{ workerName: string; triggerSeq: number }> {
  const swarm = host.db.getSwarm(swarmId);
  const workers = host.db.listWorkers(swarmId);
  const seatMap = new Map(host.db.listSwarmSeatLifecycles(swarmId).map((s) => [s.worker_id, s]));
  const now = Date.now();
  const toSchedule: Array<{ workerName: string; triggerSeq: number }> = [];

  for (const author of workers) {
    if (author.role !== "author" && author.role !== "worker") continue;
    const slot = host.db.getAppKv<AuthorReviewSlotState>(reviewSlotKey(swarmId, author.name));
    if (!slot) continue;

    let changed = false;
    if (slot.active_intent) {
      const staleIntent = slot.active_intent;
      const reviewer = workers.find((w) => w.name === staleIntent.reviewer_name);
      const reviewerActive = Boolean(reviewer && host.isSeatActive(reviewer, seatMap));
      const pending = reviewerActive ? host.db.getPendingDispatch(swarmId, reviewer!.name) : null;

      if (!reviewerActive || !pending || pending.status === "uncertain") {
        if (staleIntent.assignment_id) {
          const staleAsg = host.db
            .listSwarmAssignments(swarmId, { worker_id: staleIntent.reviewer_id })
            .find((a) => a.id === staleIntent.assignment_id);
          if (staleAsg?.state === "active") {
            host.db.completeWorkerAssignment({
              assignment_id: staleAsg.id,
              state: "aborted",
              result_kind: "recovered_orphan",
            });
          }
        }
        slot.active_intent = null;
        slot.updated_at = now;
        changed = true;
      } else if (
        pending.status === "pending" &&
        (staleIntent.status === "running" ||
          staleIntent.assignment_id != null ||
          staleIntent.turn_id != null)
      ) {
        // Pending dispatch was recovered back to 'pending' on restart; abort any stale active assignment and reset intent.
        if (staleIntent.assignment_id) {
          const staleAsg = host.db
            .listSwarmAssignments(swarmId, { worker_id: staleIntent.reviewer_id })
            .find((a) => a.id === staleIntent.assignment_id);
          if (staleAsg?.state === "active") {
            host.db.completeWorkerAssignment({
              assignment_id: staleAsg.id,
              state: "aborted",
              result_kind: "recovered_orphan",
            });
          }
        }
        slot.active_intent = {
          ...staleIntent,
          status: "queued",
          assignment_id: null,
          turn_id: null,
          updated_at: now,
        };
        slot.updated_at = now;
        changed = true;
      }
    }

    if (changed) {
      setAuthorReviewSlot(host.db, slot);
    }

    if (!slot.active_intent && slot.pending_target && swarm && host.isSwarmOpen(swarmId)) {
      const pendingTarget = slot.pending_target;
      const submission = evaluateIsolatedAuthorSubmission(host, swarm, author, seatMap, {
        expectedSourceOid: pendingTarget.source_oid,
      });
      const open = submission.openDeliverable;
      if (
        submission.ok &&
        open &&
        open.id === pendingTarget.deliverable_id &&
        open.review_epoch === pendingTarget.review_epoch &&
        open.state !== "draft" &&
        sameOid(open.source_oid, pendingTarget.source_oid)
      ) {
        const res = scheduleFormalReviewInTx(host, {
          swarm,
          author,
          deliverable: open,
          sourceOid: pendingTarget.source_oid,
          triggerSeq: pendingTarget.trigger_seq,
          mode: pendingTarget.mode,
          explicitReviewerName: pendingTarget.requested_reviewer_name,
          workers,
          seatMap,
        });
        if (res.wokenVerifier) {
          toSchedule.push({ workerName: res.wokenVerifier, triggerSeq: pendingTarget.trigger_seq });
        } else if (!res.queuedPending) {
          recordPendingTargetReviewBlockInTx(host, {
            swarmId,
            author,
            open,
            pendingTarget,
            fallbackReviewerName: pendingTarget.waiting_on_reviewer_name ?? "verifier",
            reason: "startup_pending_review_schedule_failed",
            now,
          });
          const latestSlot = getAuthorReviewSlot(host.db, swarmId, author.name);
          if (latestSlot && latestSlot.pending_target) {
            latestSlot.pending_target = null;
            latestSlot.updated_at = now;
            setAuthorReviewSlot(host.db, latestSlot);
          }
        }
      } else {
        if (submission.reason !== "already_merged" && submission.reason !== "already_ancestor") {
          recordPendingTargetReviewBlockInTx(host, {
            swarmId,
            author,
            open,
            pendingTarget,
            fallbackReviewerName: pendingTarget.waiting_on_reviewer_name ?? "verifier",
            reason: submission.reason ?? "startup_pending_review_blocked",
            now,
          });
        }
        slot.pending_target = null;
        slot.updated_at = now;
        setAuthorReviewSlot(host.db, slot);
      }
    }
  }
  return toSchedule;
}

export function scheduleFormalReviewInTx(
  host: ReviewSchedulingHost,
  params: {
    swarm: SwarmRecord;
    author: WorkerRecord;
    deliverable: WorkerDeliverableRecord | null;
    sourceOid: string | null;
    triggerSeq: number;
    mode: ReviewDispatchMode;
    explicitReviewerName?: string | null;
    workers: WorkerRecord[];
    seatMap: Map<string, WorkerSeatLifecycleRecord>;
  },
): { wokenVerifier: string | null; queuedPending: boolean } {
  const { swarm, author, deliverable, sourceOid, triggerSeq, mode, explicitReviewerName, workers, seatMap } = params;
  const now = Date.now();
  const slot = reconcileAuthorReviewSlot(host, swarm.id, author, workers, seatMap);
  const isolated = isIsolatedWriteSeat(author);

  if (isolated && (!deliverable || deliverable.state === "draft" || !isFullHexOid(sourceOid))) {
    return { wokenVerifier: null, queuedPending: false };
  }
  const normalizedOid = sourceOid ? sourceOid.toLowerCase() : null;

  if (slot.active_intent) {
    if (isolated && deliverable && normalizedOid) {
      const sameActiveTarget =
        slot.active_intent.source_oid &&
        sameOid(slot.active_intent.source_oid, normalizedOid) &&
        slot.active_intent.deliverable_id === deliverable.id;
      if (!sameActiveTarget || mode === "explicit") {
        // Keep at most one latest pending target; never overwrite an executing claim in pending_dispatches.
        slot.pending_target = {
          deliverable_id: deliverable.id,
          source_oid: normalizedOid,
          start_oid: deliverable.start_oid,
          review_epoch: deliverable.review_epoch,
          trigger_seq: triggerSeq,
          mode,
          requested_reviewer_name: mode === "explicit" ? (explicitReviewerName ?? null) : null,
          updated_at: now,
        };
        slot.updated_at = now;
        setAuthorReviewSlot(host.db, slot);
        return { wokenVerifier: null, queuedPending: true };
      }
    }
    return { wokenVerifier: null, queuedPending: false };
  }

  if (mode === "auto" && isolated && normalizedOid) {
    if (hasAutoReviewDispatched(host.db, swarm.id, author.name, normalizedOid)) {
      return { wokenVerifier: null, queuedPending: false };
    }
    const prior = hasValidHistoricalReviewForOid(host.db, author.id, normalizedOid);
    if (prior.pass || prior.fail) {
      return { wokenVerifier: null, queuedPending: false };
    }
  }

  const chosen = selectEligibleVerifierForAuthor(host, swarm.id, author, workers, seatMap, {
    explicitReviewerName,
    allowExplicitRetry: mode === "explicit",
  });
  if (!chosen) {
    return { wokenVerifier: null, queuedPending: false };
  }

  const scheduled = host.isAutomaticSeat(chosen);
  if (mode === "auto" && scheduled && deliverable && normalizedOid) {
    const revToken = `${deliverable.id}:${normalizedOid}`;
    if (host.db.getAppKv<string>(scheduledReviewKey(swarm.id, chosen.name)) === revToken) {
      return { wokenVerifier: null, queuedPending: false };
    }
  }

  // Never enqueue into an active claimed pending_dispatch row.
  const existingPending = host.db.getPendingDispatch(swarm.id, chosen.name);
  if (existingPending && existingPending.status === "claimed") {
    if (isolated && deliverable && normalizedOid) {
      slot.pending_target = {
        deliverable_id: deliverable.id,
        source_oid: normalizedOid,
        start_oid: deliverable.start_oid,
        review_epoch: deliverable.review_epoch,
        trigger_seq: triggerSeq,
        mode,
        requested_reviewer_name: mode === "explicit" ? chosen.name : null,
        waiting_on_reviewer_name: chosen.name,
        waiting_on_trigger_seq: existingPending.trigger_seq,
        updated_at: now,
      };
      slot.updated_at = now;
      setAuthorReviewSlot(host.db, slot);
      return { wokenVerifier: null, queuedPending: true };
    }
    return { wokenVerifier: null, queuedPending: false };
  }

  slot.active_intent = {
    intent_id: `revint-${crypto.randomUUID().slice(0, 12)}`,
    swarm_id: swarm.id,
    author_id: author.id,
    author_name: author.name,
    reviewer_id: chosen.id,
    reviewer_name: chosen.name,
    deliverable_id: deliverable?.id ?? null,
    source_oid: normalizedOid,
    start_oid: deliverable?.start_oid ?? null,
    review_epoch: deliverable?.review_epoch ?? null,
    trigger_seq: triggerSeq,
    mode,
    status: "queued",
    assignment_id: null,
    turn_id: null,
    created_at: now,
    updated_at: now,
  };
  slot.pending_target = null;
  slot.updated_at = now;
  setAuthorReviewSlot(host.db, slot);

  if (mode === "auto" && isolated && deliverable && normalizedOid) {
    const autoRecord: AutoReviewDispatchRecord = {
      swarm_id: swarm.id,
      author_id: author.id,
      author_name: author.name,
      source_oid: normalizedOid,
      deliverable_id: deliverable.id,
      reviewer_id: chosen.id,
      reviewer_name: chosen.name,
      trigger_seq: triggerSeq,
      review_epoch: deliverable.review_epoch,
      created_at: now,
    };
    host.db.setAppKv(autoReviewDispatchKey(swarm.id, author.name, normalizedOid), autoRecord);
  }
  if (scheduled && deliverable && normalizedOid) {
    host.db.setAppKv(scheduledReviewKey(swarm.id, chosen.name), `${deliverable.id}:${normalizedOid}`);
  }

  host.db.enqueuePendingDispatch(swarm.id, chosen.name, triggerSeq, now);
  return { wokenVerifier: chosen.name, queuedPending: false };
}

export function markActiveReviewIntentRunning(
  db: PolySwarmDB,
  swarmId: string,
  authorName: string,
  verifierName: string,
  patch: {
    assignment_id?: string | null;
    turn_id?: string | null;
    expected_intent_id?: string | null;
    expected_trigger_seq?: number | null;
    replace_finished_attempt?: boolean;
  },
): boolean {
  const slot = getAuthorReviewSlot(db, swarmId, authorName);
  const intent = slot?.active_intent ?? null;
  if (!slot || !intent || intent.reviewer_name !== verifierName) return false;
  if (patch.expected_intent_id != null && intent.intent_id !== patch.expected_intent_id) return false;
  if (patch.expected_trigger_seq != null && intent.trigger_seq !== patch.expected_trigger_seq) return false;
  if (
    !patch.replace_finished_attempt &&
    patch.assignment_id != null &&
    intent.assignment_id &&
    intent.assignment_id !== patch.assignment_id
  ) {
    return false;
  }
  if (
    !patch.replace_finished_attempt &&
    patch.turn_id != null &&
    intent.turn_id &&
    intent.turn_id !== patch.turn_id
  ) {
    return false;
  }
  const now = Date.now();
  slot.active_intent = {
    ...intent,
    status: "running",
    assignment_id: patch.assignment_id !== undefined ? patch.assignment_id : intent.assignment_id,
    turn_id: patch.turn_id !== undefined ? patch.turn_id : intent.turn_id,
    updated_at: now,
  };
  slot.updated_at = now;
  setAuthorReviewSlot(db, slot);
  return true;
}

export function settleVerifierClaimAndPromoteInTx(
  host: ReviewSchedulingHost,
  swarmId: string,
  verifierName: string,
  options?: {
    onlyIfTriggerSeq?: number | null;
    clearPendingIfForced?: boolean;
    expectedOwnerInstanceId?: string | null;
  },
): { promotedVerifierName: string | null; triggerSeq: number | null } {
  const swarm = host.db.getSwarm(swarmId);
  const workers = host.db.listWorkers(swarmId);
  const verifier = workers.find((w) => w.name === verifierName);
  if (!verifier?.review_of) {
    return { promotedVerifierName: null, triggerSeq: null };
  }
  const author = workers.find((w) => w.name === verifier.review_of);
  if (!author) {
    return { promotedVerifierName: null, triggerSeq: null };
  }

  const slot = getAuthorReviewSlot(host.db, swarmId, author.name);
  if (!slot) return { promotedVerifierName: null, triggerSeq: null };

  const now = Date.now();
  if (slot.active_intent && slot.active_intent.reviewer_name === verifierName) {
    if (
      options?.onlyIfTriggerSeq != null &&
      slot.active_intent.trigger_seq > options.onlyIfTriggerSeq
    ) {
      return { promotedVerifierName: null, triggerSeq: null };
    }
    if (options?.expectedOwnerInstanceId) {
      const curPending = host.db.getPendingDispatch(swarmId, verifierName);
      if (
        curPending &&
        curPending.trigger_seq === slot.active_intent.trigger_seq &&
        (curPending.status !== "claimed" || curPending.owner_instance_id !== options.expectedOwnerInstanceId)
      ) {
        return { promotedVerifierName: null, triggerSeq: null };
      }
      if (slot.active_intent.turn_id) {
        const boundTurn = host.db.getTurn(slot.active_intent.turn_id);
        if (boundTurn?.owner_instance_id && boundTurn.owner_instance_id !== options.expectedOwnerInstanceId) {
          return { promotedVerifierName: null, triggerSeq: null };
        }
      }
    }
    slot.active_intent = null;
    slot.updated_at = now;
    setAuthorReviewSlot(host.db, slot);
  } else if (slot.active_intent) {
    // Another verifier currently owns the slot; do not clobber or promote concurrently.
    return { promotedVerifierName: null, triggerSeq: null };
  }

  if (!slot.pending_target) {
    return { promotedVerifierName: null, triggerSeq: null };
  }

  const pendingTarget = slot.pending_target;
  if (!swarm || !host.isSwarmOpen(swarmId)) {
    slot.pending_target = null;
    slot.updated_at = now;
    setAuthorReviewSlot(host.db, slot);
    return { promotedVerifierName: null, triggerSeq: null };
  }

  const seatMap = new Map(host.db.listSwarmSeatLifecycles(swarmId).map((s) => [s.worker_id, s]));
  if (!host.isSeatActive(author, seatMap) || !isIsolatedWriteSeat(author)) {
    slot.pending_target = null;
    slot.updated_at = now;
    setAuthorReviewSlot(host.db, slot);
    return { promotedVerifierName: null, triggerSeq: null };
  }

  const submission = evaluateIsolatedAuthorSubmission(host, swarm, author, seatMap, {
    expectedSourceOid: pendingTarget.source_oid,
  });
  const open = submission.openDeliverable;
  const openMatchesPending = Boolean(
    submission.ok &&
      open &&
      open.id === pendingTarget.deliverable_id &&
      open.review_epoch === pendingTarget.review_epoch &&
      open.state !== "draft" &&
      sameOid(open.source_oid, pendingTarget.source_oid),
  );

  if (!openMatchesPending || !open) {
    // Target became stale, dirty, merged, or was superseded by another path.
    if (submission.reason !== "already_merged" && submission.reason !== "already_ancestor") {
      recordPendingTargetReviewBlockInTx(host, {
        swarmId,
        author,
        open,
        pendingTarget,
        fallbackReviewerName: verifierName,
        reason: submission.reason ?? "pending_review_promotion_blocked",
        now,
      });
    }
    slot.pending_target = null;
    slot.updated_at = now;
    setAuthorReviewSlot(host.db, slot);
    return { promotedVerifierName: null, triggerSeq: null };
  }

  let requestedReviewer: string | null = pendingTarget.requested_reviewer_name;
  if (requestedReviewer) {
    const reqWorker = workers.find((w) => w.name === requestedReviewer);
    if (!reqWorker || !isVerifierEligibleForAuthor(host, swarmId, reqWorker, author, seatMap, { allowExplicitRetry: pendingTarget.mode === "explicit" })) {
      if (pendingTarget.mode === "explicit") {
        // Explicit target verifier is no longer eligible; record review block before dropping the explicit request.
        recordPendingTargetReviewBlockInTx(host, {
          swarmId,
          author,
          open,
          pendingTarget,
          fallbackReviewerName: verifierName,
          reason: "requested_reviewer_ineligible",
          now,
        });
        slot.pending_target = null;
        slot.updated_at = now;
        setAuthorReviewSlot(host.db, slot);
        return { promotedVerifierName: null, triggerSeq: null };
      }
      requestedReviewer = null;
    }
  }

  const res = scheduleFormalReviewInTx(host, {
    swarm,
    author,
    deliverable: open,
    sourceOid: pendingTarget.source_oid,
    triggerSeq: pendingTarget.trigger_seq,
    mode: pendingTarget.mode,
    explicitReviewerName: requestedReviewer,
    workers,
    seatMap,
  });

  if (!res.wokenVerifier && !res.queuedPending) {
    recordPendingTargetReviewBlockInTx(host, {
      swarmId,
      author,
      open,
      pendingTarget,
      fallbackReviewerName: verifierName,
      reason: "pending_review_schedule_failed",
      now,
    });
    const latestSlot = getAuthorReviewSlot(host.db, swarmId, author.name);
    if (latestSlot && latestSlot.pending_target) {
      latestSlot.pending_target = null;
      latestSlot.updated_at = now;
      setAuthorReviewSlot(host.db, latestSlot);
    }
  }
  return {
    promotedVerifierName: res.wokenVerifier,
    triggerSeq: res.wokenVerifier ? pendingTarget.trigger_seq : null,
  };
}

export function clearAuthorReviewSlotInTx(
  db: PolySwarmDB,
  swarmId: string,
  authorName: string,
  authorId?: string,
): void {
  const existing = getAuthorReviewSlot(db, swarmId, authorName);
  if (!existing) return;
  if (!existing.active_intent && !existing.pending_target) return;
  setAuthorReviewSlot(db, {
    version: 1,
    swarm_id: swarmId,
    author_id: authorId ?? existing.author_id,
    author_name: authorName,
    active_intent: null,
    pending_target: null,
    updated_at: Date.now(),
  });
}

export function resolvePinnedReviewTargetForVerifier(
  host: ReviewSchedulingHost,
  swarm: SwarmRecord,
  verifier: WorkerRecord,
): {
  kind: "none_inherit" | "valid" | "invalid";
  author: WorkerRecord | null;
  pinned: PinnedReviewTarget | null;
  reason?: string;
} {
  if (verifier.role !== "verifier" || !verifier.review_of) {
    return { kind: "none_inherit", author: null, pinned: null };
  }
  const author = host.db.getWorker(swarm.id, verifier.review_of);
  if (!author) {
    return { kind: "invalid", author: null, pinned: null, reason: `Review target '@${verifier.review_of}' not found.` };
  }
  if (!isIsolatedWriteSeat(author)) {
    return { kind: "none_inherit", author, pinned: null };
  }

  const seatMap = new Map(host.db.listSwarmSeatLifecycles(swarm.id).map((s) => [s.worker_id, s]));
  if (!host.isSeatActive(author, seatMap)) {
    return { kind: "invalid", author, pinned: null, reason: `Author '@${author.name}' seat is no longer active.` };
  }
  if (author.state === "working") {
    return { kind: "invalid", author, pinned: null, reason: `Author '@${author.name}' is currently working.` };
  }

  const slot = getAuthorReviewSlot(host.db, swarm.id, author.name);
  if (!slot?.active_intent) {
    return {
      kind: "invalid",
      author,
      pinned: null,
      reason: `Author '@${author.name}' has no active review slot intent for '@${verifier.name}'.`,
    };
  }
  if (slot.active_intent.reviewer_name !== verifier.name) {
    return {
      kind: "invalid",
      author,
      pinned: null,
      reason: `Author '@${author.name}' already has an active review slot held by '@${slot.active_intent.reviewer_name}'.`,
    };
  }
  const intent = slot.active_intent;

  const open = host.db.getOpenDeliverable(author.id);
  const expectedOid = intent.source_oid ?? open?.source_oid ?? null;
  if (!open || open.state === "draft" || !isFullHexOid(open.source_oid)) {
    return {
      kind: "invalid",
      author,
      pinned: null,
      reason: `No submitted deliverable revision is currently open for '@${author.name}'.`,
    };
  }
  if (intent.deliverable_id && open.id !== intent.deliverable_id) {
    return {
      kind: "invalid",
      author,
      pinned: null,
      reason: `Target deliverable changed before review started (expected '${intent.deliverable_id}', found '${open.id}').`,
    };
  }
  if (intent.review_epoch != null && open.review_epoch !== intent.review_epoch) {
    return {
      kind: "invalid",
      author,
      pinned: null,
      reason: `Target review_epoch changed before review started (expected ${intent.review_epoch}, found ${open.review_epoch}).`,
    };
  }

  const check = evaluateIsolatedAuthorSubmission(host, swarm, author, seatMap, {
    expectedSourceOid: expectedOid,
  });
  if (!check.ok || !check.headOid) {
    return {
      kind: "invalid",
      author,
      pinned: null,
      reason: `Author '@${author.name}' worktree is not clean/current on expected branch (${check.reason ?? "invalid_state"}).`,
    };
  }

  const deliverableState: DeliverableState = open.state;
  if (deliverableState !== "submitted" && deliverableState !== "changes_requested" && deliverableState !== "approved") {
    return {
      kind: "invalid",
      author,
      pinned: null,
      reason: `Open deliverable '${open.id}' is in state '${deliverableState}'.`,
    };
  }

  return {
    kind: "valid",
    author,
    pinned: {
      authorId: author.id,
      authorName: author.name,
      deliverableId: open.id,
      sourceOid: check.headOid,
      startOid: open.start_oid ?? null,
      reviewEpoch: open.review_epoch,
      mode: intent?.mode ?? "auto",
      intentId: intent?.intent_id ?? null,
    },
  };
}

export function validatePinnedReviewStillCurrent(
  host: ReviewSchedulingHost,
  swarm: SwarmRecord,
  verifier: WorkerRecord,
  pinned: PinnedReviewTarget,
  assignment: WorkerAssignmentRecord | null,
  asyncWorkspaceStatus?: { branch: string | null; head_sha: string | null; dirty: boolean } | null,
): { ok: true; deliverable: WorkerDeliverableRecord } | { ok: false; reason: string } {
  const author = host.db.getWorker(swarm.id, pinned.authorName);
  const seatMap = new Map(host.db.listSwarmSeatLifecycles(swarm.id).map((s) => [s.worker_id, s]));
  if (!author || !host.isSeatActive(author, seatMap)) {
    return { ok: false, reason: `Author '@${pinned.authorName}' is no longer active.` };
  }
  if (!host.isSeatActive(verifier, seatMap)) {
    return { ok: false, reason: `Verifier '@${verifier.name}' is no longer active.` };
  }
  if (author.state === "working") {
    return { ok: false, reason: `Author '@${author.name}' resumed working during review.` };
  }
  if (assignment) {
    const freshAsg = host.db.listSwarmAssignments(swarm.id, { worker_id: verifier.id })
      .find((a) => a.id === assignment.id);
    if (!freshAsg || freshAsg.state !== "active") {
      return { ok: false, reason: `Review assignment '${assignment.id}' is no longer active (${freshAsg?.state ?? "missing"}).` };
    }
    if (freshAsg.target_deliverable_id !== pinned.deliverableId) {
      return { ok: false, reason: `Review assignment '${assignment.id}' does not target '${pinned.deliverableId}'.` };
    }
  }
  const slot = getAuthorReviewSlot(host.db, swarm.id, author.name);
  if (
    !slot?.active_intent ||
    slot.active_intent.reviewer_name !== verifier.name ||
    (pinned.intentId && slot.active_intent.intent_id !== pinned.intentId) ||
    (slot.active_intent.source_oid && !sameOid(slot.active_intent.source_oid, pinned.sourceOid)) ||
    (slot.active_intent.review_epoch != null && slot.active_intent.review_epoch !== pinned.reviewEpoch) ||
    (assignment && slot.active_intent.assignment_id && slot.active_intent.assignment_id !== assignment.id)
  ) {
    return {
      ok: false,
      reason: `Active review intent for '@${author.name}' is missing or no longer bound to '@${verifier.name}'.`,
    };
  }
  const open = host.db.getOpenDeliverable(author.id);
  if (
    !open ||
    open.id !== pinned.deliverableId ||
    open.review_epoch !== pinned.reviewEpoch ||
    !sameOid(open.source_oid, pinned.sourceOid) ||
    !["submitted", "changes_requested", "approved"].includes(open.state)
  ) {
    return {
      ok: false,
      reason: `Author '@${author.name}' revision changed during review (expected ${pinned.sourceOid.slice(0, 12)} epoch ${pinned.reviewEpoch}).`,
    };
  }
  if (asyncWorkspaceStatus !== undefined) {
    if (
      !asyncWorkspaceStatus ||
      asyncWorkspaceStatus.branch !== author.worktree_branch ||
      asyncWorkspaceStatus.dirty ||
      !sameOid(asyncWorkspaceStatus.head_sha, pinned.sourceOid)
    ) {
      return {
        ok: false,
        reason: `Author '@${author.name}' worktree branch, cleanliness, or HEAD drifted from ${pinned.sourceOid.slice(0, 12)}.`,
      };
    }
  }
  const syncGit = host.inspectAuthorWorkspace(author);
  if (
    !syncGit.exists ||
    syncGit.branch !== author.worktree_branch ||
    syncGit.dirty ||
    !sameOid(syncGit.headOid, pinned.sourceOid)
  ) {
    return {
      ok: false,
      reason: `Author '@${author.name}' worktree HEAD or branch no longer matches ${pinned.sourceOid.slice(0, 12)}.`,
    };
  }
  return { ok: true, deliverable: open };
}
