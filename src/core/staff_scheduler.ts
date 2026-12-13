import { renderTaskBrief, TASK_BRIEF_SCHEMA } from "./task_brief.js";
import crypto from "node:crypto";
import { z } from "zod";
import type {
  PendingDispatchRecord,
  StaffRosterMember,
  SwarmRecord,
  TeamFlowProfile,
  TeamFlowSlotRef,
  TeamTaskProjection,
  TeamTaskReasonCode,
  TeamTaskTemplate,
  WorkerDeliverableRecord,
  WorkerMergeRecord,
  WorkerRole,
  WorkspaceMode,
} from "../shared/types.js";
import { matchesTeamFlowSlot, resolveCouncilParticipants } from "../shared/team_flow.js";
export { matchesTeamFlowSlot, resolveCouncilParticipants };
import type {
  AuthorReviewSlotState,
  FormalReviewBlockRecord,
} from "./review_scheduling.js";
import { resolveReferencePriceRate } from "./pricing.js";
import { WORKER_INPUTS } from "./worker_inputs.js";

export const STAFF_SCHEDULE_SCHEMA = z.strictObject({
  brief: TASK_BRIEF_SCHEMA.transform(renderTaskBrief).pipe(z.string().trim().min(1).max(8000)),
  task: z.enum(["read", "write"]),
  strategy: z.enum(["economy", "rigorous", "auto"]).default("auto"),
  risk: z.enum(["low", "normal", "high"]).default("normal"),
  workspace_mode: z.enum(["share", "branch"]).optional(),
  preview: z.boolean().default(false),
  request_id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional(),
  template: z.literal("reviewed_change").optional(),
  acceptance: z.array(z.string().trim().min(1).max(240)).min(1).max(3).optional(),
  staff: z.strictObject({ author: z.string().trim().min(1).max(128).optional(), reviewer: z.string().trim().min(1).max(128).optional() }).optional(),
  worker_inputs: z.strictObject({
    author: WORKER_INPUTS.optional(),
    reviewer: WORKER_INPUTS.optional(),
  }).optional(),
}).superRefine((data, ctx) => {
  if (!data.preview && !data.request_id) {
    ctx.addIssue({
      code: "custom",
      message: "Automatic dispatch requires a stable request_id; use the same ID when retrying the same request.",
    });
  }
  if ((data.staff !== undefined || data.worker_inputs !== undefined) && data.template !== "reviewed_change") {
    ctx.addIssue({ code: "custom", path: ["staff"], message: "Named author/reviewer seats and private worker inputs require template='reviewed_change'." });
  }
  if (data.acceptance !== undefined && data.template !== "reviewed_change") {
    ctx.addIssue({
      code: "custom",
      path: ["acceptance"],
      message: "acceptance requires template='reviewed_change'.",
    });
  }
  if (data.workspace_mode !== undefined && data.template !== "reviewed_change") {
    ctx.addIssue({ code: "custom", path: ["workspace_mode"], message: "workspace_mode requires template='reviewed_change'." });
  }
  if (data.template === "reviewed_change") {
    if (data.task !== "write") {
      ctx.addIssue({
        code: "custom",
        path: ["task"],
        message: "template='reviewed_change' requires task='write'.",
      });
    }
    if (!data.acceptance || data.acceptance.length < 1) {
      ctx.addIssue({
        code: "custom",
        path: ["acceptance"],
        message: "template='reviewed_change' requires at least 1 acceptance item.",
      });
    }
  }
  const totalBytes = Buffer.byteLength([data.brief, ...(data.acceptance ?? [])].join("\n"), "utf8");
  if (totalBytes > 8192) {
    ctx.addIssue({
      code: "custom",
      path: ["brief"],
      message: "Combined brief and acceptance payload must not exceed 8192 UTF-8 bytes.",
    });
  }
});

export type StaffScheduleRequest = z.infer<typeof STAFF_SCHEDULE_SCHEMA>;
type EffectiveStrategy = "economy" | "rigorous" | "balanced";

export interface ScheduledStaffProfile {
  staff_id: string;
  name: string;
  backend: StaffRosterMember["backend"];
  company_id: string | null;
  role: WorkerRole;
  identity: string;
  capability: StaffRosterMember["capability"];
  model: string | null;
  effort: string | null;
  workspace_mode: WorkspaceMode;
  running_turns: number;
  route_priority: number;
  reference_usd: number | null;
}

export interface StaffSchedulePlan {
  strategy: StaffScheduleRequest["strategy"];
  effective_strategy: EffectiveStrategy;
  risk: StaffScheduleRequest["risk"];
  task: StaffScheduleRequest["task"];
  primary: ScheduledStaffProfile | null;
  reviewer: ScheduledStaffProfile | null;
  reasons: string[];
  excluded: Array<{ staff_id: string; reason: string }>;
}

export interface StaffScheduleReceipt {
  status: "preparing" | "dispatched" | "failed";
  fingerprint: string;
  swarm_id: string | null;
  plan: StaffSchedulePlan;
  workers: string[];
  owner_instance_id: string;
  conversation_id?: string;
  request_title?: string;
  request_team_id?: string;
  template?: TeamTaskTemplate;
  acceptance?: string[];
  error?: string;
  interrupted?: boolean;
}

export interface TeamTaskRecoveryRecord {
  trigger_seq: number;
  recovery_seq: number | null;
  recorded_at: number;
  resolved_seq: number | null;
  resolved_at?: number | null;
  resolved_reason?: string | null;
}

export interface TeamTaskGitState {
  verified: boolean;
  exists: boolean;
  branch: string | null;
  headOid: string | null;
  dirty: boolean | null;
}

export interface TeamTaskProjectionFacts {
  receipt: StaffScheduleReceipt | null;
  swarmStatus: SwarmRecord["status"] | null;
  swarmClosingState?: SwarmRecord["closing_state"];
  targetBranch: string | null;
  preparationOwnerAlive: boolean;
  authorName: string | null;
  reviewerName: string | null;
  authorSeatAvailable: boolean;
  reviewerSeatAvailable: boolean;
  authorIsolated: boolean;
  expectedAuthorBranch: string | null;
  authorRunning: boolean;
  authorQueued: boolean;
  authorPendingDispatch: PendingDispatchRecord | null;
  unresolvedWriteRecovery: TeamTaskRecoveryRecord | null;
  authorLatestTurnTriggerSeq: number | null;
  authorClaimedDoneOrCompletedWithoutCommit: boolean;
  authorEvidenceMissing?: boolean;
  reviewEvidenceMissing?: boolean;
  latestAuthorNoCommitSeq: number | null;
  latestAuthorIssueSeq: number | null;
  authorGit: TeamTaskGitState;
  repoContainsHead: boolean;
  openDeliverable: WorkerDeliverableRecord | null;
  latestVerifiedMerge: WorkerMergeRecord | null;
  consecutiveFormalFails: number;
  latestAppliedFailSeq: number | null;
  repeatedFindingPause?: { seq: number; sha: string } | null;
  hasAppliedFormalFail: boolean;
  effectivePass: { seq: number | null; reviewerName: string | null; reviewedOid: string } | null;
  formalReviewBlockActive: FormalReviewBlockRecord | null;
  hasNewerAppliedVerdictAfterBlock: boolean;
  reviewSlot: AuthorReviewSlotState | null;
  activeReviewLive: boolean;
  activeReviewPhase?: "running" | "queued" | null;
  pendingReviewTargetValid: boolean;
}

export function staffScheduleDigest(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function staffScheduleKey(repoRoot: string, requestId: string): string {
  return `staff_schedule:${staffScheduleDigest([repoRoot, requestId])}`;
}

export function staffScheduleFingerprint(
  request: Pick<StaffScheduleRequest, "task" | "strategy" | "risk" | "brief" | "template" | "acceptance" | "staff" | "worker_inputs">,
): string {
  const hasExtendedInputs = Boolean(request.staff || request.worker_inputs);
  if (!request.template) {
    const legacy = [request.task, request.strategy, request.risk, request.brief];
    return staffScheduleDigest(hasExtendedInputs ? [...legacy, request.staff ?? null, request.worker_inputs ?? null] : legacy);
  }
  const legacy = [request.task, request.strategy, request.risk, request.brief, request.template, request.acceptance ?? []];
  return staffScheduleDigest(hasExtendedInputs ? [...legacy, request.staff ?? null, request.worker_inputs ?? null] : legacy);
}

export function swarmSchedulePointerKey(swarmId: string): string {
  return `swarm_schedule:${swarmId}`;
}

export function swarmTemplateScheduleKey(swarmId: string): string {
  return `swarm_template_schedule:${swarmId}`;
}

export function teamTaskRecoveryKey(swarmId: string, workerName: string): string {
  return `team_task_recovery:${swarmId}:${workerName}`;
}

export function formatAcceptanceChecklist(acceptance: readonly string[]): string {
  return [
    "Acceptance Criteria:",
    ...acceptance.map((item, idx) => `${idx + 1}. ${item}`),
  ].join("\n");
}

const FULL_HEX_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

function isFullOid(oid: string | null | undefined): oid is string {
  return Boolean(oid && FULL_HEX_RE.test(oid.trim()));
}

function oidsEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function slotMatchesDeliverable(
  target: {
    deliverable_id: string | null | undefined;
    source_oid: string | null | undefined;
    review_epoch: number | null | undefined;
  } | null | undefined,
  open: WorkerDeliverableRecord | null,
): boolean {
  if (!target || !open || open.state === "draft" || !isFullOid(open.source_oid)) return false;
  return (
    target.deliverable_id === open.id &&
    target.review_epoch === open.review_epoch &&
    oidsEqual(target.source_oid, open.source_oid)
  );
}

function compactEvidence(input: {
  worker_name?: string | null;
  seq?: number | null;
  sha?: string | null;
}): TeamTaskProjection["evidence"] | undefined {
  const out: NonNullable<TeamTaskProjection["evidence"]> = {};
  if (input.worker_name) out.worker_name = input.worker_name;
  if (typeof input.seq === "number" && Number.isFinite(input.seq)) out.seq = input.seq;
  if (input.sha) out.sha = input.sha;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Pure projection of a `reviewed_change` scheduled wave onto a single team-task card state.
 * Non-template waves return `null`.
 */
export function deriveTeamTaskProjection(facts: TeamTaskProjectionFacts): TeamTaskProjection | null {
  const receipt = facts.receipt;
  if (!receipt || receipt.template !== "reviewed_change") {
    return null;
  }
  const acceptance = [...(receipt.acceptance ?? [])];
  const make = (
    stage: TeamTaskProjection["stage"],
    next_actor: TeamTaskProjection["next_actor"],
    reason: TeamTaskReasonCode,
    evidence?: { worker_name?: string | null; seq?: number | null; sha?: string | null },
  ): TeamTaskProjection => {
    const ev = evidence ? compactEvidence(evidence) : undefined;
    return {
      template: "reviewed_change",
      acceptance,
      stage,
      next_actor,
      reason,
      ...(ev ? { evidence: ev } : {}),
    };
  };

  const open = facts.openDeliverable;
  const openHasSubmittedOid = Boolean(open && open.state !== "draft" && isFullOid(open.source_oid));

  // 1. Verified merge on target branch without newer unmerged changes.
  const verifiedMerge = facts.latestVerifiedMerge;
  if (
    verifiedMerge &&
    verifiedMerge.evidence_quality === "verified" &&
    isFullOid(verifiedMerge.merge_oid) &&
    (!facts.targetBranch || verifiedMerge.target_ref === facts.targetBranch)
  ) {
    const hasNewerOpenRevision = Boolean(
      openHasSubmittedOid && !oidsEqual(open!.source_oid, verifiedMerge.source_oid),
    );
    const hasWorkspaceUnmergedChange = Boolean(
      facts.authorIsolated &&
        facts.authorGit.exists &&
        (!facts.authorGit.verified ||
          facts.authorGit.dirty !== false ||
          (facts.expectedAuthorBranch && facts.authorGit.branch !== facts.expectedAuthorBranch) ||
          (isFullOid(facts.authorGit.headOid) &&
            !oidsEqual(facts.authorGit.headOid, verifiedMerge.source_oid) &&
            !facts.repoContainsHead)),
    );
    const hasPendingAuthorWork = Boolean(
      facts.authorRunning ||
        facts.authorQueued ||
        facts.authorPendingDispatch?.status === "uncertain" ||
        (facts.unresolvedWriteRecovery && facts.unresolvedWriteRecovery.resolved_seq === null),
    );
    if (!hasNewerOpenRevision && !hasWorkspaceUnmergedChange && !hasPendingAuthorWork) {
      return make("merged", null, "merge_verified", {
        worker_name: facts.authorName,
        seq: verifiedMerge.board_seq,
        sha: verifiedMerge.merge_oid,
      });
    }
  }

  // 2. Preparing or failed preparation.
  if (receipt.status === "preparing") {
    return facts.preparationOwnerAlive
      ? make("assigned", null, "preparing")
      : make("needs_attention", "user", "preparation_interrupted");
  }
  if (receipt.status === "failed") {
    return make(
      "needs_attention",
      "user",
      receipt.interrupted ? "preparation_interrupted" : "preparation_failed",
    );
  }

  // 3. Unresolved uncertain write dispatch or persisted restart recovery.
  if (
    facts.authorPendingDispatch?.status === "uncertain" ||
    (facts.unresolvedWriteRecovery && facts.unresolvedWriteRecovery.resolved_seq === null)
  ) {
    return make("needs_attention", "user", "write_outcome_unknown", {
      worker_name: facts.authorName,
      seq:
        facts.unresolvedWriteRecovery?.recovery_seq ??
        facts.unresolvedWriteRecovery?.trigger_seq ??
        facts.authorPendingDispatch?.trigger_seq ??
        null,
    });
  }

  if (facts.repeatedFindingPause) {
    return make("needs_attention", "coordinator", "repeated_finding", {
      worker_name: facts.authorName,
      seq: facts.repeatedFindingPause.seq,
      sha: facts.repeatedFindingPause.sha,
    });
  }

  // 4. Five consecutive applied formal review fails circuit breaker.
  if (facts.consecutiveFormalFails >= 5) {
    return make("needs_attention", "user", "review_retry_limit", {
      worker_name: facts.authorName,
      seq: facts.latestAppliedFailSeq,
      sha: open?.source_oid ?? null,
    });
  }

  // Live aligned review check used both to distinguish retry-in-progress from stale [blocked] and for step 7.
  const alignedActiveIntent = Boolean(
    openHasSubmittedOid &&
      facts.activeReviewLive &&
      facts.reviewSlot?.active_intent &&
      slotMatchesDeliverable(facts.reviewSlot.active_intent, open),
  );
  const alignedPendingTarget = Boolean(
    openHasSubmittedOid &&
      facts.pendingReviewTargetValid &&
      facts.reviewSlot?.pending_target &&
      slotMatchesDeliverable(facts.reviewSlot.pending_target, open),
  );
  const hasAlignedLiveReview = alignedActiveIntent || alignedPendingTarget;

  // 5. Formal review [blocked], unavailable required seats, or unverified git state.
  const block = facts.formalReviewBlockActive;
  if (
    block &&
    openHasSubmittedOid &&
    slotMatchesDeliverable(block, open) &&
    !hasAlignedLiveReview &&
    !facts.hasNewerAppliedVerdictAfterBlock
  ) {
    if (facts.reviewEvidenceMissing) return make("needs_attention","coordinator","task_evidence_missing",{worker_name:block.reviewer_name,seq:block.board_seq,sha:block.source_oid});
    const isSameShaRereview = block.had_effective_pass || Boolean(facts.effectivePass);
    return make(
      "needs_attention",
      "user",
      isSameShaRereview ? "same_sha_rereview_blocked" : "review_blocked",
      {
        worker_name: block.reviewer_name || facts.reviewerName,
        seq: block.board_seq,
        sha: block.source_oid,
      },
    );
  }

  if (facts.swarmStatus === "active" && facts.authorEvidenceMissing && !facts.authorRunning && !facts.authorQueued && !hasAlignedLiveReview)
    return make("needs_attention","coordinator","task_evidence_missing",{worker_name:facts.authorName,seq:facts.authorLatestTurnTriggerSeq});

  if (facts.swarmStatus === "active" && (!facts.authorSeatAvailable || !facts.reviewerSeatAvailable)) {
    return make("needs_attention", "user", "seat_unavailable", {
      worker_name: !facts.authorSeatAvailable ? facts.authorName : facts.reviewerName,
    });
  }

  if (facts.swarmStatus === "active" && facts.authorIsolated && !facts.authorGit.verified) {
    return make("needs_attention", "user", "git_unverified", {
      worker_name: facts.authorName,
    });
  }

  // 6. Author idle with dirty worktree, wrong branch, stale submission, or [done] without commit.
  const cleanMatchingHead = Boolean(
    facts.authorGit.verified &&
      facts.authorGit.dirty === false &&
      (!facts.expectedAuthorBranch || facts.authorGit.branch === facts.expectedAuthorBranch) &&
      isFullOid(facts.authorGit.headOid),
  );
  if (facts.swarmStatus === "active" && !facts.authorRunning && facts.authorGit.verified) {
    if (facts.authorGit.dirty) {
      return make("needs_attention", "user", "dirty_worktree", {
        worker_name: facts.authorName,
        sha: facts.authorGit.headOid,
      });
    }
    if (facts.expectedAuthorBranch && facts.authorGit.branch !== facts.expectedAuthorBranch) {
      return make("needs_attention", "user", "wrong_branch", {
        worker_name: facts.authorName,
        sha: facts.authorGit.headOid,
      });
    }
    if (openHasSubmittedOid) {
      const headDiffersFromOpen =
        !isFullOid(facts.authorGit.headOid) || !oidsEqual(open!.source_oid, facts.authorGit.headOid);
      const passDiffersFromHead = Boolean(
        open!.state === "approved" &&
          facts.effectivePass &&
          !oidsEqual(facts.effectivePass.reviewedOid, facts.authorGit.headOid),
      );
      if (headDiffersFromOpen || facts.repoContainsHead || passDiffersFromHead) {
        return make("needs_attention", "user", "stale_submission", {
          worker_name: facts.authorName,
          seq: open!.submit_seq,
          sha: facts.authorGit.headOid ?? open!.source_oid,
        });
      }
    } else if (!facts.authorQueued && facts.authorClaimedDoneOrCompletedWithoutCommit) {
      return make("needs_attention", "user", "no_submitted_commit", {
        worker_name: facts.authorName,
        seq: facts.latestAuthorNoCommitSeq,
        sha: facts.authorGit.headOid,
      });
    }
  }

  const cleanAlignedSubmission = Boolean(
    cleanMatchingHead &&
      openHasSubmittedOid &&
      oidsEqual(open!.source_oid, facts.authorGit.headOid) &&
      !facts.repoContainsHead,
  );

  // 7. Reviewing (active intent or promotable pending target aligned to clean deliverable).
  if (facts.swarmStatus === "active" && cleanAlignedSubmission && hasAlignedLiveReview) {
    const activePhaseRunning = alignedActiveIntent && (
      facts.activeReviewPhase
        ? facts.activeReviewPhase === "running"
        : facts.reviewSlot?.active_intent?.status === "running"
    );
    if (activePhaseRunning) {
      return make("reviewing", "reviewer", "review_running", {
        worker_name: facts.reviewSlot!.active_intent!.reviewer_name,
        seq: facts.reviewSlot!.active_intent!.trigger_seq,
        sha: open!.source_oid,
      });
    }
    return make("reviewing", "reviewer", "review_queued", {
      worker_name: alignedActiveIntent
        ? facts.reviewSlot?.active_intent?.reviewer_name
        : facts.reviewSlot?.pending_target?.requested_reviewer_name ?? facts.reviewerName,
      seq: alignedActiveIntent
        ? facts.reviewSlot?.active_intent?.trigger_seq
        : facts.reviewSlot?.pending_target?.trigger_seq,
      sha: open!.source_oid,
    });
  }

  // 8. Reviewed (applied independent strict-readonly [review_pass] matching full HEAD SHA).
  if (
    facts.swarmStatus === "active" &&
    cleanAlignedSubmission &&
    facts.effectivePass &&
    oidsEqual(facts.effectivePass.reviewedOid, facts.authorGit.headOid)
  ) {
    return make("reviewed", "user", "review_passed", {
      worker_name: facts.effectivePass.reviewerName ?? facts.reviewerName,
      seq: facts.effectivePass.seq,
      sha: facts.authorGit.headOid,
    });
  }

  // 9. Revising after applied formal fail or implementing initial write turn.
  if (facts.swarmStatus === "active" && facts.hasAppliedFormalFail && (facts.authorRunning || facts.authorQueued)) {
    return make("revising", "author", "changes_requested", {
      worker_name: facts.authorName,
      seq: facts.latestAppliedFailSeq,
      sha: open?.source_oid ?? facts.authorGit.headOid,
    });
  }
  if (facts.swarmStatus === "active" && facts.authorRunning) {
    return make("implementing", "author", "author_running", {
      worker_name: facts.authorName,
      seq: facts.authorLatestTurnTriggerSeq,
    });
  }

  // 10. Assigned (queued initial turn) or terminal / attention fallbacks.
  if (facts.swarmStatus === "active" && facts.authorQueued) {
    return make("assigned", "author", "author_queued", {
      worker_name: facts.authorName,
      seq: facts.authorPendingDispatch?.trigger_seq ?? null,
    });
  }

  if (facts.swarmStatus !== "active") {
    return make("needs_attention", "user", "closed_without_delivery", {
      worker_name: facts.authorName,
      sha: open?.source_oid ?? facts.authorGit.headOid,
    });
  }

  if (cleanAlignedSubmission) {
    return make("needs_attention", "user", "review_not_scheduled", {
      worker_name: facts.reviewerName ?? facts.authorName,
      seq: open!.submit_seq,
      sha: open!.source_oid,
    });
  }

  return make("needs_attention", "user", "author_retry_required", {
    worker_name: facts.authorName,
    seq: facts.latestAuthorIssueSeq ?? facts.latestAppliedFailSeq,
    sha: open?.source_oid ?? facts.authorGit.headOid,
  });
}

// Compare a common workload only. This is neither a credit balance nor a billing estimate for the task.
export function referenceCost(backend: ScheduledStaffProfile["backend"], model: string | null): number | null {
  const rate = resolveReferencePriceRate(backend, model, false);
  return rate ? (rate.inputPerMillion * 8 + rate.outputPerMillion * 2) / 1000 : null;
}

function effortTier(effort: string | null) {
  switch (effort?.toLowerCase()) {
    case "ultra": case "max": return 4;
    case "xhigh": return 3;
    case "high": return 2;
    case "medium": return 1;
    default: return 0;
  }
}

function slotRankForSeat(seat: ScheduledStaffProfile, slots: readonly TeamFlowSlotRef[]): number {
  const idx = slots.findIndex((slot) =>
    matchesTeamFlowSlot(
      {
        staff_id: seat.staff_id,
        backend: seat.backend,
        company_id: seat.company_id,
        model: seat.model,
        effort: seat.effort,
      },
      slot,
    ),
  );
  return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
}

export function rankScheduledStaff(strategy: EffectiveStrategy, list: readonly ScheduledStaffProfile[], slots: readonly TeamFlowSlotRef[] = []) {
  const metrics = (s: ScheduledStaffProfile): number[] => {
    const cost = s.reference_usd ?? Number.MAX_VALUE;
    if (strategy === "economy") return [cost, s.running_turns, s.route_priority];
    if (strategy === "rigorous") return [-effortTier(s.effort), s.route_priority, s.running_turns, cost];
    return [s.running_turns, s.route_priority, cost];
  };
  return [...list].sort((a, b) => {
    if (slots.length > 0) {
      const ra = slotRankForSeat(a, slots);
      const rb = slotRankForSeat(b, slots);
      if (ra !== rb) return ra - rb;
    }
    const left = metrics(a), right = metrics(b);
    for (let i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) return left[i]! - right[i]!;
    }
    return a.staff_id < b.staff_id ? -1 : a.staff_id > b.staff_id ? 1 : 0;
  });
}

export function selectScheduledStaff(
  request: StaffScheduleRequest,
  profiles: ScheduledStaffProfile[],
  independent: (reviewer: ScheduledStaffProfile, author: ScheduledStaffProfile) => boolean,
  excluded: StaffSchedulePlan["excluded"],
  teamFlow?: TeamFlowProfile | null,
): StaffSchedulePlan {
  const strategy: EffectiveStrategy = request.risk === "high" || request.strategy === "rigorous" ? "rigorous"
    : request.strategy === "economy" || request.risk === "low" ? "economy" : "balanced";
  const flowConfig = teamFlow?.enabled ? teamFlow.modes[strategy] : null;
  const reasons = [strategy === "rigorous" ? "Prefer registered higher effort, then policy route and current load; effort is a hint, not measured quality."
    : strategy === "economy" ? "Prefer lower known reference cost, then current load and route; unknown costs are not zero."
    : "Prefer seats with fewer running turns, then policy route and lower known reference cost."];
  if (flowConfig) reasons.push("Apply enabled Team Flow tier priority before cost/load tie-breakers.");
  if (request.risk === "high" && request.strategy !== "rigorous") reasons.push("High risk selects rigorous routing.");
  const plan: StaffSchedulePlan = { strategy: request.strategy, effective_strategy: strategy, task: request.task,
    risk: request.risk, primary: null, reviewer: null, reasons, excluded };

  if (request.task === "read") {
    const orderedRead = rankScheduledStaff(strategy, profiles, flowConfig?.review_slots);
    plan.primary = orderedRead.find((seat) => seat.role === "researcher" || seat.role === "verifier") ?? null;
    reasons.push(plan.primary ? "One strict readonly seat; no write or merge." : "No eligible strict readonly employee.");
    return plan;
  }

  const orderedWriters = rankScheduledStaff(strategy, profiles, flowConfig?.execute_slots);
  const reviewers = rankScheduledStaff(strategy, profiles, flowConfig?.review_slots).filter((seat) => seat.role === "verifier");
  const pairs: Array<{ author: ScheduledStaffProfile; reviewer: ScheduledStaffProfile; cost: number; execRank: number; revRank: number }> = [];
  for (const author of orderedWriters.filter((seat) => seat.role === "author" || seat.role === "worker")) {
    const reviewer = reviewers.find((seat) => independent(seat, author));
    if (reviewer) {
      pairs.push({
        author,
        reviewer,
        cost: author.reference_usd == null || reviewer.reference_usd == null
          ? Number.MAX_VALUE : author.reference_usd + reviewer.reference_usd,
        execRank: flowConfig ? slotRankForSeat(author, flowConfig.execute_slots) : Number.MAX_SAFE_INTEGER,
        revRank: flowConfig ? slotRankForSeat(reviewer, flowConfig.review_slots) : Number.MAX_SAFE_INTEGER,
      });
    } else plan.excluded.push({ staff_id: author.staff_id, reason: "No eligible independent verifier for this writer." });
  }
  if (flowConfig) {
    pairs.sort((a, b) => {
      if (a.execRank !== b.execRank) return a.execRank - b.execRank;
      if (a.revRank !== b.revRank) return a.revRank - b.revRank;
      if (strategy === "economy") return a.cost - b.cost;
      if (strategy === "balanced") {
        return (a.author.running_turns + a.reviewer.running_turns) - (b.author.running_turns + b.reviewer.running_turns);
      }
      return 0;
    });
  } else {
    if (strategy === "economy") pairs.sort((a, b) => a.cost - b.cost);
    if (strategy === "balanced") pairs.sort((a, b) =>
      (a.author.running_turns + a.reviewer.running_turns) - (b.author.running_turns + b.reviewer.running_turns));
  }
  if (pairs[0]) {
    plan.primary = pairs[0].author;
    plan.reviewer = pairs[0].reviewer;
    if (strategy === "economy") reasons.push("Compare the writer and verifier's combined reference cost when both rates are known.");
    if (strategy === "balanced") reasons.push("Compare the writer and verifier's combined active turns.");
    reasons.push("One isolated writer plus one independent strict readonly verifier; review waits for a submitted Git revision.");
    return plan;
  }
  reasons.push("No complete writer / independent verifier pair. No work will start.");
  return plan;
}
