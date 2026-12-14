import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TeamTaskNextActor, TeamTaskProjection, TeamTaskReasonCode, TeamTaskStage } from "../src/shared/types.js";
import type { BoardMessage, ConversationArchiveSummary, CustomAgentSummary, DashboardSnapshot, RegisteredCompanyView, ResolvedDispatchIdentity, SessionTurnUsageItem, StaffRosterMember, ToolApprovalSummary, TurnRecord, WorkerDeliverableSummary, WorkerDetailPayload, WorkerEvent, WorkerState, WorkerSummary, WorkspaceDiffResult } from "../src/shared/types.js";
import { EAST_ASIAN_AVATAR_IDS, STAFF_AVATAR_IDS, STUDIO_CLASSIC_AVATAR_IDS } from "../src/shared/avatars.js";
import { STUDIO_AVATAR_URIS, STUDIO_DESK_GIFS, STUDIO_DESK_STATIC_URIS } from "../src/ui/assets_studio.generated.js";
import { EAST_ASIAN_AVATAR_URIS } from "../src/ui/avatars_east_asian.js";
import { backendColor, renderEmployeeAvatarSvg, renderMiniOfficeSvg, renderVendorBuildingSvg } from "../src/ui/avatars_3d.js";
import { getPreferences, hydratePreferences, t } from "../src/ui/i18n.js";
import { renderFlowTimeline } from "../src/ui/flow_timeline.js";
import {
  buildCompanyUpdateConfig,
  buildCustomAgentPatch,
  customAgentIdFromSlug,
  renderAgyCompanyImport,
  renderAdvancedRulesModal,
  renderCampusLensDock,
  renderCompanyRegistry,
  renderCustomAgentEditorModal,
  renderCustomAgentPanel,
  renderGlobalCompanies,
  renderGlobalHistory,
  renderGlobalPreferences,
  renderGlobalStaff,
  renderStaffEditorModal,
  renderTeamCards,
} from "../src/ui/views_global.js";
import {
  applyHostDisplayMode,
  boardSenderLabel,
  canRespondApproval,
  clearFocusQueueIfSwarmChanged,
  confirmFullscreenRequest,
  drainQueuedFocus,
  getChatEventsForTurn,
  inlineApprovalFocusWorker,
  isWorkbenchExpansionAuthorized,
  renderBlackboardPanel,
  renderCompanyOverview,
  renderDeliverablesPanel,
  renderEmployeeDetail,
  renderInlineApprovalBadge,
  renderOkrPanel,
  renderPendingApprovalCards,
  renderSessionPeople,
  renderTeamSummaryPreview,
  renderTeamSwitcher,
  runApprovalFocus,
  shouldAcceptHostFullscreen,
  shouldPaintBeforeDetail,
  type EmployeeDetailState,
  type HostFullscreenState,
  type InlineFocusState,
} from "../src/ui/views_session.js";
import {
  actorDisplayName,
  blackboardTagTone,
  buildFinishSwarmPayload,
  buildLifecycleActionRequest,
  buildMentionLabelMap,
  buildSwarmRiskSummary,
  dashboardTarget,
  deriveOkrTree,
  deriveSwarmPlan,
  duplicateWorkerDisplayNames,
  filterAndSortConversationArchives,
  filterWorkersByStatus,
  filterWorkersForReviewTab,
  formatShortRepoLabels,
  getLatestBlackboardSignal,
  graphEdgeKindLabel,
  groupBlackboard,
  isBoardRiskResolved,
  isWorkerTaskDone,
  isWorkerTodo,
  workerDisplayName,
  normalizeReviewTab,
  normalizeTab,
  normalizeWorkbenchFilter,
  parseFinishBlockedItems,
  pickDefaultReviewWave,
  policyLayerBadgeClass,
  policyLayerLabel,
  policyLayerShortLabel,
  projectBlackboard,
  projectDeliverables,
  projectTeamTaskCard,
  teamTaskRenderDigest,
  summarizeDeliveryProgress,
  readSessionHints,
  reconcileDraftAfterSave,
  workerLifecycleBadge,
  workbenchRiskDigest,
  workerSeatFinished,
} from "../src/ui/swarm_view_model.js";

import {
  DEFAULT_CHAT_CACHE_LIMITS,
  MAX_CHAT_CACHE_BYTES,
  MAX_LIVE_TURN_EVENTS,
  MAX_PENDING_CATCHUP_RETRIES,
  POLL_ACTIVE_IDLE_MS,
  POLL_ACTIVE_WORKING_MS,
  POLL_GLOBAL_MS,
  POLL_INTERACTION_DEFER_MS,
  POLL_NO_SWARM_MS,
  POLL_TERMINAL_REOPENABLE_MS,
  applyChatEventBatch,
  clearChatEventCache,
  clipEventToByteBudget,
  compactDiffDigest,
  computeWorkerDetailKey,
  createPollScheduler,
  estimateEventBytes,
  executeBoundedTurnCatchUp,
  executeChatEventsLoad,
  executeTraceEventsNextPage,
  nextPollDelay,
  planDetailPostSyncCatchUp,
  planPostFullLoadCatchUp,
  planWorkerDetailSync,
  reconcilePostDetailTurnEvents,
  recordPendingDetailRetry,
  resumeSchedulerAfterTransition,
  seedChatEventPage,
  syncHiddenAwareViewportObserver,
  type ChatEventPageEntry,
  type PendingCatchUp,
  type PendingDetailRetry,
  type PollSchedulerTimers,
  type TracePageStateLike,
  type TurnCatchUpController,
} from "../src/ui/polling.js";
import {
  bootInlineUiForTest,
  classifyInlineToolInput,
  classifyInlineToolResult,
  disposeInlineUiForTest,
  getInlineUiTestState,
  shouldAutoHydrateOnConnect,
} from "../src/ui/inline.js";

function makeWorker(overrides: Partial<WorkerSummary> & { name: string }): WorkerSummary {
  return {
    id: `wk-${overrides.name}`,
    swarm_id: "sw-test",
    role: overrides.role ?? "author",
    capability: overrides.capability ?? "author",
    backend: overrides.backend ?? "codex",
    model: overrides.model ?? "gpt-6.2-sol",
    effort: overrides.effort ?? "high",
    state: overrides.state ?? "waiting",
    workspace_mode: overrides.workspace_mode ?? "share",
    workspace_path: "/tmp/repo",
    worktree_branch: overrides.worktree_branch ?? null,
    session_id: null,
    needs_handoff: 0,
    auto_fallback: 1,
    review_of: overrides.review_of ?? null,
    channels_json: JSON.stringify(overrides.channels ?? ["main"]),
    last_read_seq: 0,
    last_post_seq: 0,
    last_error: null,
    created_at: 1000,
    updated_at: 1000,
    channels: overrides.channels ?? ["main"],
    latest_turn: overrides.latest_turn ?? null,
    latest_event: overrides.latest_event ?? null,
    usage: overrides.usage ?? {
      key: overrides.name,
      turns: 1,
      input_tokens: 100,
      output_tokens: 50,
      reasoning_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 150,
      cost_usd: 0.001,
      duration_ms: 1200,
      tool_calls_count: 1,
      exact_turns: 1,
      hook_turns: 0,
      estimated_turns: 0,
    },
    ...overrides,
  };
}

function makeTurn(overrides: Partial<TurnRecord> & { id: string }): TurnRecord {
  return {
    id: overrides.id,
    swarm_id: overrides.swarm_id ?? "sw-test",
    worker_name: overrides.worker_name ?? "auditor-1",
    backend: overrides.backend ?? "codex",
    model: overrides.model ?? null,
    mode: overrides.mode ?? "write",
    trigger_seq: overrides.trigger_seq ?? null,
    prompt_preview: overrides.prompt_preview ?? "task",
    status: overrides.status ?? "running",
    error_kind: overrides.error_kind ?? "none",
    error_message: overrides.error_message ?? null,
    output_text: overrides.output_text ?? null,
    structured_json: overrides.structured_json ?? null,
    session_id_used: overrides.session_id_used ?? null,
    session_id_returned: overrides.session_id_returned ?? null,
    duration_ms: overrides.duration_ms ?? null,
    tool_calls_count: overrides.tool_calls_count ?? 0,
    started_at: overrides.started_at ?? 1000,
    ended_at: overrides.ended_at ?? null,
  };
}

function makeApproval(overrides: Partial<ToolApprovalSummary> & { id: string }): ToolApprovalSummary {
  return {
    id: overrides.id,
    swarm_id: overrides.swarm_id ?? "sw-test",
    worker_name: overrides.worker_name ?? "auditor-1",
    turn_id: overrides.turn_id ?? "turn-1",
    backend: overrides.backend ?? "codebuddy",
    protocol: overrides.protocol ?? "acp",
    mode: overrides.mode ?? "write",
    action_kind: overrides.action_kind ?? "write",
    title: overrides.title ?? "Write file",
    preview: overrides.preview ?? "preview",
    status: overrides.status ?? "pending",
    decision: overrides.decision ?? null,
    decision_source: overrides.decision_source ?? null,
    reason_code: overrides.reason_code ?? null,
    can_allow_once: overrides.can_allow_once ?? true,
    can_reject_once: overrides.can_reject_once ?? true,
    created_at: overrides.created_at ?? 1000,
    expires_at: overrides.expires_at ?? 2000,
    resolved_at: overrides.resolved_at ?? null,
  };
}

function makeDetailState(overrides: Partial<EmployeeDetailState> = {}): EmployeeDetailState {
  return {
    readOnly: false,
    workerDetail: null,
    detailViewMode: "chat",
    selectedTurnId: null,
    turnEvents: [],
    chatEventPages: new Map(),
    traceFilter: "all",
    rawTraceChunks: false,
    expandedKeys: new Set(),
    showPatch: false,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  const now = 1_700_000_000_000;
  return {
    swarm: {
      id: "sw-test",
      title: "v0.4 Parity Swarm",
      repo_root: "/tmp/poly-swarm",
      base_branch: "main",
      status: "active",
      plan_json: null,
      created_at: now,
      updated_at: now,
    },
    swarms: [],
    plan: null,
    channels: [{ id: 1, swarm_id: "sw-test", name: "main", topic: "Main", archived: 0, created_at: now }],
    workers: [
      makeWorker({ name: "auditor-1", role: "author", backend: "codex" }),
      makeWorker({
        name: "verifier",
        role: "verifier",
        backend: "grok",
        review_of: "auditor-1",
        state: "working",
        usage: {
          key: "verifier",
          turns: 0,
          input_tokens: 0,
          output_tokens: 0,
          reasoning_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          total_tokens: 0,
          cost_usd: 0,
          duration_ms: 0,
          tool_calls_count: 0,
          exact_turns: 0,
          hook_turns: 0,
          estimated_turns: 0,
        },
      }),
    ],
    board_tail: [],
    backends: [],
    workflows: [],
    usage_totals: {
      key: "total",
      turns: 1,
      input_tokens: 100,
      output_tokens: 50,
      reasoning_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 150,
      cost_usd: 0.001,
      duration_ms: 1200,
      tool_calls_count: 1,
      exact_turns: 1,
      hook_turns: 0,
      estimated_turns: 0,
    },
    usage_by_backend: [],
    usage_by_worker: [],
    ui_focus: {
      swarm_id: "sw-test",
      worker_name: "auditor-1",
      tab: "detail",
      seq: 1,
      updated_at: now,
      workbench_alive: true,
    },
    effective_defaults: {},
    backend_configs: {},
    generated_at: now,
    ...overrides,
  };
}

function boardMessage(seq: number, tag: BoardMessage["tag"], sender = "auditor-1"): BoardMessage {
  return {
    seq, tag, sender, swarm_id: "sw-test", channel: "main", text: `message ${seq}`,
    mentions_json: "[]", refs_json: "[]", turn_id: null, created_at: 1000 + seq,
  };
}

const reviewedTask: TeamTaskProjection = {
  template: "reviewed_change", acceptance: ["Reproduce and fix the issue"],
  stage: "reviewed", next_actor: "user", reason: "review_passed",
  evidence: { worker_name: "reviewer", seq: 17, sha: "ab".repeat(20) },
};

describe("personal team task", () => {
  it("uses the current wave goal and preserves the next actor and evidence", () => {
    const base = makeSnapshot();
    const snap = { ...base, swarm: { ...base.swarm!, goal: "Fix checkout" }, team_task: reviewedTask };
    const card = projectTeamTaskCard(snap)!;
    assert.equal(card.goal, "Fix checkout");
    assert.equal(card.stage, "reviewed");
    assert.ok(card.template === "reviewed_change");
    assert.equal(card.next_actor, "user");
    assert.equal(card.reason, "review_passed");
    assert.deepEqual(card.acceptance, reviewedTask.acceptance);
    assert.equal(card.evidence?.worker_name, "reviewer");
    assert.equal(card.evidence?.seqLabel, "#17");
    assert.equal(card.evidence?.shortSha, "abababab");
    assert.equal(card.evidence?.sha, reviewedTask.evidence?.sha);
    assert.equal(projectTeamTaskCard({ ...snap, swarm: null }), null);
    assert.equal(projectTeamTaskCard({ ...base, team_task: reviewedTask })?.goal, base.swarm?.title);
    assert.equal(projectTeamTaskCard({ ...snap, team_task: {
      ...reviewedTask, stage: "needs_attention", reason: "write_outcome_unknown",
    } })?.needsAttention, true);
  });

  it("shows ordinary waves without inventing acceptance, handoffs or review outcomes", () => {
    const base = makeSnapshot();
    const seat = makeWorker({ name: "analyst" });
    const ordinary = { ...base, workers: [seat], team_task: null };
    const cardFor = (worker: WorkerSummary) => projectTeamTaskCard({ ...ordinary, workers: [worker] })!;
    const idle = cardFor(seat);
    assert.equal(idle.goal, base.swarm?.title);
    assert.equal(idle.nextText, t("task.unassigned"));
    assert.equal(idle.evidence, undefined);
    assert.deepEqual(idle.acceptance, []);
    const queued = cardFor({ ...seat, pending_dispatch_seq: 0 });
    assert.equal(queued.stage, "queued");
    assert.match(queued.nextText, /@analyst/);
    assert.equal(cardFor({ ...seat, state: "working" }).stage, "running");
    assert.equal(cardFor({ ...seat, state: "working", pending_approval_count: 1 }).stage, "approval");
    assert.equal(cardFor({ ...seat, state: "error", seat_state: "retired" }).stage, "standby");
    const ended = projectTeamTaskCard({ ...ordinary, swarm: { ...base.swarm!, status: "done" } })!;
    assert.equal(ended.stage, "ended");
    assert.equal(ended.nextText, t("task.none"));
    const html = renderDeliverablesPanel({ ...ordinary, workers: [{ ...seat, state: "working", name: "<b>analyst</b>" }] }, true);
    assert.match(html, /&lt;b&gt;analyst&lt;\/b&gt;/);
    assert.ok(!html.includes(t("task.acceptance")) && !html.includes(t("task.evidence")));
  });

  it("invalidates rendering when any displayed task field changes", () => {
    const original = teamTaskRenderDigest(reviewedTask);
    const changes: Partial<TeamTaskProjection>[] = [
      { stage: "revising" }, { next_actor: null }, { reason: "changes_requested" },
      { acceptance: ["A different check"] },
      { evidence: { ...reviewedTask.evidence, worker_name: "next" } },
      { evidence: { ...reviewedTask.evidence, seq: 18 } },
      { evidence: { ...reviewedTask.evidence, sha: "abababab" + "cd".repeat(16) } },
    ];
    for (const change of changes) assert.notEqual(teamTaskRenderDigest({ ...reviewedTask, ...change }), original);
    assert.notEqual(teamTaskRenderDigest(null), original);
    assert.equal(teamTaskRenderDigest({ ...reviewedTask, acceptance: [...reviewedTask.acceptance] }), original);
  });

  it("omits empty acceptance and evidence sections from the delivery panel", () => {
    const snap = makeSnapshot({ team_task: { ...reviewedTask, acceptance: [], evidence: {} } });
    assert.equal(projectTeamTaskCard(snap)?.evidence, undefined);
    const html = renderDeliverablesPanel(snap, true);
    assert.ok(html.includes(t("task.reviewed")));
    assert.equal(html.includes(t("task.acceptance")), false);
    assert.equal(html.includes(t("task.evidence")), false);
  });

  it("escapes task data and retains only evidence navigation in read-only delivery", () => {
    const snippet = "<script>alert(1)</script>";
    const base = makeSnapshot();
    const snap = {
      ...base, swarm: { ...base.swarm!, goal: snippet },
      team_task: {
        ...reviewedTask, acceptance: [snippet], reason: snippet as TeamTaskReasonCode,
        evidence: { ...reviewedTask.evidence, worker_name: snippet },
      },
    };
    const html = renderDeliverablesPanel(snap, true);
    assert.doesNotMatch(html, /<script>/);
    assert.equal(html.split("&lt;script&gt;alert(1)&lt;/script&gt;").length - 1, 4);
    assert.match(html, /data-action="scroll-seq" data-seq="17"[^>]*>#17/);
    assert.match(html, /abababab/);
    assert.doesNotMatch(html, /data-action="[^"]*(merge|discard|retry)/);
  });

  it("has distinct localized copy for every stage, actor and reason", () => {
    const stages = {
      assigned: 1, implementing: 1, reviewing: 1, revising: 1, needs_attention: 1, reviewed: 1, merged: 1,
    } satisfies Record<TeamTaskStage, 1>;
    const actors = { author: 1, reviewer: 1, coordinator: 1, user: 1 } satisfies Record<Exclude<TeamTaskNextActor, null>, 1>;
    const reasons = {
      preparing: 1, preparation_failed: 1, preparation_interrupted: 1, write_outcome_unknown: 1,
      review_retry_limit: 1, repeated_finding: 1, task_evidence_missing: 1, review_blocked: 1, same_sha_rereview_blocked: 1, seat_unavailable: 1,
      git_unverified: 1, dirty_worktree: 1, wrong_branch: 1, stale_submission: 1, no_submitted_commit: 1,
      review_queued: 1, review_running: 1, review_passed: 1, changes_requested: 1, author_running: 1,
      author_queued: 1, review_not_scheduled: 1, author_retry_required: 1, closed_without_delivery: 1,
      merge_verified: 1,
    } satisfies Record<TeamTaskReasonCode, 1>;
    const prefs = getPreferences();
    try {
      for (const [part, keys] of [["stage", stages], ["actor", actors], ["reason", reasons]] as const) {
        for (const value of Object.keys(keys)) {
          const key = `task.${value}`;
          hydratePreferences({ ...prefs, language: "zh-CN" });
          const zh = t(key);
          assert.match(zh, /\p{Script=Han}/u, `${part}: ${key}`);
          hydratePreferences({ ...prefs, language: "en" });
          const en = t(key);
          assert.ok(en.trim() && en !== key && en !== value && en !== zh, key);
        }
      }
    } finally {
      hydratePreferences(prefs);
    }
  });
});
describe("Poly Swarm UI view models", () => {
  it("normalizes legacy tabs separately for the session and global entries", () => {
    assert.equal(normalizeTab("detail"), "detail");
    assert.equal(normalizeTab("graph"), "graph");
    assert.equal(normalizeTab("board"), "board");
    assert.equal(normalizeTab("usage"), "usage");
    assert.equal(normalizeTab("settings"), "detail");
    assert.equal(normalizeTab("overview"), "detail");
    assert.equal(normalizeTab("members"), "detail");
    assert.equal(normalizeTab(undefined), "detail");
    assert.equal(normalizeTab(undefined, "global"), "hr");
    assert.equal(normalizeTab("usage", "global"), "hr");
    assert.equal(normalizeTab("history", "global"), "history");
    assert.equal(normalizeTab("settings", "global"), "settings");

    assert.equal(policyLayerLabel("project"), "项目级 (300)");
    assert.equal(policyLayerShortLabel("session"), "会话");
    assert.equal(policyLayerBadgeClass("global_ui"), "layer-pill-global");
    assert.equal(graphEdgeKindLabel("review_pass"), "审校通过");
    assert.equal(graphEdgeKindLabel("fallback"), "容灾切换");
  });

  it("reconciles unsaved model/effort drafts when only enabled toggle is saved", () => {
    const draft = {
      enabled: false,
      defaultModel: "custom-model-v2",
      defaultEffort: "xhigh",
      customMode: true,
    };
    const afterToggleSave = reconcileDraftAfterSave(
      draft,
      { enabled: false, defaultModel: "old-model", defaultEffort: "high" },
      { enabled: false },
    );
    assert.ok(afterToggleSave);
    assert.equal(afterToggleSave.enabled, false);
    assert.equal(afterToggleSave.defaultModel, "custom-model-v2");
    assert.equal(afterToggleSave.defaultEffort, "xhigh");
    assert.equal(afterToggleSave.customMode, true);

    const afterFullSave = reconcileDraftAfterSave(
      afterToggleSave,
      { enabled: false, defaultModel: "custom-model-v2", defaultEffort: "xhigh" },
      { enabled: false, defaultModel: "custom-model-v2", defaultEffort: "xhigh" },
    );
    assert.equal(afterFullSave, null);
  });

  it("synthesizes plan threads when absent, backfills missing workers, and detects completion", () => {
    const t0 = 1_700_000_000_000;
    const snapNoPlan = makeSnapshot({
      board_tail: [
        {
          seq: 1,
          swarm_id: "sw-test",
          channel: "main",
          sender: "coordinator",
          tag: "brief",
          text: "@auditor-1 Audit engine internals and report gaps",
          mentions_json: '["auditor-1"]',
          refs_json: "[]",
          turn_id: null,
          created_at: t0,
        },
      ],
    });
    assert.equal(isWorkerTaskDone(snapNoPlan.workers[0]!, snapNoPlan.board_tail), false);
    assert.equal(isWorkerTaskDone(snapNoPlan.workers[1]!, snapNoPlan.board_tail), false);

    const derived = deriveSwarmPlan(snapNoPlan);
    assert.equal(derived.isSynthetic, true);
    assert.equal(derived.goal.title, "v0.4 Parity Swarm");
    assert.equal(derived.tasks["auditor-1"], "Audit engine internals and report gaps");
    assert.equal(derived.threads.length, 2);

    const snapWithPartialPlan = makeSnapshot({
      plan: {
        goal: { title: "Explicit Goal", line: "Line" },
        tasks: { "auditor-1": "Explicit task" },
        threads: [{ id: "t1", title: "Thread One", goal: "Goal 1", tasks: ["auditor-1"] }],
      },
    });
    const merged = deriveSwarmPlan(snapWithPartialPlan);
    assert.equal(merged.isSynthetic, false);
    assert.equal(merged.threads.length, 2);
    assert.ok(merged.threads[1]!.tasks.includes("verifier"));
  });

  it("keeps waiting seats idle until ledger evidence and never treats a bare done message as 待验收", () => {
    const plan = {
      goal: { title: "Work", line: "Verify the result" }, tasks: {},
      threads: [{ id: "t1", title: "Delivery", goal: "Record evidence", tasks: ["auditor-1", "verifier"] }],
    };
    const snap = makeSnapshot({ plan, board_tail: [boardMessage(1, "brief", "coordinator")] });
    assert.deepEqual(filterWorkersByStatus(snap.workers, "idle", snap).map((w) => w.name), ["auditor-1"]);
    assert.equal(deriveOkrTree(snap).done, 0);
    snap.board_tail.push(boardMessage(2, "done"));
    assert.deepEqual(filterWorkersByStatus(snap.workers, "todo", snap).map((w) => w.name), ["verifier"]);
    assert.equal(deriveOkrTree(snap).done, 1);
    snap.board_tail.push(boardMessage(3, "blocked"));
    assert.equal(deriveOkrTree(snap).done, 0);
    assert.deepEqual(filterWorkersByStatus(snap.workers, "risk", snap).map((w) => w.name), []);
    snap.board_tail.push({ ...boardMessage(4, "brief", "coordinator"), text: "@auditor-1 a new assignment" });
    assert.deepEqual(filterWorkersByStatus(snap.workers, "idle", snap).map((w) => w.name), ["auditor-1"]);
  });

  it("uses the durable blackboard when present and falls back to recent signals otherwise", () => {
    const snap = makeSnapshot({
      board_tail: [boardMessage(2, "brief"), boardMessage(3, "review_pass"), boardMessage(4, "update"), boardMessage(5, "stall")],
    });
    assert.deepEqual(projectBlackboard(snap).map((m) => m.seq), [5, 3, 2]);
    assert.deepEqual(Object.fromEntries(Object.entries(groupBlackboard(snap)).map(([key, rows]) => [key, rows.map((m) => m.seq)])), {
      risks: [5], results: [3], briefs: [2],
    });
    assert.deepEqual(projectBlackboard({ ...snap, blackboard_messages: [] }), []);
    assert.deepEqual(projectBlackboard({ ...snap, blackboard_messages: [boardMessage(2, "blocked"), boardMessage(1, "done")] }).map((m) => m.seq), [2, 1]);
  });

  it("allows the UI merge only for the clean, independently reviewed HEAD on an active worktree branch", () => {
    const worker = makeWorker({ name: "auditor-1", worktree_branch: "sw/auditor", workspace_mode: "branch" });
    const snap = makeSnapshot({ workers: [worker] });
    const reviewed: WorkerDeliverableSummary = {
      worker_name: worker.name, branch: worker.worktree_branch, target_branch: "main", head_sha: "abc1234",
      dirty: false, dirty_files: [], latest_review: boardMessage(3, "review_pass", "verifier"),
      reviewed_sha: "abc1234", needs_independent_reviewer: false, sha_matches: true, stale: false,
    };
    const project = (patch: Partial<WorkerDeliverableSummary> = {}, options: Partial<DashboardSnapshot> = {}) =>
      projectDeliverables({ ...snap, ...options, deliverables: { [worker.name]: { ...reviewed, ...patch } } })[0]!;
    assert.equal(project().canMerge, true);
    assert.equal(project({ head_sha: "def1234", sha_matches: false, stale: true }).status, "stale");
    for (const patch of [{ dirty: true }, { sha_matches: false }, { needs_independent_reviewer: true }, { target_branch: null }, { branch: "unrelated" }, { latest_review: boardMessage(4, "review_fail", "verifier") }]) {
      assert.equal(project(patch).canMerge, false, JSON.stringify(patch));
    }
    assert.equal(project({}, { read_only_reason: "History" }).canMerge, false);
    assert.equal(project({}, { workers: [{ ...worker, state: "working" }] }).canMerge, false);
    assert.equal(project({ seat_state: "retired" }).canMerge, false);
    const deliveryProgress = (patch: Partial<WorkerDeliverableSummary>) =>
      summarizeDeliveryProgress({ ...snap, deliverables: { [worker.name]: { ...reviewed, ...patch } } });
    assert.equal(deliveryProgress({}).ready.length, 1);
    assert.equal(deliveryProgress({ dirty: true }).blocked, 1);
    assert.equal(deliveryProgress({ lifecycle_state: "merged" }).merged, 1);
    assert.equal(deliveryProgress({ merged_count: 3, latest_review: null, lifecycle_state: "submitted", sha_matches: false }).pending, 1);
  });

  it("escapes office SVG seat names and keeps USD and unpriced turns visible in both languages", () => {
    const name = 'seat" onmouseover="<svg>';
    const snap = makeSnapshot();
    const usage = { ...snap.usage_totals, known_cost_usd: 0.012, priced_turns: 1, unpriced_turns: 2 };
    snap.usage_totals = usage;
    snap.workers = [makeWorker({ name, usage })];
    const svg = renderMiniOfficeSvg(snap.workers);
    assert.ok(svg.includes('data-worker="seat&quot; onmouseover=&quot;&lt;svg&gt;"'));
    assert.ok(!svg.includes(`data-worker="${name}"`));
    const prior = getPreferences();
    try {
      hydratePreferences({ ...prior, language: "zh-CN" });
      assert.match(renderSessionPeople(snap), /订阅制 · 未计价 \(2\)/);
      for (const key of ["switchTeam", "copyHandoff", "teamAttached"] as const) {
        assert.notEqual(t(key), key);
        assert.ok(t(key).length > 0);
      }
      hydratePreferences({ ...prior, language: "en" });
      assert.equal(t("reassign"), "Reassign");
      for (const key of ["switchTeam", "copyHandoff", "teamAttached"] as const) {
        assert.notEqual(t(key), key);
        assert.ok(t(key).length > 0);
      }
      assert.match(renderSessionPeople(snap), /\$0\.0120/);
      assert.match(renderSessionPeople(snap), /Subscription · unpriced \(2\)/);
    } finally {
      hydratePreferences(prior);
    }
  });

  it("enables workbench fallback auto_select without session hints, disables when conversationId exists, reads nested hints, and marks fallback models", () => {
    const targetNoHints = dashboardTarget({
      surface: "workbench",
      swarmId: null,
      teamId: null,
      conversationId: null,
      repoRoot: null,
    });
    assert.equal(targetNoHints.args.surface, "workbench");
    assert.equal(targetNoHints.args.auto_select, true);

    const targetWithChat = dashboardTarget({
      surface: "workbench",
      swarmId: null,
      teamId: null,
      conversationId: "chat-new",
      repoRoot: null,
    });
    assert.equal(targetWithChat.args.surface, "workbench");
    assert.equal(targetWithChat.args.auto_select, false);

    assert.deepEqual(
      readSessionHints({
        "com.google.antigravity/conversationId": "chat-ns",
        host: { workspacePath: "file:///tmp/my-repo" },
      }),
      { conversationId: "chat-ns", repoRoot: "/tmp/my-repo" },
    );

    const prior = getPreferences();
    try {
      hydratePreferences({ ...prior, language: "zh-CN" });
      const snap = makeSnapshot();
      const html = renderGlobalCompanies(snap, {
        selectedVendor: "codex",
        savingBackends: new Set(),
        backendModels: {
          codex: [
            { id: "live-model", label: "Live Model", source: "detected", detected_at: 1000 },
            { id: "static-model", label: "Static Model", source: "fallback", detected_at: null },
          ],
        },
        modelsLoading: false,
        draft: () => ({ enabled: true, defaultModel: "", defaultEffort: "", customMode: false }),
        saved: () => ({ enabled: true }),
        isDirty: () => false,
      });
      assert.ok(html.includes("Static Model · static-model [静态]"));
      assert.equal(html.includes("Live Model · live-model [静态]"), false);
    } finally {
      hydratePreferences(prior);
    }
  });

  it("renders curated editable staff roster cards and recruit/edit modal", () => {
    const prior = getPreferences();
    try {
      hydratePreferences({ ...prior, language: "zh-CN" });
      const curatedRoster: StaffRosterMember[] = [
        { id: "st-aria", name: "Aria", title: "首席架构师", avatar: "aria", backend: "codex", model: "gpt-6.2-sol", effort: "xhigh", role: "author", capability: "architect", bio: "负责系统边界拆分", enabled: true, created_at: 1000, updated_at: 1000 },
        { id: "st-leo", name: "Leo", title: "全栈主力开发", avatar: "leo", backend: "codex", model: "gpt-6.2-sol", effort: "high", role: "author", capability: "author", bio: "主力编码与单测", enabled: true, created_at: 1000, updated_at: 1000 },
        { id: "st-theo", name: "Theo", title: "独立审校官", avatar: "theo", backend: "cursor", model: "grok-4.7-high-fast", role: "verifier", capability: "verifier", bio: "交叉复核源码", enabled: true, created_at: 1000, updated_at: 1000 },
        { id: "st-jules", name: "Jules", title: "前端交互设计师", avatar: "jules", backend: "codebuddy", model: "kimi-k3.1-pro", role: "author", capability: "author", bio: "负责界面与动效", enabled: true, created_at: 1000, updated_at: 1000 },
        { id: "st-mia", name: "Mia", title: "调研情报员", avatar: "mia", backend: "grok", model: "grok-4.7", role: "researcher", capability: "research", bio: "文档资料检索", enabled: true, created_at: 1000, updated_at: 1000 },
      ];
      const snap = makeSnapshot({ staff_roster: curatedRoster });
      const catalog = {
        codex: Array.from({ length: 12 }, (_, idx) => ({
          id: `unlisted-model-${idx}`,
          label: `Unlisted Model ${idx}`,
          source: "detected" as const,
          detected_at: 1000,
        })),
      };
      const staffHtml = renderGlobalStaff(snap, catalog, "all", "", false);
      for (const m of curatedRoster) {
        assert.ok(staffHtml.includes(m.name), `missing curated member ${m.name}`);
      }
      assert.ok(staffHtml.includes('data-action="open-staff-recruit"'));
      assert.ok(staffHtml.includes('data-action="edit-staff-member"'));
      assert.ok(staffHtml.includes('data-action="reset-staff-roster"'));
      assert.equal(staffHtml.includes("Unlisted Model 9"), false);

      const createModal = renderStaffEditorModal({
        draft: {
          mode: "create",
          id: "",
          name: "Nova",
          title: "视频编导",
          avatar: "mia",
          backend: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          role: "author",
          capability: "author",
          identity_id: "impl",
          bio: "分镜合成",
          enabled: true,
        },
        catalog,
        busy: false,
        loadingModels: false,
      });
      assert.ok(createModal.includes("招募员工"));
      assert.ok(createModal.includes('data-action="pick-staff-avatar"'));
      assert.ok(createModal.includes('data-action="save-staff-member"'));
      assert.equal(createModal.includes('data-action="delete-staff-member"'), false);

      const editModal = renderStaffEditorModal({
        draft: {
          mode: "edit",
          id: "st-aria",
          name: "Aria",
          title: "首席架构师",
          avatar: "aria",
          backend: "codex",
          model: "gpt-6.2-sol",
          effort: "xhigh",
          role: "author",
          capability: "architect",
          identity_id: "arch",
          bio: "负责系统边界拆分",
          enabled: true,
        },
        catalog,
        busy: false,
        loadingModels: false,
      });
      assert.ok(editModal.includes('data-action="delete-staff-member" data-staff-id="st-aria"'));
    } finally {
      hydratePreferences(prior);
    }
  });

  it("unifies AGY account projections into the company registry and keeps ordinary AGY companies generic", () => {
    const prior = getPreferences();
    try {
      hydratePreferences({ ...prior, language: "zh-CN" });
      const company = (id: string, name: string, default_model: string) => ({
        id: "agy-" + id, name, default_model, default_effort: "high", enabled: true,
        account_available: true, cooldown_until: null,
      });
      const a = company("a".repeat(24), "主号公司", "model-a");
      const cooldownUntil = Date.now() + 60_000;
      const b = { ...company("b".repeat(24), "副号公司", "model-b"), cooldown_until: cooldownUntil };
      const reg = (id: string, name: string, backend: RegisteredCompanyView["backend"], default_model: string | null): RegisteredCompanyView => ({
        id, backend, name, account_id: null, account_email: null, account_label: null,
        profile_hint: null, has_profile_dir: false, has_env_file: false,
        default_model, default_effort: "high", vendor_family: null, sort_order: 0,
        enabled: true, cooldown_until: null, cooldown_reason: null, status: "ready",
      });
      const regularAgy = reg("agy-regular1", "普通 AGY", "agy", "model-reg");
      const codexCo = reg("codex-co1", "Codex Co", "codex", "gpt-6.2");
      const snap = makeSnapshot({
        agy_companies: [a, b],
        companies: [reg(a.id, a.name, "agy", a.default_model), { ...reg(b.id, b.name, "agy", b.default_model), cooldown_until: cooldownUntil }, regularAgy, codexCo],
        agy_company_usage: [{ ...makeWorker({ name: "fixture" }).usage, key: b.id, turns: 3, total_tokens: 456 }],
      });
      const viewState = {
        selectedVendor: "agy" as const, selectedAgyCompany: b.id, savingBackends: new Set<RegisteredCompanyView["backend"]>(),
        backendModels: { agy: [{ id: "legacy-only", label: "Legacy-only model" }] }, modelsLoading: false,
        agyCompanyModels: { models: [{ id: "b-only", label: "B-only model" }], loading: false, fetchedAt: 1 },
        draft: () => ({ enabled: true, defaultModel: "", defaultEffort: "", customMode: false }),
        saved: () => ({ enabled: true }),
        isDirty: () => false,
      };
      const html = renderGlobalCompanies(snap, viewState);
      assert.match(html, /<div class="tab-scroll-pane campus-page"[^>]*>\s*<div class="campus-layout">[\s\S]*<section class="panel-card company-registry"/);
      assert.equal(html.includes("campus-account-companies"), false, "standalone panorama account strip must be removed");
      assert.ok(html.includes('data-action="select-vendor" data-vendor="agy"'), "built-in default AGY building remains");
      assert.ok(html.includes('data-action="open-agy-company-import"'), "import action moves to unified registry");
      assert.ok(html.includes('data-action="open-company-editor"'));
      assert.ok(html.includes(`data-action="select-agy-company" data-company="${a.id}" aria-pressed="false"`));
      assert.ok(html.includes(`data-action="select-agy-company" data-company="${b.id}" aria-pressed="true"`));
      assert.ok(html.includes(`class="company-registry-card is-selected" data-company-id="${b.id}"`));
      assert.ok(html.includes(`data-action="clear-company-cooldown" data-company="${b.id}"`));
      assert.equal(html.includes(`data-action="select-agy-company" data-company="${regularAgy.id}"`), false, "ordinary AGY company must not get account details button");
      assert.equal(html.includes(`data-action="select-agy-company" data-company="${codexCo.id}"`), false);
      assert.ok(html.includes(`data-action="edit-company" data-company="${regularAgy.id}"`));
      assert.ok(html.includes('data-agy-company-field="model" value="model-b"'));
      assert.ok(html.includes("<strong>456</strong>"));
      assert.ok(html.includes("B-only model"));
      assert.ok(!html.includes("Legacy-only model"));

      const mismatchedRegistry = renderCompanyRegistry({ ...snap, agy_companies: [a, { ...b, enabled: false }] }, "agy");
      const blockedCard = mismatchedRegistry.split(`data-company-id="${b.id}"`)[1]?.split("</article>")[0] ?? "";
      assert.ok(blockedCard.includes("派发停用"));
      assert.ok(blockedCard.includes(`data-action="toggle-company-enabled" data-company="${b.id}" aria-pressed="true"`));

      // Filtered out or vanished AGY account must not leave stale inspector open.
      const filteredOut = renderGlobalCompanies(snap, { ...viewState, companyFilterBackend: "codex" });
      assert.equal(filteredOut.includes('data-agy-company-field="model"'), false);
      const disappeared = renderGlobalCompanies({ ...snap, agy_companies: [a], companies: [reg(a.id, a.name, "agy", a.default_model)] }, viewState);
      assert.equal(disappeared.includes('data-agy-company-field="model"'), false);
      assert.equal(disappeared.includes("company-registry-card is-selected"), false);

      // Empty state still exposes both import and register actions.
      const emptyRegistry = renderCompanyRegistry(makeSnapshot({ companies: [], agy_companies: [] }));
      assert.ok(emptyRegistry.includes('data-action="open-agy-company-import"'));
      assert.ok(emptyRegistry.includes('data-action="open-company-editor"'));

      const editor = renderStaffEditorModal({
        draft: {
          mode: "create", id: "", name: "", title: "", backend: "agy", company_id: b.id, avatar: "aria",
          model: "", effort: "", identity_id: "", bio: "", role: "author", capability: "author", enabled: true,
        },
        catalog: { agy: [{ id: "legacy-only" }] }, busy: false, loadingModels: false, agyCompanies: [a, b],
        agyCompanyModels: { models: [{ id: "b-only" }], loading: false, fetchedAt: 1 },
      });
      assert.ok(editor.includes(`value="${b.id}" selected>副号公司`));
      assert.ok(editor.includes("使用公司默认 · model-b"));
      assert.ok(!editor.includes("staff-edit-agy-account"));
      assert.ok(editor.includes('id="staff-edit-backend"'));
      assert.ok(editor.includes('value="agy" selected'));
      assert.ok(editor.includes('id="staff-edit-company"'));
      assert.ok(editor.includes('value="b-only"'));
      assert.ok(!editor.includes("legacy-only"));
      const modal = renderAgyCompanyImport({
        open: true, loading: false, failed: false, saving: false, companies: [a], picked: new Set(),
        accounts: [{ id: a.id.slice(4), email: "saved@example.invalid" }, { id: b.id.slice(4), email: "new@example.invalid" }],
      });
      assert.ok(modal.includes("new@example.invalid"));
      assert.ok(!modal.includes("saved@example.invalid"));
    } finally {
      hydratePreferences(prior);
    }
  });

  it("formats short disambiguated repo labels, picks max seq signal, and renders conversation-centric project archive views", () => {
    const labels = formatShortRepoLabels([
      "/Volumes/disk/work/poly-swarm",
      "/Volumes/disk/backup/poly-swarm",
      "/Volumes/disk/skills/akb",
    ]);
    assert.equal(labels.get("/Volumes/disk/work/poly-swarm"), "work/poly-swarm");
    assert.equal(labels.get("/Volumes/disk/backup/poly-swarm"), "backup/poly-swarm");
    assert.equal(labels.get("/Volumes/disk/skills/akb"), "akb");

    const latestSig = getLatestBlackboardSignal([
      boardMessage(3, "brief"),
      boardMessage(9, "review_pass"),
      boardMessage(5, "blocked"),
    ]);
    assert.equal(latestSig?.seq, 9);
    assert.equal(blackboardTagTone("review_pass"), "ok");
    assert.equal(blackboardTagTone("blocked"), "risk");
    assert.equal(blackboardTagTone("brief"), "info");

    const now = 1_700_000_000_000;
    const convCur: ConversationArchiveSummary = {
      conversation_id: "conv-111111",
      title: 'Session <script>alert("x")</script>',
      custom_title: null,
      host_title: 'Session <script>alert("x")</script>',
      title_source: "host",
      is_current: true,
      bound_team_id: "tm-1",
      bound_swarm_id: "sw-1",
      repo_roots: ["/tmp/repo-a"],
      primary_repo_root: "/tmp/repo-a",
      team_ids: ["tm-1"],
      wave_count: 2,
      real_wave_count: 1,
      workflow_wave_count: 1,
      worker_count: 3,
      backends: ["codex", "cursor"],
      known_cost_usd: 0.42,
      priced_turns: 1,
      unpriced_turns: 1,
      total_tokens: 1500,
      latest_signal: { seq: 12, tag: "review_pass", sender: "verifier", created_at: now, swarm_id: "sw-1" },
      last_activity_at: now,
      updated_at: now,
      usage: {
        turns: 2,
        tool_calls_count: 14,
        duration_ms: 90_000,
        avg_output_tps: 1.7,
        total_tokens: 1500,
        uncached_input_tokens: 300,
        cache_read_tokens: 1050,
        cache_write_tokens: 0,
        total_input_tokens: 1350,
        output_tokens: 150,
        reasoning_tokens: 0,
        cache_hit_rate: 1050 / 1350,
        known_cost_usd: 0.42,
        estimated_cost_usd: 0.08,
        priced_turns: 1,
        unpriced_turns: 1,
        exact_turns: 2,
        hook_turns: 0,
        estimated_turns: 0,
        by_backend: [
          {
            backend: "codex",
            model: "gpt-6.2-sol",
            turns: 1,
            total_tokens: 1300,
            uncached_input_tokens: 200,
            cache_read_tokens: 1000,
            cache_write_tokens: 0,
            output_tokens: 100,
            reasoning_tokens: 0,
            cache_hit_rate: 1000 / 1200,
            known_cost_usd: 0,
            estimated_cost_usd: 0.08,
            priced_turns: 0,
            unpriced_turns: 1,
            duration_ms: 60_000,
            tool_calls_count: 10,
          },
        ],
      },
      waves: [
        {
          swarm: { id: "sw-wf", title: "Workflow: Check", repo_root: "/tmp/repo-a", base_branch: "main", status: "done", plan_json: null, auto_created_by_workflow: 1, created_at: now, updated_at: now },
          team_id: "tm-1", team_name: "Team 1", team_status: "paused", is_workflow: true, is_manual_assignment: false,
          worker_count: 0, active_worker_count: 0, backends: ["codex"], known_cost_usd: 0, priced_turns: 0, unpriced_turns: 0, total_tokens: 200,
          latest_signal: null, last_activity_at: now,
          usage: {
            turns: 0, tool_calls_count: 0, duration_ms: 0, avg_output_tps: null, total_tokens: 200,
            uncached_input_tokens: 200, cache_read_tokens: 0, cache_write_tokens: 0, total_input_tokens: 200,
            output_tokens: 0, reasoning_tokens: 0, cache_hit_rate: null, known_cost_usd: 0, estimated_cost_usd: 0,
            priced_turns: 0, unpriced_turns: 0, exact_turns: 0, hook_turns: 0, estimated_turns: 0, by_backend: [],
          },
        },
        {
          swarm: { id: "sw-1", title: "Main Wave", repo_root: "/tmp/repo-a", base_branch: "main", status: "active", plan_json: null, auto_created_by_workflow: 0, created_at: now - 1000, updated_at: now - 1000 },
          team_id: "tm-1", team_name: "Team 1", team_status: "active", is_workflow: false, is_manual_assignment: false,
          worker_count: 3, active_worker_count: 2, backends: ["codex", "cursor"], known_cost_usd: 0.42, priced_turns: 1, unpriced_turns: 0, total_tokens: 1300,
          latest_signal: { seq: 12, tag: "review_pass", sender: "verifier", created_at: now }, last_activity_at: now - 1000,
          usage: {
            turns: 1, tool_calls_count: 10, duration_ms: 60_000, avg_output_tps: 1.7, total_tokens: 1300,
            uncached_input_tokens: 200, cache_read_tokens: 1000, cache_write_tokens: 0, total_input_tokens: 1200,
            output_tokens: 100, reasoning_tokens: 0, cache_hit_rate: 1000 / 1200, known_cost_usd: 0.42, estimated_cost_usd: 0,
            priced_turns: 1, unpriced_turns: 0, exact_turns: 1, hook_turns: 0, estimated_turns: 0, by_backend: [],
          },
        },
      ],
    };
    const convOther: ConversationArchiveSummary = {
      ...convCur,
      conversation_id: "conv-222222",
      title: null,
      host_title: null,
      title_source: "none",
      is_current: false,
      bound_team_id: "tm-2",
      bound_swarm_id: "sw-2",
      repo_roots: ["/tmp/repo-b"],
      primary_repo_root: "/tmp/repo-b",
      team_ids: ["tm-2"],
      wave_count: 1,
      priced_turns: 0,
      known_cost_usd: 0,
      latest_signal: null,
      last_activity_at: now - 5000,
      usage: { ...convCur.usage, priced_turns: 0, known_cost_usd: 0, estimated_cost_usd: 0.12 },
      waves: [{ ...convCur.waves[1]!, swarm: { ...convCur.waves[1]!.swarm, id: "sw-2", title: "", repo_root: "/tmp/repo-b" } }],
    };

    assert.equal(pickDefaultReviewWave(convCur.waves)?.swarm.id, "sw-1");
    assert.equal(filterAndSortConversationArchives([convCur, convOther], { query: "repo-b", repo: "all", sort: "recent" }).length, 1);

    const prior = getPreferences();
    try {
      hydratePreferences({ ...prior, language: "zh-CN" });
      const snap = makeSnapshot({
        conversation_archives: {
          sessions: [convCur, convOther],
          unassigned_waves: [{ ...convOther.waves[0]!, swarm: { ...convOther.waves[0]!.swarm, id: "sw-old", title: "Old Call" } }],
          total_sessions: 2,
          total_unassigned: 1,
        },
      });
      const baseState = {
        query: "", repoFilter: "all", sort: "recent" as const, viewMode: "cards" as const,
        selectedConvId: null, unassignedOpen: true, renamingConvId: null,
        busy: false, canSendMessage: false, canBackToSession: false,
        currentConversationId: "conv-111111", currentTeamId: "tm-1",
      };
      const listHtml = renderGlobalHistory(snap, baseState);
      assert.ok(listHtml.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"));
      assert.equal(listHtml.includes("<script>alert"), false);
      assert.ok(listHtml.includes("本窗口"));
      assert.ok(listHtml.includes("未命名会话 · conv-222"));
      assert.ok(listHtml.includes("缓存命中 78%"));
      assert.ok(listHtml.includes("未归属的历史调用"));
      assert.ok(listHtml.includes("Old Call"));
      assert.ok(listHtml.includes("#12 · 审校通过"));

      const detailGlobalHtml = renderGlobalHistory(snap, { ...baseState, selectedConvId: "conv-222222" });
      assert.ok(detailGlobalHtml.includes('data-action="copy-conv-id"'));
      assert.equal(detailGlobalHtml.includes('data-action="insert-conv-link"'), false);

      const detailAuxHtml = renderGlobalHistory(snap, { ...baseState, selectedConvId: "conv-222222", canSendMessage: true });
      assert.ok(detailAuxHtml.includes('data-action="insert-conv-link"'));

      const detailCurrentHtml = renderGlobalHistory(snap, { ...baseState, selectedConvId: "conv-111111", canBackToSession: true });
      assert.ok(detailCurrentHtml.includes('data-action="back-session"'));
      assert.ok(detailCurrentHtml.includes("Token 用量（外包团队）"));
      assert.ok(detailCurrentHtml.includes("缓存命中"));
      assert.ok(detailCurrentHtml.includes("未缓存输入"));
      assert.ok(detailCurrentHtml.includes("缓存读取"));
      assert.ok(detailCurrentHtml.includes("订阅参考估算"));
      assert.ok(detailCurrentHtml.includes("执行统计"));
      assert.ok(detailCurrentHtml.includes("gpt-6.2-sol"));

      const cardsHtml = renderTeamCards([
        {
          team: { id: "tm-1", name: "T1", goal: null, repo_root: "/tmp/repo-a", status: "active", active_swarm_id: "sw-1", created_at: now, updated_at: now },
          waves: [convCur.waves[1]!.swarm],
          wave_count: 1,
          bound_conversations: 1,
          is_bound_to_current: true,
          latest_blackboard: [boardMessage(2, "brief"), boardMessage(8, "done")],
          worker_count: 2,
          active_worker_count: 1,
          backends: ["codex"],
          known_cost_usd: 0,
          priced_turns: 0,
          unpriced_turns: 1,
          total_tokens: 500,
        },
      ], { density: "rail", intent: "attach" });
      assert.ok(cardsHtml.includes("is-rail"));
      assert.ok(cardsHtml.includes("启用"));
      assert.equal(cardsHtml.includes(">—<"), false);
    } finally {
      hydratePreferences(prior);
    }
  });

  it("separates the current team from its waves and keeps history read-only", () => {
    const base = makeSnapshot();
    const first = { ...base.swarm!, id: "first", title: "Initial repair", wave_index: 1, status: "done" as const };
    const current = { ...base.swarm!, id: "current", title: "Wave 3: Production validation", wave_index: 6 };
    const team = { id: "tm-proof", name: first.title, goal: null, repo_root: "/tmp/agent-knowledge-base",
      status: "active" as const, active_swarm_id: current.id, created_at: 1, updated_at: 1 };
    const counts = { active_worker_count: 0, backends: [], known_cost_usd: 0, priced_turns: 0, unpriced_turns: 0, total_tokens: 0 };
    const snap = makeSnapshot({ team, swarm: current, team_waves: [current, first], swarm_summaries: {
      [current.id]: { ...counts, worker_count: 2 },
      [first.id]: { ...counts, worker_count: 30 },
    } });
    const prior = getPreferences();
    try {
      hydratePreferences({ ...prior, language: "zh-CN" });
      const switcher = renderTeamSwitcher(snap, team.id, false);
      assert.match(switcher, /agent-knowledge-base.*第 6 轮/);
      assert.doesNotMatch(switcher, /Wave 3:/);
      const live = renderTeamSummaryPreview(snap, { history: false, canManage: true, busy: false });
      assert.match(live, /本轮 <b>2<\/b> 席/);
      assert.match(live, /历史累计 <b>32<\/b> 席次/);
      assert.match(live, /data-action="open-history-swarm" data-swarm-id="first" data-team-id="tm-proof"/);
      assert.doesNotMatch(live, /data-action="open-history-swarm" data-swarm-id="current"/);
      assert.match(live, /id="team-new-wave-form" data-team-id="tm-proof"/);
      assert.match(live, /id="team-rename-form" data-team-id="tm-proof"/);
      const history = renderTeamSummaryPreview({ ...snap, swarm: first }, { history: true, canManage: false, busy: false });
      assert.match(history, /正在回看/);
      assert.doesNotMatch(history, /team-new-wave-form|team-rename-form|data-action="attach-team"/);
      assert.match(renderTeamSwitcher({ ...snap, team: { ...team, name: "AKB Platform" } }, team.id, false), /AKB Platform/);
    } finally {
      hydratePreferences(prior);
    }
  });

  it("renders per-wave and per-turn consumption in session people and per-model breakdowns in vendor campus", () => {
    const now = 1_700_000_000_000;
    const prior = getPreferences();
    try {
      hydratePreferences({ ...prior, language: "zh-CN" });
      const snap = makeSnapshot({
        session_usage_breakdown: {
          turns: 2,
          tool_calls_count: 9,
          duration_ms: 45_000,
          avg_output_tps: 12.4,
          total_tokens: 18_500,
          uncached_input_tokens: 2_500,
          cache_read_tokens: 15_000,
          cache_write_tokens: 200,
          total_input_tokens: 17_700,
          output_tokens: 700,
          reasoning_tokens: 100,
          cache_hit_rate: 15_000 / 17_700,
          known_cost_usd: 0.042,
          estimated_cost_usd: 0.015,
          priced_turns: 1,
          unpriced_turns: 1,
          exact_turns: 2,
          hook_turns: 0,
          estimated_turns: 0,
          by_backend: [
            {
              backend: "codex",
              model: "gpt-6.2-sol",
              turns: 1,
              total_tokens: 10_000,
              uncached_input_tokens: 1_500,
              cache_read_tokens: 8_000,
              cache_write_tokens: 0,
              output_tokens: 500,
              reasoning_tokens: 0,
              cache_hit_rate: 8_000 / 9_500,
              known_cost_usd: 0,
              estimated_cost_usd: 0.015,
              priced_turns: 0,
              unpriced_turns: 1,
              duration_ms: 30_000,
              tool_calls_count: 6,
            },
          ],
        },
        session_usage_by_worker: {
          "auditor-1": {
            turns: 1,
            tool_calls_count: 6,
            duration_ms: 30_000,
            avg_output_tps: 16.7,
            total_tokens: 10_000,
            uncached_input_tokens: 1_500,
            cache_read_tokens: 8_000,
            cache_write_tokens: 0,
            total_input_tokens: 9_500,
            output_tokens: 500,
            reasoning_tokens: 0,
            cache_hit_rate: 8_000 / 9_500,
            known_cost_usd: 0,
            estimated_cost_usd: 0.015,
            priced_turns: 0,
            unpriced_turns: 1,
            exact_turns: 1,
            hook_turns: 0,
            estimated_turns: 0,
            by_backend: [],
          },
        },
        session_turn_usages: [
          {
            turn_id: "turn-xss",
            worker_name: "auditor-1",
            backend: "codex",
            model: "gpt-6.2-sol",
            accuracy: "exact",
            status: "completed",
            trigger_seq: 11,
            prompt_preview: 'Run <script>alert("turn")</script> audit',
            uncached_input_tokens: 1_500,
            cache_read_tokens: 8_000,
            cache_write_tokens: 0,
            total_input_tokens: 9_500,
            output_tokens: 500,
            reasoning_tokens: 0,
            total_tokens: 10_000,
            cache_hit_rate: 8_000 / 9_500,
            cost_usd: null,
            estimated_cost_usd: 0.015,
            duration_ms: 30_000,
            tool_calls_count: 6,
            created_at: now,
          },
        ],
        global_usage_by_vendor: {
          codex: {
            backend: "codex",
            totals: {
              turns: 3,
              tool_calls_count: 18,
              duration_ms: 95_000,
              avg_output_tps: 14.2,
              total_tokens: 55_000,
              uncached_input_tokens: 5_000,
              cache_read_tokens: 48_000,
              cache_write_tokens: 500,
              total_input_tokens: 53_500,
              output_tokens: 1_300,
              reasoning_tokens: 200,
              cache_hit_rate: 48_000 / 53_500,
              known_cost_usd: 0.18,
              estimated_cost_usd: 0.064,
              priced_turns: 1,
              unpriced_turns: 2,
              exact_turns: 3,
              hook_turns: 0,
              estimated_turns: 0,
              by_backend: [],
            },
            models: [
              {
                backend: "codex",
                model: "gpt-6.2-sol",
                turns: 2,
                total_tokens: 45_000,
                uncached_input_tokens: 4_000,
                cache_read_tokens: 39_500,
                cache_write_tokens: 500,
                output_tokens: 900,
                reasoning_tokens: 100,
                cache_hit_rate: 39_500 / 44_000,
                known_cost_usd: 0,
                estimated_cost_usd: 0.064,
                priced_turns: 0,
                unpriced_turns: 2,
                duration_ms: 75_000,
                tool_calls_count: 14,
              },
              {
                backend: "codex",
                model: null,
                turns: 1,
                total_tokens: 10_000,
                uncached_input_tokens: 1_000,
                cache_read_tokens: 8_500,
                cache_write_tokens: 0,
                output_tokens: 400,
                reasoning_tokens: 100,
                cache_hit_rate: 8_500 / 9_500,
                known_cost_usd: 0.18,
                estimated_cost_usd: 0,
                priced_turns: 1,
                unpriced_turns: 0,
                duration_ms: 20_000,
                tool_calls_count: 4,
              },
            ],
          },
        },
      });

      const peopleHtml = renderSessionPeople(snap);
      assert.ok(peopleHtml.includes("当前一轮调用消耗"));
      assert.ok(peopleHtml.includes("本轮逐次调用明细"));
      assert.ok(peopleHtml.includes('data-action="open-worker-turn" data-worker="auditor-1" data-turn="turn-xss"'));
      assert.ok(peopleHtml.includes("18,500 tok"));
      assert.ok(peopleHtml.includes("&lt;script&gt;alert(&quot;turn&quot;)&lt;/script&gt;"));
      assert.equal(peopleHtml.includes("<script>alert"), false);

      const campusHtml = renderGlobalCompanies(snap, {
        selectedVendor: "codex",
        savingBackends: new Set(),
        backendModels: { codex: [{ id: "gpt-6.2-sol", label: "GPT 6.2 Sol", source: "detected", detected_at: now }] },
        modelsLoading: false,
        draft: () => ({ enabled: true, defaultModel: "", defaultEffort: "", customMode: false }),
        saved: () => ({ enabled: true }),
        isDirty: () => false,
      });
      assert.ok(campusHtml.includes("调用与计费统计 · 该公司总计"));
      assert.ok(campusHtml.includes("按模型统计明细 (2)"));
      assert.ok(campusHtml.includes("45,000 tok"));
      assert.ok(campusHtml.includes("gpt-6.2-sol"));
      assert.ok(campusHtml.includes("CLI 默认"));
      assert.ok(campusHtml.includes("缓存写入"));
      assert.ok(campusHtml.includes("推理思考"));
    } finally {
      hydratePreferences(prior);
    }
  });

  it("escapes every dynamic field in pending approval cards and keeps decision data attributes escaped", () => {
    const w = makeWorker({ name: "auditor-1", latest_turn: makeTurn({ id: "turn-1" }) });
    const snap = makeSnapshot({
      pending_approvals: [makeApproval({
        id: `apo-<img src=x onerror=alert(1)>`,
        swarm_id: `sw-<script>alert(2)</script>`,
        title: `<script>alert("title")</script>`,
        action_kind: `<b>kind</b>`,
        preview: `<img src=x onerror=alert(3)>`,
      })],
    });
    const html = renderPendingApprovalCards(w, snap);
    assert.ok(!html.includes("<script>"));
    assert.ok(!html.includes("<img"));
    assert.ok(!html.includes("<b>kind</b>"));
    assert.ok(html.includes("&lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt;"));
    assert.ok(html.includes("&lt;img src=x onerror=alert(3)&gt;"));
    assert.ok(html.includes("data-action=\"respond-approval\""));
    assert.ok(html.includes("data-decision=\"allow_once\""));
    assert.ok(html.includes("data-decision=\"reject_once\""));
    assert.ok(html.includes("data-approval-id=\"apo-&lt;img src=x onerror=alert(1)&gt;\""));
    assert.ok(html.includes("data-swarm-id=\"sw-&lt;script&gt;alert(2)&lt;/script&gt;\""));
  });

  it("only renders clickable approval cards for pending items on a running turn", () => {
    const runningTurn = makeTurn({ id: "turn-1", status: "running" });
    const w = makeWorker({ name: "auditor-1", latest_turn: runningTurn });
    const pending = makeApproval({ id: "a1", turn_id: "turn-1", status: "pending" });
    const snap = makeSnapshot({ pending_approvals: [pending] });

    assert.ok(renderPendingApprovalCards(w, snap).includes("data-action=\"respond-approval\""));

    const resolvedSnap = makeSnapshot({ pending_approvals: [{ ...pending, status: "resolved" }] });
    assert.equal(renderPendingApprovalCards(w, resolvedSnap), "");

    for (const status of ["completed", "failed", "cancelled"] as const) {
      const ended = makeWorker({ name: "auditor-1", latest_turn: makeTurn({ id: "turn-1", status }) });
      const html = renderPendingApprovalCards(ended, snap);
      assert.ok(!html.includes("data-action=\"respond-approval\""));
    }

    const otherWorker = makeWorker({ name: "someone-else", latest_turn: runningTurn });
    assert.equal(renderPendingApprovalCards(otherWorker, snap), "");

    for (const opts of [{ readOnly: true }, { history: true }, { busyApprovalIds: new Set(["a1"]) }]) {
      const html = renderPendingApprovalCards(w, snap, opts);
      const buttons = html.match(/<button[^>]*data-action="respond-approval"[^>]*>/g) ?? [];
      assert.ok(buttons.length > 0);
      assert.ok(buttons.every((button) => button.includes("disabled")));
    }
  });

  it("renders the terminal takeover button with enabled and disabled states", () => {
    const enabled = makeWorker({
      name: "auditor-1",
      takeover: { supported: true, command: "cd '/tmp/repo' && codex resume 's-1'", reason: null },
    });
    const html = renderEmployeeDetail(makeDetailState(), enabled, makeSnapshot({ workers: [enabled] }));
    const button = html.match(/<button[^>]*data-action="takeover"[^>]*>/)?.[0] ?? "";
    assert.ok(button.includes("data-worker=\"auditor-1\""));
    assert.ok(!button.includes("disabled"));
    assert.ok(html.includes(t("takeover")));

    const blocked = makeWorker({
      name: "auditor-1",
      takeover: { supported: false, command: null, reason: "当前后端暂不支持原生终端会话接管。" },
    });
    const blockedHtml = renderEmployeeDetail(makeDetailState(), blocked, makeSnapshot({ workers: [blocked] }));
    const blockedButton = blockedHtml.match(/<button[^>]*data-action="takeover"[^>]*>/)?.[0] ?? "";
    assert.ok(blockedButton.includes("disabled"));
    assert.ok(blockedButton.includes("title=\"当前后端暂不支持原生终端会话接管。\""));

    const readonlyHtml = renderEmployeeDetail(makeDetailState({ readOnly: true }), enabled, makeSnapshot({ workers: [enabled] }));
    const readonlyButton = readonlyHtml.match(/<button[^>]*data-action="takeover"[^>]*>/)?.[0] ?? "";
    assert.ok(readonlyButton.includes("disabled"));
  });

  it("renders pending approval badges from the dashboard snapshot", () => {
    const w = makeWorker({ name: "auditor-1", pending_approval_count: 3 });
    const snap = makeSnapshot({ workers: [w] });
    const overviewHtml = renderCompanyOverview(snap, {
      filter: "all", officeExpanded: false, showOffice: false, animated: false,
      selectedName: null, studioPeekWorker: null, readOnly: false,
    });
    assert.ok(overviewHtml.includes("approval-badge"));
    assert.ok(overviewHtml.includes(`${t("pendingApproval")} 3`));

    const popoverHtml = renderCompanyOverview(snap, {
      filter: "all", officeExpanded: true, showOffice: true, animated: false,
      selectedName: null, studioPeekWorker: "auditor-1", readOnly: false,
    });
    assert.ok(popoverHtml.includes("studio-popover"));
    assert.ok(popoverHtml.includes("approval-badge"));
    assert.ok(popoverHtml.includes(`${t("pendingApproval")} 3`));
  });

  it("blocks a stale approval click after the snapshot drops the approval or ends the turn", () => {
    const runningTurn = makeTurn({ id: "turn-1", status: "running" });
    const w = makeWorker({ name: "auditor-1", latest_turn: runningTurn });
    const pending = makeApproval({ id: "a1", turn_id: "turn-1", status: "pending" });
    const params = { swarmId: "sw-test", workerName: "auditor-1", approvalId: "a1", decision: "allow_once" as const };
    const fresh = makeSnapshot({ workers: [w], pending_approvals: [pending] });
    assert.equal(canRespondApproval(fresh, params), true);

    const removed = makeSnapshot({ workers: [w], pending_approvals: [] });
    assert.equal(canRespondApproval(removed, params), false);

    const endedWorker = makeWorker({ name: "auditor-1", latest_turn: makeTurn({ id: "turn-1", status: "completed" }) });
    assert.equal(canRespondApproval(makeSnapshot({ workers: [endedWorker], pending_approvals: [pending] }), params), false);

    const resolved = makeSnapshot({ workers: [w], pending_approvals: [{ ...pending, status: "resolved" }] });
    assert.equal(canRespondApproval(resolved, params), false);

    const wrongSwarm = makeSnapshot({ swarm: { ...fresh.swarm!, id: "sw-other" }, workers: [w], pending_approvals: [pending] });
    assert.equal(canRespondApproval(wrongSwarm, params), false);
    assert.equal(canRespondApproval(fresh, { ...params, workerName: "someone-else" }), false);
    assert.equal(canRespondApproval(fresh, params, { readOnly: true }), false);
    assert.equal(canRespondApproval(fresh, params, { busyApprovalIds: new Set(["a1"]) }), false);
    assert.equal(canRespondApproval(fresh, { ...params, decision: "reject_once" }), true);

    const allowDisabled = makeSnapshot({ workers: [w], pending_approvals: [{ ...pending, can_allow_once: false }] });
    assert.equal(canRespondApproval(allowDisabled, params), false);
    assert.equal(canRespondApproval(allowDisabled, { ...params, decision: "reject_once" }), true);
  });

  it("renders the inline approval badge as a member-detail focus action", () => {
    const w = makeWorker({ name: "auditor-<script>alert(1)</script>", pending_approval_count: 2 });
    const badge = renderInlineApprovalBadge(w);
    assert.ok(badge.startsWith("<button"));
    assert.ok(badge.includes('type="button"'));
    assert.ok(badge.includes('aria-label="'));
    assert.ok(badge.includes('data-action="approval-focus"'));
    assert.ok(badge.includes('data-worker="auditor-&lt;script&gt;alert(1)&lt;/script&gt;"'));
    assert.ok(!badge.includes("<script>"));
    assert.ok(!badge.includes("respond-approval"));
    assert.ok(badge.includes("2"));
    assert.equal(renderInlineApprovalBadge(makeWorker({ name: "idle-one" })), "");

    assert.equal(inlineApprovalFocusWorker("approval-focus", "auditor-1"), "auditor-1");
    assert.equal(inlineApprovalFocusWorker("worker", "auditor-1"), null);
    assert.equal(inlineApprovalFocusWorker("approval-focus", undefined), null);
  });

  it("keeps the latest inline badge target and opens a closed workbench", async () => {
    const requests: string[] = [];
    const opened: string[] = [];
    let renders = 0;
    let settleFirst: ((value: { workbench_alive: boolean; seq: number }) => void) | null = null;
    const io = {
      focus: (worker: string) => {
        requests.push(worker);
        if (requests.length === 1) {
          return new Promise<{ workbench_alive: boolean; seq: number }>((resolve) => { settleFirst = resolve; });
        }
        return Promise.resolve({ workbench_alive: true, seq: requests.length });
      },
      openWorkbench: () => { opened.push("open"); },
      render: () => { renders++; },
    };
    const state: InlineFocusState = {
      swarmId: "sw-1", bindEpoch: 1, selected: null, sidebarBusy: false, pendingFocusWorker: null,
      showGuide: false, workbenchAlive: true, hasWorkbenchUrl: true,
    };

    const first = runApprovalFocus("auditor-1", state, io);
    await Promise.resolve();
    const second = runApprovalFocus("verifier", state, io);
    await Promise.resolve();
    assert.equal(state.selected, "verifier");
    assert.deepEqual(state.pendingFocusWorker, { swarmId: "sw-1", bindEpoch: 1, worker: "verifier" });
    assert.deepEqual(requests, ["auditor-1"]);

    settleFirst!({ workbench_alive: false, seq: 1 });
    await first;
    await second;

    assert.deepEqual(requests, ["auditor-1", "verifier"]);
    assert.equal(state.selected, "verifier");
    assert.equal(state.pendingFocusWorker, null);
    assert.equal(state.sidebarBusy, false);
    assert.equal(opened.length, 1);
    assert.ok(renders >= 2);
  });

  it("falls back to the guide when a closed workbench has no openable URL", async () => {
    const opened: string[] = [];
    const state: InlineFocusState = {
      swarmId: "sw-1", bindEpoch: 1, selected: null, sidebarBusy: false, pendingFocusWorker: null,
      showGuide: false, workbenchAlive: false, hasWorkbenchUrl: false,
    };
    await runApprovalFocus("auditor-1", state, {
      focus: async () => ({ workbench_alive: false, seq: 2 }),
      openWorkbench: () => { opened.push("open"); },
      render: () => {},
    });
    assert.equal(state.showGuide, true);
    assert.equal(opened.length, 0);
  });

  it("skips the pre-detail repaint only for polls whose digest is unchanged", () => {
    assert.equal(shouldPaintBeforeDetail(false, "same", "same"), true);
    assert.equal(shouldPaintBeforeDetail(true, "same", "same"), false);
    assert.equal(shouldPaintBeforeDetail(true, "changed", "same"), true);
  });

  it("replays a queued badge click after an open-workbench request settles", async () => {
    const requests: string[] = [];
    const io = {
      focus: async (worker: string) => { requests.push(worker); return { workbench_alive: true, seq: 1 }; },
      openWorkbench: () => {},
      render: () => {},
    };
    // A's focus opened the workbench; B is clicked while that open request is still in flight.
    const state: InlineFocusState = {
      swarmId: "sw-1", bindEpoch: 1, selected: "auditor-1", sidebarBusy: true, pendingFocusWorker: null,
      showGuide: false, workbenchAlive: false, hasWorkbenchUrl: true,
    };
    await runApprovalFocus("verifier", state, io);
    assert.deepEqual(requests, []);
    assert.deepEqual(state.pendingFocusWorker, { swarmId: "sw-1", bindEpoch: 1, worker: "verifier" });

    // openWorkbench()'s finally: release busy, then drain the queue.
    state.sidebarBusy = false;
    const replayed = drainQueuedFocus(state, (worker) => { void runApprovalFocus(worker, state, io); });
    await Promise.resolve();
    assert.deepEqual(replayed, { swarmId: "sw-1", bindEpoch: 1, worker: "verifier" });
    assert.deepEqual(requests, ["verifier"]);
    assert.equal(state.pendingFocusWorker, null);
    assert.equal(state.selected, "verifier");
  });

  it("discards badge clicks queued for a previous swarm", () => {
    const sent: string[] = [];
    const stale: { swarmId: string | null; bindEpoch: number; pendingFocusWorker: { swarmId: string; bindEpoch: number; worker: string } | null } = {
      bindEpoch: 2, swarmId: "new-swarm", pendingFocusWorker: { swarmId: "old-swarm", bindEpoch: 1, worker: "verifier" },
    };
    assert.equal(drainQueuedFocus(stale, (worker) => { sent.push(worker); }), null);
    assert.equal(sent.length, 0);

    // bindSwarm() clears the queue outright, so nothing is replayed on the new binding.
    const cleared: { swarmId: string | null; bindEpoch: number; pendingFocusWorker: { swarmId: string; bindEpoch: number; worker: string } | null } = {
      bindEpoch: 2, swarmId: "new-swarm", pendingFocusWorker: null,
    };
    assert.equal(drainQueuedFocus(cleared, (worker: string) => { sent.push(worker); }), null);
    assert.equal(sent.length, 0);

    // A current-swarm queue is still drained.
    const current: { swarmId: string | null; bindEpoch: number; pendingFocusWorker: { swarmId: string; bindEpoch: number; worker: string } | null } = {
      bindEpoch: 2, swarmId: "new-swarm", pendingFocusWorker: { swarmId: "new-swarm", bindEpoch: 2, worker: "auditor-1" },
    };
    assert.deepEqual(drainQueuedFocus(current, (worker: string) => { sent.push(worker); }), { swarmId: "new-swarm", bindEpoch: 2, worker: "auditor-1" });
    assert.deepEqual(sent, ["auditor-1"]);
  });

  it("keeps a queued badge click across a same-swarm poll and replays it after opening", async () => {
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
    const requests: string[] = [];
    const io = {
      focus: async (worker: string) => { requests.push(worker); return { workbench_alive: true, seq: 1 }; },
      openWorkbench: () => {},
      render: () => {},
    };
    const state: InlineFocusState = {
      swarmId: "sw-1", bindEpoch: 1, selected: "auditor-1", sidebarBusy: true, pendingFocusWorker: null,
      showGuide: false, workbenchAlive: false, hasWorkbenchUrl: true,
    };
    await runApprovalFocus("verifier", state, io);
    assert.deepEqual(state.pendingFocusWorker, { swarmId: "sw-1", bindEpoch: 1, worker: "verifier" });

    // A normal same-group poll re-enters bindSwarm; it must not drop the queued click.
    clearFocusQueueIfSwarmChanged(state.swarmId, "sw-1", state);
    assert.deepEqual(state.pendingFocusWorker, { swarmId: "sw-1", bindEpoch: 1, worker: "verifier" });

    // The open-workbench request settles: release busy and drain the queue.
    state.sidebarBusy = false;
    drainQueuedFocus(state, (worker) => { void runApprovalFocus(worker, state, io); });
    await flush();
    assert.deepEqual(requests, ["verifier"]);
    assert.equal(state.pendingFocusWorker, null);
  });

  it("never opens the new workbench from a stale old-swarm focus chain", async () => {
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
    const requests: string[] = [];
    const opened: string[] = [];
    let resolveA: ((value: { workbench_alive: boolean; seq: number }) => void) | null = null;
    let resolveB: ((value: { workbench_alive: boolean; seq: number }) => void) | null = null;
    const io = {
      focus: (worker: string) => new Promise<{ workbench_alive: boolean; seq: number }>((resolve) => {
        requests.push(worker);
        if (worker === "auditor-1") resolveA = resolve;
        else resolveB = resolve;
      }),
      openWorkbench: () => { opened.push("open"); },
      render: () => {},
    };
    const state: InlineFocusState = {
      swarmId: "old", bindEpoch: 1, selected: null, sidebarBusy: false, pendingFocusWorker: null,
      showGuide: false, workbenchAlive: true, hasWorkbenchUrl: true,
    };
    const a = runApprovalFocus("auditor-1", state, io);
    await flush();
    const b = runApprovalFocus("verifier", state, io); // queued on the old binding
    await flush();
    resolveA!({ workbench_alive: false, seq: 1 }); // old A wants the workbench opened
    await flush();
    assert.deepEqual(requests, ["auditor-1", "verifier"]);

    clearFocusQueueIfSwarmChanged("old", "new", state);
    state.swarmId = "new";
    state.bindEpoch = 2;
    resolveB!({ workbench_alive: true, seq: 2 });
    await a;
    await b;
    await flush();
    assert.equal(opened.length, 0);
  });

  it("sends a same-named focus request after switching to a new swarm", async () => {
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
    const requests: string[] = [];
    let resolveOld: ((value: { workbench_alive: boolean; seq: number }) => void) | null = null;
    const io = {
      focus: (worker: string) => {
        requests.push(worker);
        if (requests.length === 1) {
          return new Promise<{ workbench_alive: boolean; seq: number }>((resolve) => { resolveOld = resolve; });
        }
        return Promise.resolve({ workbench_alive: true, seq: 2 });
      },
      openWorkbench: () => {},
      render: () => {},
    };
    const state: InlineFocusState = {
      swarmId: "old", bindEpoch: 1, selected: null, sidebarBusy: false, pendingFocusWorker: null,
      showGuide: false, workbenchAlive: true, hasWorkbenchUrl: true,
    };
    const oldFocus = runApprovalFocus("auditor-1", state, io);
    await flush();
    clearFocusQueueIfSwarmChanged("old", "new", state);
    state.swarmId = "new";
    state.bindEpoch = 2;
    const newFocus = runApprovalFocus("auditor-1", state, io); // same name, new binding
    await flush();
    assert.deepEqual(requests, ["auditor-1"]);

    resolveOld!({ workbench_alive: true, seq: 1 });
    await oldFocus;
    await newFocus;
    await flush();
    assert.deepEqual(requests, ["auditor-1", "auditor-1"]);
  });

  it("does not swallow a re-click after switching away and back to the same swarm", async () => {
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
    const requests: string[] = [];
    const opened: string[] = [];
    let resolveFirst: ((value: { workbench_alive: boolean; seq: number }) => void) | null = null;
    const io = {
      focus: (worker: string) => {
        requests.push(worker);
        if (requests.length === 1) {
          return new Promise<{ workbench_alive: boolean; seq: number }>((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve({ workbench_alive: true, seq: 2 });
      },
      openWorkbench: () => { opened.push("open"); },
      render: () => {},
    };
    const state: InlineFocusState = {
      swarmId: "A", bindEpoch: 1, selected: null, sidebarBusy: false, pendingFocusWorker: null,
      showGuide: false, workbenchAlive: true, hasWorkbenchUrl: true,
    };

    const first = runApprovalFocus("alice", state, io);
    await flush();
    // A -> B -> A: every real switch bumps the generation and discards old queues.
    clearFocusQueueIfSwarmChanged("A", "B", state);
    state.swarmId = "B";
    state.bindEpoch = 2;
    clearFocusQueueIfSwarmChanged("B", "A", state);
    state.swarmId = "A";
    state.bindEpoch = 3;
    const second = runApprovalFocus("alice", state, io); // same swarm, same name, new generation
    await flush();
    assert.deepEqual(requests, ["alice"]);
    assert.deepEqual(state.pendingFocusWorker, { swarmId: "A", bindEpoch: 3, worker: "alice" });

    resolveFirst!({ workbench_alive: false, seq: 1 }); // stale "closed workbench" response
    await first;
    await second;
    await flush();
    assert.deepEqual(requests, ["alice", "alice"]);
    assert.equal(opened.length, 0);
  });

  it("only accepts a fullscreen notification from the currently confirmed binding", () => {
    assert.equal(shouldAcceptHostFullscreen("fullscreen", 1, 2), false);
    assert.equal(shouldAcceptHostFullscreen("fullscreen", 2, 2), true);
    assert.equal(shouldAcceptHostFullscreen("fullscreen", null, 2), false);
    assert.equal(shouldAcceptHostFullscreen("inline", 1, 2), true);
  });

  it("does not expand B when A's fullscreen notification arrives after the switch", () => {
    const state: HostFullscreenState = { hostFullscreen: false, fullscreenAllowedEpoch: null, bindEpoch: 1 };
    // A's own request is confirmed and expands A.
    assert.equal(confirmFullscreenRequest(state, 1, "fullscreen"), true);
    assert.equal(state.hostFullscreen, true);
    assert.equal(state.fullscreenAllowedEpoch, 1);

    // Switching to B revokes the grant, like bindSwarm().
    state.bindEpoch = 2;
    state.fullscreenAllowedEpoch = null;
    state.hostFullscreen = false;

    // A's late host notification must leave B collapsed (no openEmbeddedWorkbench(B)).
    assert.equal(applyHostDisplayMode(state, "fullscreen"), false);
    assert.equal(state.hostFullscreen, false);
    assert.equal(state.fullscreenAllowedEpoch, null);
    assert.equal(applyHostDisplayMode(state, "inline"), true);
    assert.equal(state.hostFullscreen, false);
  });

  it("does not expand B on a stale notification while B's own request is in flight", () => {
    const state: HostFullscreenState = { hostFullscreen: false, fullscreenAllowedEpoch: null, bindEpoch: 2 };
    // A's old notification arrives while B's fullscreen request has not resolved.
    assert.equal(applyHostDisplayMode(state, "fullscreen"), false);
    assert.equal(state.hostFullscreen, false);
    // B's request finally returns inline: still collapsed, no grant retained.
    assert.equal(confirmFullscreenRequest(state, 2, "inline"), false);
    assert.equal(state.fullscreenAllowedEpoch, null);
    assert.equal(state.hostFullscreen, false);
    // A subsequent genuine confirmation for B is still honoured.
    assert.equal(confirmFullscreenRequest(state, 2, "fullscreen"), true);
    assert.equal(applyHostDisplayMode(state, "fullscreen"), true);
    assert.equal(state.hostFullscreen, true);
  });

  it("does not expand B when connect() finishes with a stale fullscreen host state", () => {
    // Binding A first, then B while connect() is still pending.
    const state: HostFullscreenState = { hostFullscreen: false, fullscreenAllowedEpoch: null, bindEpoch: 1 };
    state.bindEpoch = 2; // bindSwarm(B): revokes any grant and resets fullscreen
    state.fullscreenAllowedEpoch = null;
    state.hostFullscreen = false;

    // A stale notification arrives first and is rejected by the notification handler.
    assert.equal(applyHostDisplayMode(state, "fullscreen"), false);
    assert.equal(isWorkbenchExpansionAuthorized(state), false);

    // connect() then returns the same fullscreen state from getHostContext(); the init
    // path must use the same gate and must not expand B without any request.
    assert.equal(applyHostDisplayMode(state, "fullscreen"), false);
    assert.equal(isWorkbenchExpansionAuthorized(state), false);
    assert.equal(state.hostFullscreen, false);
    assert.equal(state.fullscreenAllowedEpoch, null);
  });

  it("renders claude-code and dynamic custom backends with inline-only, null-safe assets", () => {
    const claude = renderVendorBuildingSvg("claude-code", 56);
    assert.ok(claude.includes("data:image/svg+xml"));
    assert.ok(claude.includes("#D97757"));
    const custom = renderVendorBuildingSvg("custom:my-agent", 56);
    assert.ok(custom.includes("data:image/svg+xml"));
    assert.equal(backendColor("custom:my-agent"), backendColor("custom:my-agent"));
    assert.notEqual(backendColor("custom:my-agent"), backendColor("mock"));
    assert.equal(backendColor("totally-unknown"), backendColor("mock"));

    const snap = makeSnapshot({
      custom_agents: [{
        id: "custom:my-agent", label: "My Agent", protocol: "acp_stdio", command_basename: "acme",
        args_count: 1, env_keys: ["API_KEY"], default_model: "model-x", default_effort: null,
        vendor_family: null, supports_strict_readonly: false, enabled: true, created_at: 1, updated_at: 1,
      }],
    });
    const html = renderGlobalCompanies(snap, {
      selectedVendor: "claude-code", savingBackends: new Set(), backendModels: {}, modelsLoading: false,
      draft: () => ({ enabled: true, defaultModel: "", defaultEffort: "", customMode: false }),
      saved: () => ({ enabled: true }), isDirty: () => false,
    });
    assert.ok(html.includes("Claude Code"));
    assert.ok(html.includes("#D97757"));
    assert.ok(html.includes('data-backend="custom:my-agent"'));
  });

  it("filters registered companies by backend and lets any backend company bind to staff", () => {
    const base = (backend: string, id: string, name: string) => ({
      id, backend: backend as RegisteredCompanyView["backend"], name,
      account_id: null, account_email: null, account_label: null,
      profile_hint: "account-dir", has_profile_dir: true, has_env_file: true,
      default_model: "model-x", default_effort: "high", vendor_family: null,
      sort_order: 0, enabled: true, cooldown_until: null, cooldown_reason: null,
      status: "ready" as const,
    });
    const companies = [
      base("codex", "company-codex", "Codex Co"),
      base("claude-code", "company-claude", "Claude Co"),
      base("custom:my-agent", "company-custom", "Custom Co"),
    ];
    const snap = makeSnapshot({ companies });
    const all = renderCompanyRegistry(snap);
    for (const company of companies) assert.ok(all.includes(`data-company-id="${company.id}"`));
    const filtered = renderCompanyRegistry(snap, "claude-code");
    assert.ok(filtered.includes('data-company-id="company-claude"'));
    assert.equal(filtered.includes('data-company-id="company-codex"'), false);
    assert.equal(filtered.includes('data-company-id="company-custom"'), false);
    assert.ok(filtered.includes('data-backend="custom:my-agent"'));

    const editor = renderStaffEditorModal({
      draft: {
        mode: "create", id: "", name: "", title: "", backend: "claude-code", company_id: "company-claude",
        avatar: "aria", model: "", effort: "", role: "author", capability: "author",
        identity_id: "", bio: "", enabled: true,
      },
      catalog: {}, busy: false, loadingModels: false, companies,
    });
    assert.ok(editor.includes('value="company-claude" selected>Claude Co'));
    assert.equal(editor.includes('value="company-custom"'), false);

    const customEditor = renderStaffEditorModal({
      draft: {
        mode: "create", id: "", name: "", title: "", backend: "custom:my-agent", company_id: "company-custom",
        avatar: "aria", model: "", effort: "", role: "author", capability: "author",
        identity_id: "", bio: "", enabled: true,
      },
      catalog: {}, busy: false, loadingModels: false, companies,
    });
    assert.ok(customEditor.includes('value="company-custom" selected>Custom Co'));
    assert.equal(customEditor.includes('value="company-claude"'), false);
  });

  it("escapes all custom-agent and company strings and keeps custom ids canonical", () => {
    const evil = '<img src=x onerror="alert(1)">';
    const agent = {
      id: "custom:my-agent" as const, label: evil, protocol: "acp_stdio" as const,
      command_basename: evil, args_count: 1, env_keys: [evil],
      default_model: evil, default_effort: null, vendor_family: null,
      supports_strict_readonly: false, enabled: true, created_at: 1, updated_at: 1,
    };
    const snap = makeSnapshot({
      custom_agents: [agent],
      companies: [{
        id: "company-evil", backend: "codex", name: evil,
        account_id: null, account_email: null, account_label: null,
        profile_hint: evil, has_profile_dir: true, has_env_file: false,
        default_model: evil, default_effort: null, vendor_family: null,
        sort_order: 0, enabled: true, cooldown_until: null, cooldown_reason: null,
        status: "missing_env",
      }],
    });
    const agentHtml = renderCustomAgentPanel(snap);
    assert.ok(agentHtml.includes("custom:my-agent"));
    assert.equal(agentHtml.includes(evil), false);
    assert.ok(agentHtml.includes("&lt;img"));
    const companyHtml = renderCompanyRegistry(snap);
    assert.equal(companyHtml.includes(evil), false);
    assert.ok(companyHtml.includes("&lt;img"));
    const editorHtml = renderCustomAgentEditorModal({
      mode: "edit", id: "custom:my-agent", label: evil, command: evil, args: evil,
      env: evil, default_model: evil, default_effort: "", supports_strict_readonly: false, enabled: true,
    });
    assert.equal(editorHtml.includes(evil), false);
    const prefs = renderGlobalPreferences(snap, false);
    assert.ok(prefs.includes('data-action="open-custom-agent-editor"'));
    assert.equal(prefs.includes(evil), false);
    assert.equal(customAgentIdFromSlug("My Agent!"), "custom:my-agent");
  });

  it("omits unchanged company paths from an edit payload and clears only on explicit toggles", () => {
    const draft = {
      mode: "edit" as const, id: "company-x", backend: "codex", name: "Renamed",
      profile_dir: "", env_file: "", default_model: "", default_effort: "", enabled: true,
      clearProfileDir: false, clearEnvFile: false,
    };
    const renamed = buildCompanyUpdateConfig(draft);
    assert.equal("profile_dir" in renamed, false);
    assert.equal("env_file" in renamed, false);
    assert.equal(renamed.name, "Renamed");

    const cleared = buildCompanyUpdateConfig({ ...draft, clearProfileDir: true, clearEnvFile: true });
    assert.equal(cleared.profile_dir, null);
    assert.equal(cleared.env_file, null);

    const replaced = buildCompanyUpdateConfig({ ...draft, profile_dir: "/srv/account-a", env_file: "/srv/account-a.env" });
    assert.equal(replaced.profile_dir, "/srv/account-a");
    assert.equal(replaced.env_file, "/srv/account-a.env");
  });

  it("omits unchanged custom-agent command/args/env from a label-only edit", () => {
    const draft = {
      mode: "edit" as const, id: "custom:my-agent", label: "Renamed", command: "", args: "", env: "",
      default_model: "", default_effort: "", supports_strict_readonly: false, enabled: true,
      clearArgs: false, clearEnv: false,
    };
    const renamed = buildCustomAgentPatch(draft);
    assert.equal("command" in renamed, false);
    assert.equal("args" in renamed, false);
    assert.equal("env" in renamed, false);
    assert.equal(renamed.label, "Renamed");

    const cleared = buildCustomAgentPatch({ ...draft, clearArgs: true, clearEnv: true });
    assert.deepEqual(cleared.args, []);
    assert.deepEqual(cleared.env, {});

    const replaced = buildCustomAgentPatch({ ...draft, command: "/opt/bin/acme-agent", args: "--json  --verbose", env: "API_KEY=secret\nREGION=us" });
    assert.equal(replaced.command, "/opt/bin/acme-agent");
    assert.deepEqual(replaced.args, ["--json", "--verbose"]);
    assert.deepEqual(replaced.env, { API_KEY: "secret", REGION: "us" });
  });

  it("rejects malformed edit input instead of sending empty args/env when clear flags are off", () => {
    const draft = {
      mode: "edit" as const, id: "custom:my-agent", label: "Renamed", command: "", args: "", env: "",
      default_model: "", default_effort: "", supports_strict_readonly: false, enabled: true,
      clearArgs: false, clearEnv: false,
    };
    assert.throws(() => buildCustomAgentPatch({ ...draft, args: "," }), /启动参数|Arguments/);
    assert.throws(() => buildCustomAgentPatch({ ...draft, env: "API_KEY" }), /环境变量|environment/i);
    assert.throws(() => buildCustomAgentPatch({ ...draft, env: "=value" }), /环境变量|environment/i);
    assert.throws(() => buildCustomAgentPatch({ ...draft, env: "1KEY=value" }), /环境变量|environment/i);
    // Explicit clear flags remain the only path to empty lists/objects.
    assert.deepEqual(buildCustomAgentPatch({ ...draft, clearArgs: true }).args, []);
    assert.deepEqual(buildCustomAgentPatch({ ...draft, clearEnv: true }).env, {});
    // Comment-only env text keeps the stored value rather than wiping it.
    assert.equal("env" in buildCustomAgentPatch({ ...draft, env: "# note" }), false);
  });

  it("offers custom backends in the recruit form and filters companies strictly by backend", () => {
    const company = (backend: string, id: string, name: string): RegisteredCompanyView => ({
      id, backend: backend as RegisteredCompanyView["backend"], name,
      account_id: null, account_email: null, account_label: null,
      profile_hint: `${id}-dir`, has_profile_dir: true, has_env_file: false,
      default_model: null, default_effort: null, vendor_family: null,
      sort_order: 0, enabled: true, cooldown_until: null, cooldown_reason: null, status: "ready",
    });
    const agents: CustomAgentSummary[] = [{
      id: "custom:local", label: "Local Agent", protocol: "acp_stdio", command_basename: "acme",
      args_count: 0, env_keys: [], default_model: null, default_effort: null,
      vendor_family: null, supports_strict_readonly: false, enabled: true, created_at: 1, updated_at: 1,
    }];
    const companies = [company("codex", "company-codex", "Codex Co"), company("custom:local", "company-local", "Local Co")];
    const legacyAgy = [{ id: "agy-legacy", name: "Legacy Agy Co", enabled: true, default_model: null, default_effort: null, cooldown_until: null, account_available: true }];
    const draftFor = (backend: string, companyId?: string) => ({
      mode: "create" as const, id: "", name: "", title: "", avatar: "aria" as const,
      backend: backend as RegisteredCompanyView["backend"], company_id: companyId, model: "", effort: "",
      role: "author" as const, capability: "author" as const, identity_id: "", bio: "", enabled: true,
    });

    const codex = renderStaffEditorModal({
      draft: draftFor("codex"), catalog: {}, busy: false, loadingModels: false,
      companies, customAgents: agents, agyCompanies: legacyAgy,
    });
    assert.ok(codex.includes('value="custom:local"'), "custom backends must be selectable from the default form");
    assert.ok(codex.includes('value="company-codex"'));
    assert.equal(codex.includes('value="company-local"'), false, "foreign-backend companies must be filtered out");
    assert.equal(codex.includes("agy-legacy"), false, "legacy AGY companies must not leak into a non-AGY form");

    const custom = renderStaffEditorModal({
      draft: draftFor("custom:local", "company-local"), catalog: {}, busy: false, loadingModels: false,
      companies, customAgents: agents, agyCompanies: legacyAgy,
    });
    assert.ok(custom.includes('value="company-local" selected>Local Co'));
    assert.equal(custom.includes('value="company-codex"'), false);
    assert.equal(custom.includes("agy-legacy"), false);

    const agy = renderStaffEditorModal({
      draft: draftFor("agy", "agy-legacy"), catalog: {}, busy: false, loadingModels: false,
      companies: undefined, customAgents: agents, agyCompanies: legacyAgy,
    });
    assert.ok(agy.includes('value="agy-legacy" selected>Legacy Agy Co'), "legacy AGY path must keep working");
  });

  it("filters the active workbench by todo while accepting the legacy acceptance alias", () => {
    const deliverable = (name: string, patch: Partial<WorkerDeliverableSummary> = {}): WorkerDeliverableSummary => ({
      worker_name: name, branch: "sw/main", target_branch: "main", head_sha: "abc1234",
      dirty: false, dirty_files: [], latest_review: null, reviewed_sha: null,
      needs_independent_reviewer: false, sha_matches: true, stale: false, ...patch,
    });
    const workers = [
      makeWorker({ name: "author-submitted", deliverable_state: "submitted" }),
      makeWorker({ name: "author-merged", deliverable_state: "merged", merged_count: 2 }),
      makeWorker({ name: "author-draft-dirty", deliverable_state: "draft" }),
      makeWorker({ name: "author-retired", deliverable_state: "submitted", seat_state: "retired" }),
      makeWorker({ name: "author-superseded", deliverable_state: "merged", seat_state: "superseded" }),
      makeWorker({ name: "author-approval", pending_approval_count: 1 }),
      makeWorker({ name: "author-working", state: "working" }),
      makeWorker({ name: "author-error", state: "error" }),
      makeWorker({ name: "verifier-active", role: "verifier", assignment_state: "active" }),
      makeWorker({ name: "verifier-done", role: "verifier", assignment_state: "completed", assignment_verdict: "pass" }),
      makeWorker({ name: "killed-seat", state: "killed" }),
    ];
    const snap = makeSnapshot({
      workers,
      deliverables: {
        "author-merged": deliverable("author-merged", { lifecycle_state: "merged", merged_count: 2 }),
        "author-draft-dirty": deliverable("author-draft-dirty", { lifecycle_state: "draft", dirty: true, dirty_files: ["src/a.ts"] }),
        "author-superseded": deliverable("author-superseded", { lifecycle_state: "merged" }),
      },
    });

    assert.equal(normalizeWorkbenchFilter("acceptance"), "todo");
    assert.equal(normalizeWorkbenchFilter("running"), "running");
    assert.equal(normalizeWorkbenchFilter("nonsense"), "all");

    assert.deepEqual(
      filterWorkersByStatus(workers, "todo", snap).map((w) => w.name).sort(),
      ["author-approval", "author-draft-dirty", "author-error", "author-submitted", "author-working", "verifier-active"],
    );
    assert.equal(filterWorkersByStatus(workers, "todo", snap).some((w) => w.name === "author-retired"), false);
    assert.equal(filterWorkersByStatus(workers, "todo", snap).some((w) => w.name === "verifier-done"), false);
    assert.equal(filterWorkersByStatus(workers, "all", snap).some((w) => w.name === "killed-seat"), false);
    assert.equal(workerSeatFinished(workers.find((w) => w.name === "author-merged")!, snap), true);
    assert.deepEqual(workerLifecycleBadge(workers.find((w) => w.name === "author-merged")!, snap), { key: "merged", count: 2 });
  });

  it("renders role-aware multi-round merge badges instead of a generic acceptance badge", () => {
    const workers = [
      makeWorker({
        name: "author-merged", deliverable_state: "merged", merged_count: 2,
        usage: makeWorker({ name: "author-merged" }).usage,
      }),
      makeWorker({ name: "author-resubmitted", deliverable_state: "submitted", merged_count: 1 }),
      makeWorker({ name: "author-approved", deliverable_state: "approved" }),
      makeWorker({ name: "verifier-returned", role: "verifier", assignment_state: "completed", assignment_verdict: "fail" }),
      makeWorker({ name: "researcher-live", role: "researcher", assignment_state: "active" }),
    ];
    const snap = makeSnapshot({ workers });
    const html = renderCompanyOverview(snap, {
      filter: "all", officeExpanded: false, showOffice: false, animated: false,
      selectedName: null, readOnly: false,
    });
    assert.ok(html.includes("已合入 ×2"));
    assert.ok(html.includes("已合入 ×1 · 新改动待审"));
    assert.ok(html.includes("审校通过·待合入"));
    assert.ok(html.includes("已退回"));
    assert.ok(html.includes("调研中"));
    assert.equal(html.includes("待验收"), false, "the generic acceptance badge must be gone");
  });

  it("shows a waiting writer's dirty, unsubmitted draft as a distinct lifecycle badge", () => {
    const worker = makeWorker({ name: "author-unsubmitted", state: "waiting", deliverable_state: "draft" });
    const snap = makeSnapshot({
      workers: [worker],
      deliverables: {
        [worker.name]: {
          worker_name: worker.name, branch: "sw/main", target_branch: "main", head_sha: "abc1234",
          dirty: true, dirty_files: ["src/a.ts"], latest_review: null, reviewed_sha: null,
          needs_independent_reviewer: false, sha_matches: true, stale: false, lifecycle_state: "draft",
        },
      },
    });
    assert.deepEqual(workerLifecycleBadge(worker, snap), { key: "unsubmitted_draft", count: null });
    const html = renderCompanyOverview(snap, {
      filter: "all", officeExpanded: false, showOffice: false, animated: false,
      selectedName: null, studioPeekWorker: null, readOnly: false,
    });
    assert.ok(html.includes("未提交草稿"));
  });

  it("switches finished swarms to read-only review tabs and keeps killed early seats visible", () => {
    const base = makeSnapshot();
    const workers = [
      makeWorker({ name: "author-early", deliverable_state: "merged", merged_count: 1 }),
      makeWorker({ name: "author-killed", state: "killed" }),
      makeWorker({ name: "author-retired", seat_state: "retired" }),
      makeWorker({ name: "verifier-old", role: "verifier", assignment_state: "completed", assignment_verdict: "pass" }),
      makeWorker({ name: "verifier-aborted", role: "verifier", assignment_state: "aborted" }),
    ];
    const snap: DashboardSnapshot = {
      ...base,
      swarm: { ...base.swarm!, status: "done" },
      workers,
      active_risks: [],
    };
    assert.equal(normalizeReviewTab("retired"), "retired");
    assert.equal(normalizeReviewTab("weird"), "all");
    assert.deepEqual(
      filterWorkersForReviewTab(workers, "all", snap).map((w) => w.name),
      ["author-early", "author-killed", "author-retired", "verifier-old", "verifier-aborted"],
    );
    assert.equal(filterWorkersForReviewTab(workers, "retired", snap).some((w) => w.name === "author-killed"), true);

    const html = renderCompanyOverview(snap, {
      filter: "all", officeExpanded: false, showOffice: false, animated: false,
      selectedName: null, readOnly: true, reviewTab: "all",
    });
    assert.ok(html.includes('data-action="set-review-tab"'));
    assert.ok(html.includes('data-review-tab="deliverables"'));
    assert.ok(html.includes('data-review-tab="reviews"'));
    assert.ok(html.includes('data-review-tab="retired"'));
    assert.ok(html.includes('data-action="open-new-wave"'));
    assert.ok(html.includes('data-worker="author-killed"'), "killed early seats must remain visible in review");
    assert.equal(html.includes('data-action="set-workbench-filter"'), false, "active filters must hide in review mode");
    assert.equal(html.includes('data-action="finish-swarm"'), false, "write actions must hide in review mode");
    const closedWave = (gc_status: "pending_manual" | "clean", canManageTeam: boolean) => renderCompanyOverview({
      ...snap, swarm: { ...snap.swarm!, gc_status, closing_state: "closed" },
    }, { filter: "all", officeExpanded: false, showOffice: false, animated: false, selectedName: null, readOnly: true, canManageTeam });
    assert.match(closedWave("pending_manual", true), /data-action="gc-swarm"/);
    assert.doesNotMatch(closedWave("pending_manual", true), /data-action="finish-swarm/);
    assert.doesNotMatch(closedWave("pending_manual", false), /data-action="gc-swarm"/, "history remains read-only");
    assert.doesNotMatch(closedWave("clean", true), /data-action="gc-swarm"/);

    const detail = renderEmployeeDetail(
      makeDetailState({ readOnly: true }),
      workers.find((w) => w.name === "author-early")!,
      snap,
    );
    assert.ok(detail.includes("disabled"), "write buttons stay disabled in review mode");
  });

  it("suppresses fabricated risks on an explicit empty active_risks list and escapes live risks", () => {
    const backend = {
      backend: "codex" as const, installed: 1, binary_path: null, version: null, supports_acp: 1,
      supports_headless: 1, supports_resume: 1, supports_exact_usage: 1, cooldown_until: Date.now() + 60_000,
      cooldown_reason: "quota", last_checked_at: Date.now(),
    };
    const base = makeSnapshot({ backends: [backend] });
    const snapshot: DashboardSnapshot = {
      ...base,
      workers: [
        makeWorker({ name: "auditor-1", deliverable_state: "merged" }),
        makeWorker({ name: "verifier", role: "verifier", assignment_state: "completed", assignment_verdict: "pass" }),
      ],
      board_tail: [boardMessage(1, "review_fail", "verifier"), boardMessage(2, "blocked", "auditor-1")],
      active_risks: [],
    };
    const suppressed = renderCompanyOverview(snapshot, {
      filter: "all", officeExpanded: false, showOffice: false, animated: false,
      selectedName: null, readOnly: false,
    });
    assert.equal(suppressed.includes("risk-banner"), false, "explicit [] must suppress the risk banner");
    assert.equal(buildSwarmRiskSummary(snapshot).explicit, true);

    const risky: DashboardSnapshot = {
      ...snapshot,
      active_risks: [{ id: "r1", kind: "review_failed", worker_name: "auditor-1", seq: 7, summary: '<img src=x onerror="alert(1)">' }],
    };
    const shown = renderCompanyOverview(risky, {
      filter: "all", officeExpanded: false, showOffice: false, animated: false,
      selectedName: null, readOnly: false,
    });
    assert.ok(shown.includes("risk-banner"));
    assert.ok(shown.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
    assert.equal(shown.includes('<img src=x onerror="alert(1)">'), false);

    assert.equal(isBoardRiskResolved(snapshot.board_tail[0]!, snapshot), true, "verifier pass settles its old review_fail");
    assert.equal(isBoardRiskResolved(snapshot.board_tail[1]!, snapshot), true, "merged author settles its old blocked post");
  });

  it("renders replayed and dual diffs and falls back to repo_root after the worktree is reclaimed", () => {
    const worker = makeWorker({ name: "auditor-1" });
    const deliverable: WorkerDeliverableSummary = {
      worker_name: worker.name, branch: "sw/auditor", target_branch: "main", head_sha: "abc1234",
      dirty: false, dirty_files: [], latest_review: null, reviewed_sha: null,
      needs_independent_reviewer: false, sha_matches: true, stale: false, worktree_exists: false,
    };
    const snap = makeSnapshot({ workers: [worker], deliverables: { [worker.name]: deliverable } });
    const detail = (mode: "replayed" | "dual") => ({
      worker,
      turns: [],
      latest_turn_events: [],
      diff: {
        branch: "sw/auditor", stat: "1 file changed, 1 insertion(+)", files: ["src/a.ts"],
        patch_preview: "+live change", truncated: false, head_sha: "abc1234", dirty: false,
        mode, merged_count: 2,
        merged_stat: "2 files changed, 3 insertions(+), 1 deletion(-)",
        merged_files: ["src/<merged>.ts"],
        merged_patch_preview: "+<script>alert(1)</script>",
        merged_truncated: false,
      },
    });

    const replayed = renderEmployeeDetail(
      makeDetailState({ workerDetail: detail("replayed"), detailViewMode: "config", readOnly: true, showPatch: true }),
      worker,
      snap,
    );
    assert.ok(replayed.includes("已合入变更回放"));
    assert.ok(replayed.includes("已合入 2 次"));
    assert.ok(replayed.includes('data-ws="/tmp/poly-swarm"'), "file chips must fall back to repo_root");
    assert.equal(replayed.includes('data-ws="/tmp/repo"'), false);
    assert.ok(replayed.includes("+&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.equal(replayed.includes("<script>alert(1)</script>"), false);

    const dual = renderEmployeeDetail(
      makeDetailState({ workerDetail: detail("dual"), detailViewMode: "config", readOnly: true }),
      worker,
      snap,
    );
    assert.ok(dual.includes("未合入增量"));
    assert.ok(dual.includes("已合入变更回放"));
    assert.ok(dual.includes("src/&lt;merged&gt;.ts"));
  });

  it("promotes ledger risks into todo/risk and clears them when active_risks becomes empty", () => {
    const worker = makeWorker({ name: "waiting-blocked", state: "waiting" });
    const risky = makeSnapshot({
      workers: [worker],
      active_risks: [{ id: "r1", kind: "worker_blocked", worker_name: "waiting-blocked", summary: "stuck on quota" }],
    });
    assert.deepEqual(filterWorkersByStatus(risky.workers, "todo", risky).map((w) => w.name), ["waiting-blocked"]);
    assert.deepEqual(filterWorkersByStatus(risky.workers, "risk", risky).map((w) => w.name), ["waiting-blocked"]);
    assert.deepEqual(workerLifecycleBadge(worker, risky), { key: "idle", count: null });

    const cleared = { ...risky, active_risks: [] as DashboardSnapshot["active_risks"] };
    assert.deepEqual(filterWorkersByStatus(risky.workers, "todo", cleared).map((w) => w.name), []);
    assert.deepEqual(filterWorkersByStatus(risky.workers, "risk", cleared).map((w) => w.name), []);
    assert.equal(buildSwarmRiskSummary(cleared).items.length, 0);
    assert.notEqual(workbenchRiskDigest(risky), workbenchRiskDigest(cleared), "polling digest must change with risks");
  });

  it("treats merged deliverables as settled so review mode never nags for independent review", () => {
    const worker = makeWorker({ name: "author-merged", worktree_branch: "sw/author" });
    const merged: WorkerDeliverableSummary = {
      worker_name: worker.name, branch: "sw/author", target_branch: "main", head_sha: "abc1234",
      dirty: false, dirty_files: [], latest_review: boardMessage(3, "review_pass", "verifier"),
      reviewed_sha: "abc1234", needs_independent_reviewer: true, sha_matches: true, stale: false,
      lifecycle_state: "merged", merged_count: 2, worktree_exists: false,
    };
    const base = makeSnapshot({ workers: [worker], deliverables: { [worker.name]: merged }, active_risks: [] });
    const doneSnap: DashboardSnapshot = { ...base, swarm: { ...base.swarm!, status: "done" } };
    const project = projectDeliverables(doneSnap)[0]!;
    assert.equal(project.status, "merged");
    assert.equal(project.merged, true);
    assert.equal(project.mergedCount, 2);
    assert.equal(project.independentReviewNeeded, false);
    assert.equal(project.canMerge, false);

    const panel = renderDeliverablesPanel(doneSnap, true);
    assert.ok(panel.includes("已合入 ×2"));
    assert.equal(panel.includes("待独立审校"), false);
    assert.equal(panel.includes('data-action="review-candidates"'), false);
    assert.doesNotMatch(panel, /data-action="[^"]*(merge|discard|retry)/);

    const unmerged: WorkerDeliverableSummary = {
      ...merged, lifecycle_state: "submitted", merged_count: 0, latest_review: null,
      needs_independent_reviewer: true, head_sha: "def5678",
    };
    const doneUnmerged: DashboardSnapshot = {
      ...doneSnap,
      deliverables: { [worker.name]: unmerged },
    };
    assert.equal(projectDeliverables(doneUnmerged)[0]!.independentReviewNeeded, false);
    const unmergedPanel = renderDeliverablesPanel(doneUnmerged, true);
    assert.equal(unmergedPanel.includes("待独立审校"), false);
    assert.equal(unmergedPanel.includes('data-action="review-candidates"'), false);

    const mergedDetail = renderEmployeeDetail(makeDetailState({ readOnly: true }), worker, doneSnap);
    assert.ok(mergedDetail.includes('data-action="retire-worker"'));
    assert.equal(mergedDetail.includes('data-action="discard-worker"'), false, "merged seats have nothing to discard");
    const unmergedDetail = renderEmployeeDetail(makeDetailState({ readOnly: true }), worker, doneUnmerged);
    assert.ok(unmergedDetail.includes('data-action="discard-worker"'));
    assert.ok(unmergedDetail.includes('data-action="retire-worker"'));
  });

  it("resolves a verifier's review_fail when the reviewed author has already merged", () => {
    const author = makeWorker({ name: "author-x", deliverable_state: "merged" });
    const verifier = makeWorker({
      name: "grand-verifier", role: "verifier", review_of: "author-x",
      assignment_state: "completed", assignment_verdict: "fail",
    });
    const snap = makeSnapshot({
      workers: [author, verifier],
      deliverables: {
        "author-x": {
          worker_name: "author-x", branch: "sw/x", target_branch: "main", head_sha: "abc1234",
          dirty: false, dirty_files: [], latest_review: null, reviewed_sha: null,
          needs_independent_reviewer: false, sha_matches: true, stale: false,
          lifecycle_state: "merged", merged_count: 1,
        },
      },
      board_tail: [boardMessage(9, "review_fail", "grand-verifier")],
    });
    assert.equal(isBoardRiskResolved(snap.board_tail[0]!, snap), true);

    const unmerged = makeSnapshot({
      workers: [makeWorker({ name: "author-x", deliverable_state: "submitted" }), verifier],
      board_tail: [boardMessage(9, "review_fail", "grand-verifier")],
    });
    assert.equal(isBoardRiskResolved(unmerged.board_tail[0]!, unmerged), false);
  });

  it("renders the new-wave form expanded and requires explicit per-seat discard confirmation", () => {
    const base = makeSnapshot();
    const team = {
      id: "team-1", name: "Team One", goal: null, repo_root: "/tmp/poly-swarm",
      status: "paused" as const, active_swarm_id: "sw-test", created_at: 1, updated_at: 1,
    };
    const snap: DashboardSnapshot = { ...base, team, active_risks: [] };
    const collapsed = renderTeamSummaryPreview(snap, { history: false, canManage: true, busy: false });
    assert.equal(collapsed.includes('class="team-inline-form" open'), false);
    const expanded = renderTeamSummaryPreview(snap, { history: false, canManage: true, busy: false, newWaveOpen: true });
    assert.ok(expanded.includes('class="team-inline-form" open'));
    assert.ok(expanded.includes('id="team-new-wave-form"'));
    assert.ok(expanded.includes('id="team-wave-title"'));

    const blocked = [{
      worker_name: "author-x", workspace_path: "/tmp/wt", branch: "sw/x", head_sha: "abcdef1234",
      dirty: true, reason: '<script>alert(1)</script>', suggested_actions: ["merge", "discard"],
    }];
    const plain = renderCompanyOverview(snap, {
      filter: "all", officeExpanded: false, showOffice: false, animated: false,
      selectedName: null, readOnly: false, finishBlocked: blocked, finishDiscardMode: false,
    });
    assert.ok(plain.includes("关停被阻断"));
    assert.ok(plain.includes('class="swarm-close-panel" open'));
    assert.ok(plain.includes('data-action="start-finish-discard"'));
    assert.equal(plain.includes('name="finish-discard-worker"'), false);
    assert.ok(plain.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.equal(plain.includes("<script>alert(1)</script>"), false);

    const confirm = renderCompanyOverview(snap, {
      filter: "all", officeExpanded: false, showOffice: false, animated: false,
      selectedName: null, readOnly: false, finishBlocked: blocked, finishDiscardMode: true,
    });
    assert.ok(confirm.includes('name="finish-discard-worker"'));
    assert.ok(confirm.includes('data-expected-head="abcdef1234"'));
    assert.ok(confirm.includes('id="finish-discard-reason"'));
    assert.ok(confirm.includes('data-action="confirm-finish-discard"'));
    assert.ok(confirm.includes('data-action="cancel-finish-discard"'));

    assert.deepEqual(buildFinishSwarmPayload("finish", "sw-test"), { action: "finish", swarm_id: "sw-test" });
    assert.deepEqual(
      buildFinishSwarmPayload("finish", "sw-test", {
        discard: [{ worker_name: "author-x", expected_head: "abcdef1234", reason: "superseded" }],
      }),
      {
        action: "finish",
        swarm_id: "sw-test",
        discard_unmerged: [{ worker_name: "author-x", expected_head: "abcdef1234", reason: "superseded" }],
      },
    );

    const finishRequest = buildLifecycleActionRequest("finish", "sw-test", {
      discard: [{ worker_name: "author-x", expected_head: "abcdef1234", reason: "superseded" }],
      skipGc: true,
    });
    assert.equal(finishRequest.tool, "app_worker_action");
    assert.equal(finishRequest.http.method, "POST");
    assert.equal(finishRequest.http.url, "/api/worker-action");
    assert.deepEqual(finishRequest.http.body, finishRequest.args);
    assert.deepEqual(finishRequest.args, {
      action: "finish",
      swarm_id: "sw-test",
      skip_gc: true,
      discard_unmerged: [{ worker_name: "author-x", expected_head: "abcdef1234", reason: "superseded" }],
    });
    assert.equal("name" in finishRequest.args, false, "finish must not require a worker name");

    assert.deepEqual(buildLifecycleActionRequest("gc", "sw-test").args, { action: "gc", swarm_id: "sw-test" });
    assert.deepEqual(
      buildLifecycleActionRequest("retire", "sw-test", { name: "author-x", reason: "done" }).args,
      { action: "retire", swarm_id: "sw-test", name: "author-x", reason: "done" },
    );
    assert.deepEqual(
      buildLifecycleActionRequest("discard", "sw-test", {
        name: "author-x", reason: "bad approach", expectedSha: "abcdef1234",
      }).args,
      {
        action: "discard", swarm_id: "sw-test", name: "author-x",
        reason: "bad approach", expected_sha: "abcdef1234",
      },
    );
  });

  it("parses the aligned finish_blocked JSON from MCP errors and HTTP 409 bodies", () => {
    const blocked = {
      finish_blocked: [{
        worker_name: "author-x", workspace_path: "/tmp/wt", branch: "sw/x", head_sha: "abcdef1234",
        dirty: true, reason: "1 unmerged commit", suggested_actions: ["merge", "discard"],
      }],
    };
    const fromMcp = parseFinishBlockedItems(JSON.stringify(blocked));
    assert.equal(fromMcp.length, 1);
    assert.equal(fromMcp[0]!.worker_name, "author-x");
    assert.deepEqual(fromMcp[0]!.suggested_actions, ["merge", "discard"]);
    const fromHttp = parseFinishBlockedItems(`HTTP 409: ${JSON.stringify({ ok: false, ...blocked })}`);
    assert.equal(fromHttp.length, 1);
    assert.equal(fromHttp[0]!.reason, "1 unmerged commit");
    assert.deepEqual(parseFinishBlockedItems("plain text error"), []);
  });

  it("keeps a newer approved revision mergeable after an earlier wave was merged", () => {
    // The worker aggregate still carries the previous wave's merged state, but the current
    // deliverable revision is a clean approved C2 and must stay mergeable.
    const worker = makeWorker({
      name: "auditor-1", deliverable_state: "merged", merged_count: 1,
      worktree_branch: "sw/auditor", workspace_mode: "branch",
    });
    const c2: WorkerDeliverableSummary = {
      worker_name: worker.name, branch: "sw/auditor", target_branch: "main", head_sha: "c2sha",
      dirty: false, dirty_files: [], latest_review: boardMessage(8, "review_pass", "verifier"),
      reviewed_sha: "c2sha", needs_independent_reviewer: false, sha_matches: true, stale: false,
      lifecycle_state: "approved", merged_count: 1,
    };
    const snap = makeSnapshot({ workers: [worker], deliverables: { [worker.name]: c2 } });
    const project = projectDeliverables(snap)[0]!;
    assert.equal(project.merged, false, "historical merged_count must not mark the current revision merged");
    assert.equal(project.mergedCount, 1);
    assert.equal(project.status, "accepted");
    assert.equal(project.canMerge, true, "C2 approved must still be mergeable after C1 merged");
    assert.deepEqual(workerLifecycleBadge(worker, snap), { key: "approved", count: null });
    assert.equal(workerSeatFinished(worker, snap), false, "stale merged aggregate must not fold C2");
    assert.equal(isWorkerTodo(worker, snap), true);
    assert.deepEqual(filterWorkersByStatus([worker], "todo", snap).map((w) => w.name), ["auditor-1"]);
    const overview = renderCompanyOverview(snap, {
      filter: "todo", officeExpanded: false, showOffice: false, animated: false,
      selectedName: null, readOnly: false,
    });
    assert.ok(overview.includes('data-worker="auditor-1"'));
    assert.ok(overview.includes("审校通过·待合入"));
    assert.equal(overview.includes("已完成 / 已归档"), false, "C2 must stay in the active grid, not the finished fold");
    const panel = renderDeliverablesPanel(snap, false);
    assert.ok(panel.includes("审校通过"));
    assert.equal(panel.includes('data-action="review-candidates"'), false);
    const safeMergeTag = /<button[^>]*data-action="safe-merge"[^>]*>/.exec(panel)?.[0] ?? "";
    assert.ok(safeMergeTag.length > 0);
    assert.equal(safeMergeTag.includes("disabled"), false, "safe-merge must stay enabled for C2");
  });

  it("puts the seat map first on the workbench and respects the office visibility preference", () => {
    const base = makeSnapshot();
    const options = { filter: "all" as const, officeExpanded: true, showOffice: true, animated: false, selectedName: null, readOnly: false };
    for (const status of ["active", "done"] as const) {
      const snap = { ...base, swarm: { ...base.swarm!, status } };
      assert.match(renderCompanyOverview(snap, options), /^<div[^>]*>\s*<section class="panel-card office-panel">/);
      assert.doesNotMatch(renderCompanyOverview(snap, { ...options, showOffice: false }), /class="panel-card office-panel"/);
    }
  });

  it("hides the new-wave CTA when the current wave is only read-only history", () => {
    const base = makeSnapshot();
    const done: DashboardSnapshot = { ...base, swarm: { ...base.swarm!, status: "done" }, active_risks: [] };
    const options = {
      filter: "all" as const, officeExpanded: false, showOffice: false, animated: false,
      selectedName: null, readOnly: true,
    };
    assert.ok(renderCompanyOverview(done, { ...options, canManageTeam: true }).includes('data-action="open-new-wave"'));
    const history = renderCompanyOverview(done, { ...options, canManageTeam: false });
    assert.equal(history.includes('data-action="open-new-wave"'), false);
    assert.ok(history.includes("历史回看"));
  });

  it("shows all enabled role templates cross-role, keeps unavailable options clearable, and warns on protected/readonly combinations", () => {
    const prior = getPreferences();
    try {
      hydratePreferences({ ...prior, language: "zh-CN" });
      const mkId = (id: string, base_role: ResolvedDispatchIdentity["base_role"], enabled = true): ResolvedDispatchIdentity => ({
        id,
        label: id,
        base_role,
        capability: base_role === "verifier" ? "verifier" : base_role === "researcher" ? "research" : "author",
        enabled,
        builtin: true,
        source: "builtin",
        weight: 100,
        field_sources: {},
      });
      const identities = {
        verifier: mkId("verifier", "verifier", true),
        "frontend-author": mkId("frontend-author", "author", true),
        "retired-tpl": mkId("retired-tpl", "researcher", false),
      };
      const baseDraft = {
        mode: "edit" as const, id: "st-1", name: "Worker", title: "Dev", avatar: "ruolan" as const,
        backend: "codex" as const, model: "gpt-6.2-sol", effort: "high",
        role: "author" as const, capability: "author" as const, identity_id: "verifier", bio: "", enabled: true,
      };
      const writableWithProtected = renderStaffEditorModal({
        draft: baseDraft, catalog: {}, busy: false, loadingModels: false, identities,
      });
      assert.ok(writableWithProtected.includes('value="verifier" selected'));
      assert.ok(writableWithProtected.includes('value="frontend-author"'));
      assert.equal(writableWithProtected.includes('value="retired-tpl"'), false);
      assert.ok(writableWithProtected.includes("内置只读保护"));
      assert.ok(writableWithProtected.includes("收紧为 verifier（只读）"));

      const readonlyWithWritable = renderStaffEditorModal({
        draft: { ...baseDraft, role: "verifier", identity_id: "frontend-author" },
        catalog: {}, busy: false, loadingModels: false, identities,
      });
      assert.ok(readonlyWithWritable.includes('value="frontend-author" selected'));
      assert.ok(readonlyWithWritable.includes('value="verifier"'));
      assert.ok(readonlyWithWritable.includes("不会将只读员工升级为可写"));

      const disabledHistory = renderStaffEditorModal({
        draft: { ...baseDraft, identity_id: "retired-tpl" },
        catalog: {}, busy: false, loadingModels: false, identities,
      });
      assert.ok(disabledHistory.includes('value=""'));
      assert.ok(disabledHistory.includes('value="retired-tpl" selected'));
      assert.ok(disabledHistory.includes("已停用或不存在"));
    } finally {
      hydratePreferences(prior);
    }
  });

  it("renders all 10 shared avatars including East Asian characters while isolating the 5-seat studio pool", () => {
    const prior = getPreferences();
    try {
      hydratePreferences({ ...prior, language: "zh-CN" });
      assert.equal(STAFF_AVATAR_IDS.length, 10);
      assert.equal(STUDIO_CLASSIC_AVATAR_IDS.length, 5);
      assert.equal(EAST_ASIAN_AVATAR_IDS.length, 5);
      for (const id of EAST_ASIAN_AVATAR_IDS) {
        const uri = EAST_ASIAN_AVATAR_URIS[id];
        assert.ok(uri.startsWith("data:image/svg+xml,"), `${id} must use inline SVG data URI`);
        assert.equal(uri.includes("http://") || uri.includes("https://"), false);
        const svgHtml = renderEmployeeAvatarSvg({ backend: "codex", avatar: id, name: id, size: 80 });
        assert.ok(svgHtml.includes(uri));
      }
      // Classic automatic selection stays within classic 5 pool.
      const autoHtml = renderEmployeeAvatarSvg({ backend: "codex", name: "backend-dev", role: "author", size: 40 });
      assert.ok(Object.values(STUDIO_AVATAR_URIS).some((u) => autoHtml.includes(u)));

      // Studio desk pool never yields undefined even for names matching new East Asian IDs.
      const officeAnimated = renderMiniOfficeSvg(
        EAST_ASIAN_AVATAR_IDS.map((id) => ({ name: id, backend: "codex", model: "gpt-6.2-sol", role: "author", state: "working" })),
        { animated: true },
      );
      const officeStatic = renderMiniOfficeSvg(
        EAST_ASIAN_AVATAR_IDS.map((id) => ({ name: id, backend: "codex", model: "gpt-6.2-sol", role: "author", state: "waiting" })),
        { animated: false },
      );
      assert.equal(officeAnimated.includes("undefined"), false);
      assert.equal(officeStatic.includes("undefined"), false);
      assert.ok(Object.values(STUDIO_DESK_GIFS).some((u) => officeAnimated.includes(u)));
      assert.ok(Object.values(STUDIO_DESK_STATIC_URIS).some((u) => officeStatic.includes(u)));

      const staffSnap = makeSnapshot({
        staff_roster: [
          {
            id: "st-ruolan", name: "若岚", title: "架构师", avatar: "ruolan", backend: "codex",
            model: "gpt-6.2-sol", effort: "high", role: "researcher", capability: "architect",
            enabled: true, created_at: 1, updated_at: 1,
          },
        ],
      });
      const gallery = renderGlobalStaff(staffSnap, {}, "all", "", false);
      assert.ok(gallery.includes(EAST_ASIAN_AVATAR_URIS.ruolan));

      const modal = renderStaffEditorModal({
        draft: {
          mode: "edit", id: "st-ruolan", name: "若岚", title: "架构师", avatar: "mingyuan",
          backend: "codex", model: "gpt-6.2-sol", effort: "high", role: "researcher",
          capability: "architect", identity_id: "", bio: "", enabled: true,
        },
        catalog: {}, busy: false, loadingModels: false,
      });
      for (const id of STAFF_AVATAR_IDS) {
        assert.ok(modal.includes(`data-avatar="${id}"`), `picker missing ${id}`);
      }
      assert.ok(modal.includes('data-avatar="mingyuan" aria-pressed="true"'));
      assert.ok(modal.includes("若岚") && modal.includes("子墨") && modal.includes("小满") && modal.includes("阿澈") && modal.includes("明远"));
    } finally {
      hydratePreferences(prior);
    }
  });

  it("displays CodeBuddy turn credits (known/partial/zero) and Qoder session snapshots without summing or fabricating zero", () => {
    const prior = getPreferences();
    try {
      hydratePreferences({ ...prior, language: "zh-CN" });
      const mkTurnItem = (patch: Partial<SessionTurnUsageItem>): SessionTurnUsageItem => ({
        turn_id: "t-1",
        worker_name: "w1",
        backend: "codebuddy",
        model: "hy4-preview",
        accuracy: "exact",
        status: "completed",
        trigger_seq: 1,
        prompt_preview: "run",
        uncached_input_tokens: 100,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        total_input_tokens: 100,
        output_tokens: 20,
        reasoning_tokens: 0,
        total_tokens: 120,
        cache_hit_rate: null,
        cost_usd: null,
        estimated_cost_usd: 0.001,
        duration_ms: 500,
        tool_calls_count: 1,
        created_at: 1000,
        ...patch,
      });
      const snap = makeSnapshot({
        session_turn_usages: [
          mkTurnItem({ turn_id: "cb-known-zero", backend: "codebuddy", provider_credits: 0, provider_credits_scope: "turn", provider_credits_status: "known" }),
          mkTurnItem({ turn_id: "cb-partial", backend: "codebuddy", provider_credits: 1.75, provider_credits_scope: "turn", provider_credits_status: "partial" }),
          mkTurnItem({ turn_id: "cb-missing", backend: "codebuddy", provider_credits: null, provider_credits_scope: null, provider_credits_status: null }),
          mkTurnItem({ turn_id: "qd-session-1", backend: "qoder", provider_credits: 4.5, provider_credits_scope: "session", provider_credits_status: "known" }),
          mkTurnItem({ turn_id: "qd-session-2", backend: "qoder", provider_credits: 6.0, provider_credits_scope: "session", provider_credits_status: "known" }),
          mkTurnItem({ turn_id: "qd-small-credit", backend: "qoder", provider_credits: 0.0000004, provider_credits_scope: "session", provider_credits_status: "known" }),
        ],
      });
      const html = renderSessionPeople(snap);
      assert.ok(html.includes("本轮积分 0"));
      assert.ok(html.includes("本轮积分 1.75 (部分)"));
      assert.ok(html.includes("会话累计积分 4.5"));
      assert.ok(html.includes("会话累计积分 6"));
      assert.ok(html.includes("会话累计积分 4e-7"));
      assert.equal(html.includes("10.5"), false, "Qoder session snapshots must never be summed across turns");
      // Missing turn row must not render any credit badge.
      const rowMatches = html.split('<article class="people-turn-row">').slice(1);
      assert.equal(rowMatches.length, 6);
      assert.equal(rowMatches[2]!.includes("people-turn-credits"), false);
    } finally {
      hydratePreferences(prior);
    }
  });

  it("uses the linked employee name and avatar in timeline rows while keeping event IDs scoped to the seat", () => {
    const staff: StaffRosterMember = {
      id: "staff-1", name: "若岚 <研发>", title: "", avatar: "ruolan", backend: "codex",
      model: "", role: "author", capability: "author", enabled: true, created_at: 1, updated_at: 1,
    };
    const html = renderFlowTimeline({
      workers: [makeWorker({ name: "seat-a", staff_id: staff.id }), makeWorker({ name: "historical-seat" })],
      staff_roster: [staff],
      dispatch_graph: {
        swarm_id: "sw-test", title: "Timeline", backfilled: false, edges: [], nodes: [], generated_at: 1000,
        summary: { worker_count: 2, planned_only_count: 0, actual_edge_count: 0, planned_edge_count: 0, review_pass_count: 0, review_fail_count: 0, pending_review_count: 0, fallback_count: 0, merge_count: 0 },
        timeline: [{ id: 1, swarm_id: "sw-test", from_node: "seat-a", to_node: "historical-seat", kind: "handoff", seq: null, turn_id: null, label: null, meta_json: null, created_at: 1000 }],
      },
    }, { filter: "all", actor: null, milestones: false, replayCount: null, playing: false, highlightedId: null }, false);
    assert.match(html, /data-actor="seat-a" title="若岚 &lt;研发&gt; · @seat-a"[^>]*><i class="mesh-tl-avatar"/);
    assert.match(html, /data-actor="historical-seat" title="@historical-seat"[^>]*><i class="mesh-tl-avatar"/);
    assert.equal(html.split(EAST_ASIAN_AVATAR_URIS.ruolan).length, 2, "avatar data is embedded only once");
    assert.equal(html.includes("若岚 <研发>"), false);
  });

  it("prefers linked staff names across overview, office, deliverables, blackboard, people, detail, and handles duplicates and removal", () => {
    const roster: StaffRosterMember[] = [
      { id: "st-author", name: "搬砖工 <3号>", title: "开发", avatar: "leo", backend: "agy", model: "", role: "author", capability: "author", enabled: true, created_at: 1, updated_at: 1 },
      { id: "st-verifier", name: "Terra", title: "审校", avatar: "theo", backend: "codex", model: "", role: "verifier", capability: "verifier", enabled: true, created_at: 1, updated_at: 1 },
    ];
    const snap = makeSnapshot({
      staff_roster: roster,
      workers: [
        makeWorker({ name: "auto-author-1", staff_id: "st-author", display_name: "旧快照名", role: "author", workspace_mode: "share", worktree_branch: "sw/auto-author-1" }),
        makeWorker({ name: "auto-author-2", staff_id: "st-author", display_name: "旧快照名", role: "author", backend: "codex" }),
        makeWorker({ name: "review-1", staff_id: "st-verifier", display_name: "Terra", role: "verifier", backend: "codex" }),
        makeWorker({ name: "deleted-staff-seat", staff_id: "st-removed", display_name: "已删除快照名", role: "worker" }),
        makeWorker({ name: "adhoc-seat", staff_id: null, display_name: null, role: "worker" }),
      ],
      board_tail: [
        boardMessage(1, "brief", "coordinator"),
        boardMessage(2, "done", "auto-author-1"),
        boardMessage(3, "review_pass", "review-1"),
      ],
      plan: {
        goal: { title: "Goal", line: "Line" },
        tasks: { "auto-author-1": "实现功能", "review-1": "独立审校" },
        threads: [{ id: "t1", title: "主线", goal: "交付", tasks: ["auto-author-1", "review-1"] }],
      },
      deliverables: {
        "auto-author-1": {
          worker_name: "auto-author-1", branch: "sw/auto-author-1", target_branch: "main",
          head_sha: "0123456789abcdef0123456789abcdef01234567", dirty: false, dirty_files: [],
          latest_review: boardMessage(3, "review_pass", "review-1"),
          reviewed_sha: "0123456789abcdef0123456789abcdef01234567",
          needs_independent_reviewer: false, sha_matches: true, stale: false,
        },
      },
      session_turn_usages: [
        {
          turn_id: "turn-1", worker_name: "review-1", backend: "codex", model: "gpt-6.1-terra",
          accuracy: "exact", status: "completed", trigger_seq: 1, prompt_preview: "check",
          total_input_tokens: 10, uncached_input_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 5,
          reasoning_tokens: 0, total_tokens: 15, cache_hit_rate: null, cost_usd: null,
          estimated_cost_usd: null, duration_ms: 100, tool_calls_count: 1, created_at: 1000,
        },
      ],
      secondment_history: [
        {
          swarm_id: "sw-test", worker_name: "auto-author-1", from_backend: "agy", to_backend: "codex",
          from_model: null, to_model: null, auto: true, reason: "429", seq: 2, created_at: 2000,
        },
      ],
    });

    // Latest staff_roster overrides stale worker.display_name; removed staff falls back to @seat
    assert.equal(workerDisplayName(snap.workers[0]!, roster), "搬砖工 <3号>");
    assert.equal(workerDisplayName(snap.workers[3]!, roster), "@deleted-staff-seat");
    assert.equal(workerDisplayName(snap.workers[3]!, []), "@deleted-staff-seat");
    assert.equal(workerDisplayName(snap.workers[4]!, roster), "@adhoc-seat");
    // Compact snapshot without staff_roster falls back to worker.display_name
    assert.equal(workerDisplayName(snap.workers[0]!), "旧快照名");
    assert.equal(duplicateWorkerDisplayNames(snap.workers, roster).has("搬砖工 <3号>"), true);
    assert.equal(actorDisplayName("review-1", snap), "Terra");
    assert.equal(boardSenderLabel("review-1", snap), "Terra");
    assert.equal(buildMentionLabelMap(snap.workers, roster).get("auto-author-1"), "搬砖工 <3号> (@auto-author-1)");

    const overviewHtml = renderCompanyOverview(snap, {
      filter: "all", officeExpanded: true, showOffice: true, animated: false, selectedName: "auto-author-1", readOnly: false,
    });
    assert.ok(overviewHtml.includes("搬砖工 &lt;3号&gt; (@auto-author-1)"));
    assert.ok(overviewHtml.includes("搬砖工 &lt;3号&gt; (@auto-author-2)"));
    assert.ok(overviewHtml.includes("<strong>Terra</strong>"));
    assert.ok(overviewHtml.includes("@deleted-staff-seat"));
    assert.ok(overviewHtml.includes("@adhoc-seat"));
    assert.ok(overviewHtml.includes('data-worker="auto-author-1"'));
    assert.equal(overviewHtml.includes("搬砖工 <3号>"), false);

    const officeHtml = renderMiniOfficeSvg(snap.workers, { staffRoster: roster, animated: false });
    assert.ok(officeHtml.includes("<span>搬砖工 &lt;3号&gt; (@auto-author-1)</span>"));
    assert.ok(officeHtml.includes("<span>Terra</span>"));
    assert.ok(officeHtml.includes('data-worker="review-1"'));

    const deliverablesHtml = renderDeliverablesPanel(snap, false);
    assert.ok(deliverablesHtml.includes('data-worker="auto-author-1"'));
    assert.ok(deliverablesHtml.includes("搬砖工 &lt;3号&gt; (@auto-author-1)</button>"));

    const blackboardHtml = renderBlackboardPanel(snap, "all");
    assert.ok(blackboardHtml.includes("<strong>Terra</strong>"));
    assert.ok(blackboardHtml.includes("<strong>搬砖工 &lt;3号&gt; (@auto-author-1)</strong>"));

    const okrHtml = renderOkrPanel(snap);
    assert.ok(okrHtml.includes("搬砖工 &lt;3号&gt; (@auto-author-1)"));
    assert.ok(okrHtml.includes("Terra ·"));

    const peopleHtml = renderSessionPeople(snap);
    assert.ok(peopleHtml.includes('<strong title="@review-1">Terra</strong>'));
    assert.ok(peopleHtml.includes('data-worker="auto-author-1"'));

    const detailHtml = renderEmployeeDetail({
      readOnly: false,
      workerDetail: null,
      detailViewMode: "config",
      selectedTurnId: null,
      turnEvents: [],
      chatEventPages: new Map(),
      traceFilter: "all",
      rawTraceChunks: false,
      expandedKeys: new Set(),
      showPatch: false,
    }, snap.workers[2]!, snap);
    assert.ok(detailHtml.includes('<strong title="Terra · @review-1">Terra</strong>'));
    assert.equal(detailHtml.includes("@review-1 ·"), true);
    assert.ok(detailHtml.includes('data-worker="review-1"'));
  });

  it("computes adaptive poll delays across active, idle, terminal, archive, global, and hidden states", () => {
    const workingSnap = makeSnapshot(); // has verifier in state "working"
    assert.equal(nextPollDelay(workingSnap, { hidden: false, surface: "workbench" }), POLL_ACTIVE_WORKING_MS);
    assert.equal(nextPollDelay(workingSnap, { hidden: false, surface: "inline" }), POLL_ACTIVE_WORKING_MS);

    const idleSnap = makeSnapshot({
      workers: [makeWorker({ name: "auditor-1", state: "waiting" })],
    });
    assert.equal(nextPollDelay(idleSnap, { hidden: false, surface: "workbench" }), POLL_ACTIVE_IDLE_MS);
    assert.equal(nextPollDelay(idleSnap, { hidden: false, surface: "inline" }), POLL_ACTIVE_IDLE_MS);

    // Pending approval escalates an otherwise-idle swarm to fast working cadence.
    const approvalSnap = makeSnapshot({
      workers: [makeWorker({ name: "auditor-1", state: "waiting", pending_approval_count: 1 })],
      pending_approval_count: 1,
      pending_approvals: [makeApproval({ id: "ap-1" })],
    });
    assert.equal(nextPollDelay(approvalSnap, { hidden: false, surface: "workbench" }), POLL_ACTIVE_WORKING_MS);

    // Reopenable visible terminal (done) polls at 30s; archived or read-only archive/recap stops (null).
    const doneSnap = makeSnapshot({
      swarm: { ...workingSnap.swarm!, status: "done" },
      workers: [makeWorker({ name: "auditor-1", state: "waiting" })],
    });
    assert.equal(nextPollDelay(doneSnap, { hidden: false, surface: "workbench" }), POLL_TERMINAL_REOPENABLE_MS);
    assert.equal(nextPollDelay(doneSnap, { hidden: false, surface: "inline", inlineMode: "dispatch" }), POLL_TERMINAL_REOPENABLE_MS);
    assert.equal(nextPollDelay(doneSnap, { hidden: false, surface: "workbench", readOnlyArchive: true }), null);
    assert.equal(nextPollDelay(doneSnap, { hidden: false, surface: "inline", inlineMode: "recap" }), null);

    // A projected recap snapshot still needs hydration until full terminal snapshot lands.
    const projectedDoneRecap = { ...doneSnap, projected: true };
    assert.equal(
      nextPollDelay(projectedDoneRecap, { hidden: false, surface: "inline", inlineMode: "recap" }),
      POLL_TERMINAL_REOPENABLE_MS,
    );

    const archivedSnap = makeSnapshot({
      swarm: { ...workingSnap.swarm!, status: "archived" },
      workers: [makeWorker({ name: "auditor-1", state: "waiting" })],
    });
    assert.equal(nextPollDelay(archivedSnap, { hidden: false, surface: "workbench" }), null);
    assert.equal(nextPollDelay(archivedSnap, { hidden: false, surface: "inline" }), null);

    // Global surface and no-swarm cases have separate low-frequency handling.
    assert.equal(nextPollDelay(workingSnap, { hidden: false, surface: "global" }), POLL_GLOBAL_MS);
    assert.equal(nextPollDelay(null, { hidden: false, surface: "global" }), POLL_NO_SWARM_MS);
    const noSwarmSnap = makeSnapshot({ swarm: null, workers: [] });
    assert.equal(nextPollDelay(noSwarmSnap, { hidden: false, surface: "workbench" }), POLL_NO_SWARM_MS);
    assert.equal(nextPollDelay(noSwarmSnap, { hidden: false, surface: "inline" }), POLL_TERMINAL_REOPENABLE_MS);

    // Hidden always pauses immediately.
    assert.equal(nextPollDelay(workingSnap, { hidden: true, surface: "workbench" }), null);
    assert.equal(nextPollDelay(workingSnap, { hidden: true, surface: "inline" }), null);
    assert.equal(nextPollDelay(workingSnap, { hidden: true, surface: "global" }), null);
  });

  it("enforces single-flight setTimeout scheduling, hidden zero-reads, epoch discard, and visible catch-up", async () => {
    const flush = async () => {
      await Promise.resolve();
      await new Promise((r) => setImmediate(r));
    };
    const fakeTimers = (() => {
      let now = 0;
      let nextId = 1;
      const tasks = new Map<number, { runAt: number; fn: () => void }>();
      const timers: PollSchedulerTimers = {
        setTimeout(fn, ms) {
          const id = nextId++;
          tasks.set(id, { runAt: now + ms, fn });
          return id;
        },
        clearTimeout(id) {
          tasks.delete(id as number);
        },
      };
      return {
        timers,
        pendingDelays: () => [...tasks.values()].map((t) => t.runAt - now),
        advanceBy: async (ms: number) => {
          const target = now + ms;
          while (true) {
            let earliestId: number | null = null;
            let earliestTime = Infinity;
            for (const [id, task] of tasks.entries()) {
              if (task.runAt <= target && task.runAt < earliestTime) {
                earliestTime = task.runAt;
                earliestId = id;
              }
            }
            if (earliestId === null) break;
            const task = tasks.get(earliestId)!;
            tasks.delete(earliestId);
            now = task.runAt;
            task.fn();
            await flush();
          }
          now = target;
        },
      };
    })();

    let hidden = false;
    let defer = false;
    let activeScope = "sw-1";
    let delayMs: number | null = POLL_ACTIVE_WORKING_MS;
    const fetches: Array<{ id: number; scope: string; epoch: number }> = [];
    const applied: Array<{ id: number; scope: string }> = [];
    const pendingResolvers = new Map<number, (val: { id: number; scope: string }) => void>();
    let seq = 0;

    const scheduler = createPollScheduler<{ id: number; scope: string }>({
      timers: fakeTimers.timers,
      isHidden: () => hidden,
      shouldDeferPoll: () => defer,
      getDelay: () => (hidden ? null : delayMs),
      fetch: (ctx) => {
        const id = ++seq;
        const scope = activeScope;
        fetches.push({ id, scope, epoch: ctx.epoch });
        return new Promise((resolve) => {
          pendingResolvers.set(id, resolve);
        });
      },
      isCurrent: (val) => val.scope === activeScope,
      apply: (val) => {
        applied.push(val);
      },
    });

    // 1. Burst triggers coalesce to 1 active + at most 1 trailing refresh; no timer scheduled until settled.
    const firstRun = scheduler.trigger({ fromPoll: false });
    void scheduler.trigger({ fromPoll: true });
    void scheduler.trigger({ fromPoll: false });
    void scheduler.trigger({ fromPoll: true });
    await flush();
    assert.equal(fetches.length, 1);
    assert.deepEqual(fakeTimers.pendingDelays(), []);

    pendingResolvers.get(1)!({ id: 1, scope: "sw-1" });
    await flush();
    assert.equal(fetches.length, 2, "burst coalesces to exactly one trailing refresh");
    assert.deepEqual(fakeTimers.pendingDelays(), []);

    pendingResolvers.get(2)!({ id: 2, scope: "sw-1" });
    await firstRun;
    await flush();
    assert.deepEqual(applied.map((a) => a.id), [1, 2]);
    assert.deepEqual(fakeTimers.pendingDelays(), [POLL_ACTIVE_WORKING_MS]);

    // 2. Advancing to next tick starts poll #3; hiding cancels timer & discards late #3 response.
    await fakeTimers.advanceBy(POLL_ACTIVE_WORKING_MS);
    assert.equal(fetches.length, 3);
    hidden = true;
    scheduler.setHidden(true);
    assert.deepEqual(fakeTimers.pendingDelays(), []);

    // Late response #3 resolves while hidden -> must NOT apply or schedule any new reads.
    pendingResolvers.get(3)!({ id: 3, scope: "sw-1" });
    await flush();
    await fakeTimers.advanceBy(60_000);
    assert.equal(fetches.length, 3, "zero new reads while hidden");
    assert.deepEqual(applied.map((a) => a.id), [1, 2]);

    // 3. Becoming visible triggers one immediate catch-up and resumes scheduled delay.
    hidden = false;
    scheduler.setHidden(false);
    await flush();
    assert.equal(fetches.length, 4);
    pendingResolvers.get(4)!({ id: 4, scope: "sw-1" });
    await flush();
    assert.deepEqual(applied.map((a) => a.id), [1, 2, 4]);
    assert.deepEqual(fakeTimers.pendingDelays(), [POLL_ACTIVE_WORKING_MS]);

    // 4. Rapid swarm switch bumps epoch and discards late response from previous scope.
    await fakeTimers.advanceBy(POLL_ACTIVE_WORKING_MS);
    assert.equal(fetches.length, 5);
    activeScope = "sw-2";
    scheduler.bumpEpoch();
    void scheduler.trigger({ fromPoll: false });
    await flush();
    // Resolve stale #5 AFTER switch -> discarded, while trailing #6 on sw-2 runs and applies.
    pendingResolvers.get(5)!({ id: 5, scope: "sw-1" });
    await flush();
    assert.equal(fetches.length, 6);
    pendingResolvers.get(6)!({ id: 6, scope: "sw-2" });
    await flush();
    assert.deepEqual(applied.map((a) => a.id), [1, 2, 4, 6]);

    // 5. Interaction deferral defers background poll without blocking explicit refresh.
    defer = true;
    await fakeTimers.advanceBy(POLL_ACTIVE_WORKING_MS);
    assert.equal(fetches.length, 6, "background poll deferred during active user input/scroll");
    assert.deepEqual(fakeTimers.pendingDelays(), [POLL_INTERACTION_DEFER_MS]);
    defer = false;
    scheduler.dispose();
  });

  it("gates worker detail fetches by semantic changes, streams live turn events, and catches up tail on working->idle", () => {
    const ev = (id: number, turnId = "turn-1"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-test",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: `ev-${id}`,
      meta_json: null,
      created_at: 1000 + id,
    });
    const turn1Running = makeTurn({ id: "turn-1", status: "running", ended_at: null });
    const baseWorker = makeWorker({
      name: "auditor-1",
      state: "working",
      latest_turn: turn1Running,
      latest_event: ev(5),
      usage: {
        key: "auditor-1", turns: 1, input_tokens: 10, output_tokens: 5, reasoning_tokens: 0,
        cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: 15, cost_usd: 0,
        duration_ms: 100, tool_calls_count: 1, exact_turns: 1, hook_turns: 0, estimated_turns: 0,
      },
    });
    const snap1 = makeSnapshot({ workers: [baseWorker] });
    const detail1: WorkerDetailPayload = {
      worker: baseWorker,
      turns: [turn1Running],
      latest_turn_events: [ev(1), ev(2), ev(3), ev(4), ev(5)],
      diff: null,
    };

    // Initial hydration fetches detail.
    const initialPlan = planWorkerDetailSync({
      snapshot: snap1,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: null,
      currentSwarmId: "sw-test",
      lastSyncedDetailKey: null,
      previousWorkerState: null,
      selectedTurnId: null,
      knownTurnEventTailId: 0,
    });
    assert.equal(initialPlan.fetchDetail, true);
    assert.equal(initialPlan.fetchTurnEvents, false);

    // Same snapshot with nothing changed -> neither detail nor turn-events.
    const unchangedPlan = planWorkerDetailSync({
      snapshot: snap1,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: detail1,
      currentSwarmId: "sw-test",
      lastSyncedDetailKey: initialPlan.detailKey,
      previousWorkerState: "working",
      selectedTurnId: "turn-1",
      knownTurnEventTailId: 5,
    });
    assert.equal(unchangedPlan.fetchDetail, false);
    assert.equal(unchangedPlan.fetchTurnEvents, false);

    // Only latest_event advances while working -> incremental turn events ONLY, NO full detail.
    const snapWithNewEvent = makeSnapshot({
      workers: [{ ...baseWorker, latest_event: ev(9) }],
    });
    const streamPlan = planWorkerDetailSync({
      snapshot: snapWithNewEvent,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: detail1,
      currentSwarmId: "sw-test",
      lastSyncedDetailKey: initialPlan.detailKey,
      previousWorkerState: "working",
      selectedTurnId: "turn-1",
      knownTurnEventTailId: 5,
    });
    assert.equal(streamPlan.fetchDetail, false);
    assert.equal(streamPlan.fetchTurnEvents, true);
    assert.equal(streamPlan.turnId, "turn-1");
    assert.equal(streamPlan.afterEventId, 5);
    assert.equal(streamPlan.isCatchUp, false);

    // Inspecting a historical turn does NOT auto-poll live turn events.
    const historyTurnPlan = planWorkerDetailSync({
      snapshot: snapWithNewEvent,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: detail1,
      currentSwarmId: "sw-test",
      lastSyncedDetailKey: initialPlan.detailKey,
      previousWorkerState: "working",
      selectedTurnId: "turn-0",
      knownTurnEventTailId: 5,
    });
    assert.equal(historyTurnPlan.fetchDetail, false);
    assert.equal(historyTurnPlan.fetchTurnEvents, false);

    // New turn / approval / deliverable dirty change triggers full detail.
    const snapNewTurn = makeSnapshot({
      workers: [{ ...baseWorker, latest_turn: makeTurn({ id: "turn-2", status: "running" }), usage: { ...baseWorker.usage, turns: 2 } }],
    });
    assert.equal(
      planWorkerDetailSync({
        snapshot: snapNewTurn,
        selectedWorkerName: "auditor-1",
        detailVisible: true,
        currentDetail: detail1,
        currentSwarmId: "sw-test",
        lastSyncedDetailKey: initialPlan.detailKey,
        previousWorkerState: "working",
        selectedTurnId: "turn-1",
        knownTurnEventTailId: 9,
      }).fetchDetail,
      true,
    );

    const snapApproval = makeSnapshot({
      workers: [{ ...baseWorker, pending_approval_count: 1 }],
      pending_approval_count: 1,
      pending_approvals: [makeApproval({ id: "ap-99" })],
    });
    assert.equal(
      planWorkerDetailSync({
        snapshot: snapApproval,
        selectedWorkerName: "auditor-1",
        detailVisible: true,
        currentDetail: detail1,
        currentSwarmId: "sw-test",
        lastSyncedDetailKey: initialPlan.detailKey,
        previousWorkerState: "working",
        selectedTurnId: "turn-1",
        knownTurnEventTailId: 9,
      }).fetchDetail,
      true,
    );

    // Same HEAD sha, worktree becomes dirty -> must trigger full detail!
    const deliverableBase: WorkerDeliverableSummary = {
      worker_name: "auditor-1",
      branch: "sw/auditor-1",
      target_branch: "main",
      head_sha: "abcdef123456",
      dirty: false,
      dirty_files: [],
      latest_review: null,
      reviewed_sha: null,
      needs_independent_reviewer: true,
      sha_matches: false,
      stale: false,
    };
    const snapCleanDel = makeSnapshot({
      workers: [baseWorker],
      deliverables: { "auditor-1": deliverableBase },
    });
    const cleanKey = planWorkerDetailSync({
      snapshot: snapCleanDel,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: detail1,
      currentSwarmId: "sw-test",
      lastSyncedDetailKey: null,
      previousWorkerState: "working",
      selectedTurnId: "turn-1",
      knownTurnEventTailId: 5,
    }).detailKey;
    const snapDirtySameHead = makeSnapshot({
      workers: [baseWorker],
      deliverables: {
        "auditor-1": { ...deliverableBase, dirty: true, dirty_files: ["src/ui/app.ts"] },
      },
    });
    assert.equal(
      planWorkerDetailSync({
        snapshot: snapDirtySameHead,
        selectedWorkerName: "auditor-1",
        detailVisible: true,
        currentDetail: detail1,
        currentSwarmId: "sw-test",
        lastSyncedDetailKey: cleanKey,
        previousWorkerState: "working",
        selectedTurnId: "turn-1",
        knownTurnEventTailId: 5,
      }).fetchDetail,
      true,
    );

    // working -> idle transition triggers detail and bounded tail catch-up when events exceed 500-row detail slice.
    const turn1Done = makeTurn({ id: "turn-1", status: "completed", ended_at: 5000 });
    const idleWorker: WorkerSummary = {
      ...baseWorker,
      state: "waiting",
      latest_turn: turn1Done,
      latest_event: ev(620),
    };
    const snapIdle = makeSnapshot({ workers: [idleWorker] });
    const idlePlan = planWorkerDetailSync({
      snapshot: snapIdle,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: detail1,
      currentSwarmId: "sw-test",
      lastSyncedDetailKey: initialPlan.detailKey,
      previousWorkerState: "working",
      selectedTurnId: "turn-1",
      knownTurnEventTailId: 580,
    });
    assert.equal(idlePlan.fetchDetail, true);

    const detailSlice500: WorkerDetailPayload = {
      worker: idleWorker,
      turns: [turn1Done],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => ev(i + 1)),
      diff: null,
    };
    const catchUp = planDetailPostSyncCatchUp({
      worker: idleWorker,
      detail: detailSlice500,
      selectedTurnId: "turn-1",
      previousTailId: 580,
      forceResetTurn: false,
      previousWorkerState: "working",
    });
    assert.equal(catchUp.useDetailEvents, false, "must keep streamed events 501..580 rather than truncating back to 500");
    assert.equal(catchUp.catchUpAfterId, 580);
    assert.equal(catchUp.targetEventId, 620);
  });

  it("bounds chatEventPages by entries, count, and bytes while keeping forward cursor and incomplete status", () => {
    const mkEv = (id: number, turnId: string, size = 40): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-test",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: "x".repeat(size),
      meta_json: null,
      created_at: 1000 + id,
    });

    const pages = new Map<string, ChatEventPageEntry>();
    const cursors = new Map<string, number>();

    // Limits: max 2 turns, max 5 events per turn, max 8 total events, pageSize 4.
    const limits = {
      maxPages: 2,
      maxEventsPerTurn: 5,
      maxEventsTotal: 8,
      maxTotalBytes: 100_000,
      pageSize: 4,
    };

    const page1: ChatEventPageEntry = { events: [mkEv(1, "t1"), mkEv(2, "t1")], loading: false, complete: false };
    pages.set("t1", page1);
    const r1 = applyChatEventBatch(
      pages,
      cursors,
      "t1",
      page1,
      [mkEv(3, "t1"), mkEv(4, "t1"), mkEv(5, "t1"), mkEv(6, "t1")], // full page (4 === pageSize)
      limits,
    );
    assert.equal(r1.complete, false, "full page hitting per-turn cap must stay incomplete");
    assert.equal(r1.hitLimit, true);
    assert.equal(r1.cursor, 6);
    assert.deepEqual(page1.events.map((e) => e.id), [2, 3, 4, 5, 6]);

    // Byte-cap truncation mid-batch even when batch.length < pageSize must NOT mark complete: true!
    const byteLimits = {
      maxPages: 2,
      maxEventsPerTurn: 100,
      maxEventsTotal: 100,
      maxTotalBytes: estimateEventBytes(mkEv(10, "t2", 200)) * 2 + 10,
      pageSize: 10,
    };
    const page2: ChatEventPageEntry = { events: [], loading: false, complete: false };
    pages.set("t2", page2);
    const r2 = applyChatEventBatch(
      pages,
      cursors,
      "t2",
      page2,
      [mkEv(10, "t2", 200), mkEv(11, "t2", 200), mkEv(12, "t2", 200)], // 3 < pageSize(10), but byte cap stops at 2!
      byteLimits,
    );
    assert.equal(r2.complete, false, "truncated mid-batch must NOT be marked complete");
    assert.equal(r2.cursor, 11);
    assert.deepEqual(page2.events.map((e) => e.id), [10, 11]);

    // Adding a 3rd turn evicts oldest turn (t1) under maxPages = 2.
    const page3: ChatEventPageEntry = { events: [], loading: false, complete: false };
    pages.set("t3", page3);
    const r3 = applyChatEventBatch(pages, cursors, "t3", page3, [mkEv(20, "t3")], limits);
    assert.equal(r3.complete, true);
    assert.equal(pages.has("t1"), false);
    assert.equal(cursors.has("t1"), false);
    assert.equal(pages.size, 2);

    // Clearing removes both pages and cursors.
    clearChatEventCache(pages, cursors);
    assert.equal(pages.size, 0);
    assert.equal(cursors.size, 0);
  });

  it("produces compact diff digests without embedding full patch bodies while detecting patch edits", () => {
    const diffA: WorkspaceDiffResult = {
      branch: "sw/a",
      target_branch: "main",
      head_sha: "1111aaaa",
      dirty: true,
      dirty_files: ["src/a.ts"],
      files: ["src/a.ts"],
      stat: "1 file changed, 1 insertion(+)",
      patch_preview: "diff --git a/src/a.ts b/src/a.ts\n+const secret = 'UNIQUE_PATCH_MARKER_A';\n",
      truncated: false,
    };
    const diffB: WorkspaceDiffResult = {
      ...diffA,
      patch_preview: "diff --git a/src/a.ts b/src/a.ts\n+const secret = 'UNIQUE_PATCH_MARKER_B';\n",
    };
    const sigA = compactDiffDigest(diffA);
    const sigB = compactDiffDigest(diffB);
    assert.equal(sigA.includes("UNIQUE_PATCH_MARKER_A"), false);
    assert.notEqual(sigA, sigB);
    assert.equal(compactDiffDigest(null), "");
  });

  it("resumes polling cadence after epoch-bumped transition failure, abort, or team switch", async () => {
    let nextTimerId = 1;
    const scheduled = new Map<number, () => void>();
    const timers: PollSchedulerTimers = {
      setTimeout: (fn) => {
        const id = nextTimerId++;
        scheduled.set(id, fn);
        return id;
      },
      clearTimeout: (id) => {
        scheduled.delete(Number(id));
      },
    };
    const fetches: Array<{ forceDetail: boolean; epoch: number }> = [];
    const scheduler = createPollScheduler({
      timers,
      isHidden: () => false,
      getDelay: () => 5000,
      fetch: async (ctx) => {
        fetches.push({ forceDetail: ctx.forceDetail, epoch: ctx.epoch });
        return ctx.epoch;
      },
      isCurrent: () => true,
      apply: async () => {},
    });

    scheduler.scheduleNext();
    assert.equal(scheduler.hasTimer, true);

    // Simulate manageTeam failing or aborting early after bumpEpoch().
    scheduler.bumpEpoch();
    assert.equal(scheduler.hasTimer, false);
    resumeSchedulerAfterTransition(scheduler, false);
    assert.equal(scheduler.hasTimer, true, "failed/aborted switch must re-arm poll timer");

    const retryId = [...scheduled.keys()][0]!;
    scheduled.get(retryId)!();
    scheduled.delete(retryId);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fetches.length, 1);
    assert.equal(scheduler.hasTimer, true);

    // Simulate successful team switch forcing immediate detail-synced refresh.
    scheduler.bumpEpoch();
    resumeSchedulerAfterTransition(scheduler, true);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fetches.length, 2);
    assert.equal(fetches[1]!.forceDetail, true);
    assert.equal(scheduler.hasTimer, true);

    scheduler.dispose();
  });

  it("preserves higher inline streamed turn cursor when truncated 500-row detail arrives and schedules catch-up", () => {
    const mkEv = (id: number, turnId = "turn-live"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-test",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: `line-${id}`,
      meta_json: null,
      created_at: 1000 + id,
    });
    const turn = makeTurn({ id: "turn-live", status: "completed", ended_at: 5000 });
    const worker = makeWorker({
      name: "auditor-1",
      state: "waiting",
      latest_turn: turn,
      latest_event: mkEv(620),
    });
    const detail500: WorkerDetailPayload = {
      worker,
      turns: [turn],
      latest_turn_events: Array.from({ length: 500 }, (_, idx) => mkEv(idx + 1)),
      diff: null,
    };

    // Already streamed up to 580 on inline; loadDetail must not regress back to 500 and must catch up to 620.
    const planMore = planDetailPostSyncCatchUp({
      worker,
      detail: detail500,
      selectedTurnId: "turn-live",
      previousTailId: 580,
      forceResetTurn: false,
      previousWorkerState: "working",
    });
    assert.equal(planMore.useDetailEvents, false);
    assert.equal(planMore.catchUpAfterId, 580);
    assert.equal(planMore.targetEventId, 620);

    // If snapshot is also at 580, keep 580 without redundant catch-up.
    const planUpToDate = planDetailPostSyncCatchUp({
      worker: { ...worker, latest_event: mkEv(580) },
      detail: detail500,
      selectedTurnId: "turn-live",
      previousTailId: 580,
      forceResetTurn: false,
      previousWorkerState: "waiting",
    });
    assert.equal(planUpToDate.useDetailEvents, false);
    assert.equal(planUpToDate.catchUpAfterId, null);
  });

  it("keeps and retries pendingCatchUp across idle polls when catch-up fails or hits batch cap", () => {
    const turnDone = makeTurn({ id: "turn-1", status: "completed", ended_at: 5000 });
    const idleWorker = makeWorker({
      name: "auditor-1",
      state: "waiting",
      latest_turn: turnDone,
      latest_event: {
        id: 1200,
        turn_id: "turn-1",
        swarm_id: "sw-test",
        worker_name: "auditor-1",
        seq_in_turn: 1200,
        kind: "text",
        title: null,
        content: "done",
        meta_json: null,
        created_at: 2200,
      },
    });
    const snap = makeSnapshot({ workers: [idleWorker] });
    const detail: WorkerDetailPayload = {
      worker: idleWorker,
      turns: [turnDone],
      latest_turn_events: [],
      diff: null,
    };
    const syncedKey = planWorkerDetailSync({
      snapshot: snap,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: detail,
      currentSwarmId: "sw-test",
      lastSyncedDetailKey: null,
      previousWorkerState: "waiting",
      selectedTurnId: "turn-1",
      knownTurnEventTailId: 500,
    }).detailKey;

    // Even when detailKey matches and previousWorkerState is already waiting (after batch cap or RPC error),
    // pendingCatchUp schedules catch-up from max(knownTurnEventTailId, pendingCatchUp.afterEventId).
    const retryPlan = planWorkerDetailSync({
      snapshot: snap,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: detail,
      currentSwarmId: "sw-test",
      lastSyncedDetailKey: syncedKey,
      previousWorkerState: "waiting",
      selectedTurnId: "turn-1",
      knownTurnEventTailId: 500,
      pendingCatchUp: { turnId: "turn-1", afterEventId: 1000, targetEventId: 1200 },
      turnEventsTurnId: "turn-1",
      turnFullLoadInFlightTurnId: null,
    });
    assert.equal(retryPlan.fetchDetail, false);
    assert.equal(retryPlan.fetchTurnEvents, true);
    assert.equal(retryPlan.isCatchUp, true);
    assert.equal(retryPlan.turnId, "turn-1");
    assert.equal(retryPlan.afterEventId, 1000);

    // Once pendingCatchUp is cleared after reaching end, subsequent idle polls stop fetching turn events.
    const settledPlan = planWorkerDetailSync({
      snapshot: snap,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: detail,
      currentSwarmId: "sw-test",
      lastSyncedDetailKey: syncedKey,
      previousWorkerState: "waiting",
      selectedTurnId: "turn-1",
      knownTurnEventTailId: 1200,
      pendingCatchUp: null,
      turnEventsTurnId: "turn-1",
      turnFullLoadInFlightTurnId: null,
    });
    assert.equal(settledPlan.fetchTurnEvents, false);
  });

  it("blocks incremental turn event polling while switching turns or before target turn buffer matches", () => {
    const turnLive = makeTurn({ id: "turn-L", status: "running" });
    const worker = makeWorker({
      name: "auditor-1",
      state: "working",
      latest_turn: turnLive,
      latest_event: {
        id: 88,
        turn_id: "turn-L",
        swarm_id: "sw-test",
        worker_name: "auditor-1",
        seq_in_turn: 88,
        kind: "text",
        title: null,
        content: "live",
        meta_json: null,
        created_at: 3000,
      },
    });
    const snap = makeSnapshot({ workers: [worker] });
    const detail: WorkerDetailPayload = {
      worker,
      turns: [turnLive, makeTurn({ id: "turn-H", status: "completed", ended_at: 2000 })],
      latest_turn_events: [],
      diff: null,
    };
    const key = planWorkerDetailSync({
      snapshot: snap,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: detail,
      currentSwarmId: "sw-test",
      lastSyncedDetailKey: null,
      previousWorkerState: "working",
      selectedTurnId: "turn-L",
      knownTurnEventTailId: 0,
    }).detailKey;

    // While H -> L full load is in flight (turnEventsTurnId cleared to null), concurrent poll must NOT hijack.
    const duringFullLoad = planWorkerDetailSync({
      snapshot: snap,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: detail,
      currentSwarmId: "sw-test",
      lastSyncedDetailKey: key,
      previousWorkerState: "working",
      selectedTurnId: "turn-L",
      knownTurnEventTailId: 0,
      turnEventsTurnId: null,
      turnFullLoadInFlightTurnId: "turn-L",
    });
    assert.equal(duringFullLoad.fetchTurnEvents, false);
    assert.equal(duringFullLoad.reloadTurnEvents, false);

    // If first full load failed (turnEventsTurnId remains null) or buffer belongs to turn-H while unlocked,
    // trigger a clean full reload from 0 rather than appending incremental delta or deadlocking.
    const failedFirstLoad = planWorkerDetailSync({
      snapshot: snap,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: detail,
      currentSwarmId: "sw-test",
      lastSyncedDetailKey: key,
      previousWorkerState: "working",
      selectedTurnId: "turn-L",
      knownTurnEventTailId: 0,
      turnEventsTurnId: null,
      turnFullLoadInFlightTurnId: null,
    });
    assert.equal(failedFirstLoad.fetchTurnEvents, true);
    assert.equal(failedFirstLoad.reloadTurnEvents, true);
    assert.equal(failedFirstLoad.afterEventId, 0);

    const staleBuffer = planWorkerDetailSync({
      snapshot: snap,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: detail,
      currentSwarmId: "sw-test",
      lastSyncedDetailKey: key,
      previousWorkerState: "working",
      selectedTurnId: "turn-L",
      knownTurnEventTailId: 0,
      turnEventsTurnId: "turn-H",
      turnFullLoadInFlightTurnId: null,
    });
    assert.equal(staleBuffer.fetchTurnEvents, true);
    assert.equal(staleBuffer.reloadTurnEvents, true);
    assert.equal(staleBuffer.afterEventId, 0);

    // Once full load finishes and turnEventsTurnId === "turn-L", live incremental polling resumes.
    const ready = planWorkerDetailSync({
      snapshot: snap,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: detail,
      currentSwarmId: "sw-test",
      lastSyncedDetailKey: key,
      previousWorkerState: "working",
      selectedTurnId: "turn-L",
      knownTurnEventTailId: 80,
      turnEventsTurnId: "turn-L",
      turnFullLoadInFlightTurnId: null,
    });
    assert.equal(ready.fetchTurnEvents, true);
    assert.equal(ready.reloadTurnEvents, false);
    assert.equal(ready.turnId, "turn-L");
    assert.equal(ready.afterEventId, 80);
  });

  it("prefers loaded bounded chat window over larger initial detail slice and distinguishes reachedEnd from complete", () => {
    const mkEv = (id: number, turnId = "turn-1"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-test",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "tool_result",
      title: `tool-${id}`,
      content: `msg-${id}`,
      meta_json: null,
      created_at: 1000 + id,
    });
    const turn = makeTurn({
      id: "turn-1",
      status: "completed",
      ended_at: 5000,
      output_text: "FINAL_BOUNDED_ANSWER_VISIBLE",
    });
    const initial10 = Array.from({ length: 10 }, (_, idx) => mkEv(idx + 1));
    const window6 = Array.from({ length: 6 }, (_, idx) => mkEv(idx + 7)); // ids 7..12 (< initial10.length!)
    const worker = makeWorker({
      name: "auditor-1",
      state: "waiting",
      latest_turn: turn,
      latest_event: mkEv(12),
    });
    const detail: WorkerDetailPayload = {
      worker,
      turns: [turn],
      latest_turn_events: initial10,
      diff: null,
    };

    const pages = new Map<string, ChatEventPageEntry>([
      [
        "turn-1",
        {
          events: window6,
          loading: false,
          complete: false,
          reachedEnd: true,
          windowed: true,
          truncated: false,
        },
      ],
    ]);
    const staleOtherTurnTail = [mkEv(11, "turn-other"), mkEv(12, "turn-other")];
    const resolved = getChatEventsForTurn(
      { chatEventPages: pages, selectedTurnId: "turn-1", turnEvents: staleOtherTurnTail },
      detail,
      turn,
    );
    assert.deepEqual(resolved.map((e) => e.id), [7, 8, 9, 10, 11, 12]);

    const snap = makeSnapshot({ workers: [worker] });
    const htmlReachedEnd = renderEmployeeDetail(
      makeDetailState({ workerDetail: detail, selectedTurnId: "turn-1", chatEventPages: pages }),
      worker,
      snap,
    );
    assert.ok(htmlReachedEnd.includes("data-chat-window-notice"));
    assert.ok(!htmlReachedEnd.includes("data-action=\"load-chat-events\""), "reachedEnd must hide load-more button");
    assert.ok(htmlReachedEnd.includes("FINAL_BOUNDED_ANSWER_VISIBLE"), "reachedEnd allows final output_text");

    pages.set("turn-1", {
      events: window6,
      loading: false,
      complete: false,
      reachedEnd: false,
      windowed: false,
      truncated: true,
    });
    const htmlIncomplete = renderEmployeeDetail(
      makeDetailState({ workerDetail: detail, selectedTurnId: "turn-1", chatEventPages: pages }),
      worker,
      snap,
    );
    assert.ok(htmlIncomplete.includes("data-chat-window-notice"));
    assert.ok(htmlIncomplete.includes("data-action=\"load-chat-events\""), "incomplete truncated page keeps load-more");
    assert.ok(!htmlIncomplete.includes("FINAL_BOUNDED_ANSWER_VISIBLE"), "must defer final answer while !reachedEnd");
  });

  it("clips oversized single chat event to byte budget and separates truncated from reachedEnd", () => {
    const giantEv: WorkerEvent = {
      id: 901,
      turn_id: "turn-giant",
      swarm_id: "sw-test",
      worker_name: "auditor-1",
      seq_in_turn: 901,
      kind: "tool_result",
      title: "huge tool dump",
      content: "A".repeat(1_500_000), // > 2 MiB in UTF-16 estimateEventBytes
      meta_json: JSON.stringify({ step: 1 }),
      created_at: 2000,
    };
    assert.ok(estimateEventBytes(giantEv) > MAX_CHAT_CACHE_BYTES);

    const clippedStandalone = clipEventToByteBudget(giantEv, MAX_CHAT_CACHE_BYTES);
    assert.ok(estimateEventBytes(clippedStandalone) <= MAX_CHAT_CACHE_BYTES);
    assert.ok(clippedStandalone.content?.includes("...[truncated]"));
    assert.equal(clippedStandalone.id, 901);

    const pages = new Map<string, ChatEventPageEntry>();
    const cursors = new Map<string, number>();
    const page: ChatEventPageEntry = { events: [], loading: false, complete: false };
    pages.set("turn-giant", page);

    const res = applyChatEventBatch(pages, cursors, "turn-giant", page, [giantEv], {
      maxPages: 4,
      maxEventsPerTurn: 1000,
      maxEventsTotal: 2000,
      maxTotalBytes: MAX_CHAT_CACHE_BYTES,
      pageSize: 500,
    });
    assert.equal(page.events.length, 1);
    assert.ok(estimateEventBytes(page.events[0]!) <= MAX_CHAT_CACHE_BYTES, "retained giant event must respect byte cap");
    assert.equal(page.truncated, true);
    assert.equal(res.hitLimit, true);
    assert.equal(res.reachedEnd, true, "single final batch < pageSize reached end of server stream");
    assert.equal(res.complete, false, "clipped page must not claim complete unclipped history");
    assert.equal(res.cursor, 901);
  });

  it("triggers a single forceDetail recovery poll on PollScheduler.setHidden reopen", async () => {
    const runs: Array<{ forceDetail: boolean; skipNoopRender: boolean }> = [];
    const scheduler = createPollScheduler({
      isHidden: () => false,
      getDelay: () => null, // Even terminal swarms refresh once when forced on reopen.
      fetch: async (ctx) => {
        runs.push({ forceDetail: ctx.forceDetail, skipNoopRender: ctx.skipNoopRender });
        return ctx.epoch;
      },
      isCurrent: () => true,
      apply: async () => {},
    });

    scheduler.setHidden(true);
    scheduler.setHidden(false, { forceDetail: true, skipNoopRender: false });
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.forceDetail, true);
    assert.equal(runs[0]!.skipNoopRender, false);
    scheduler.dispose();
  });

  it("keeps terminal recap timer alive across failed catch-up retry, heals to end, then stops (plus retry cap)", async () => {
    const mkEv = (id: number, turnId = "turn-recap"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-recap",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: `msg-${id}`,
      meta_json: null,
      created_at: 1000 + id,
    });
    const turnDone = makeTurn({ id: "turn-recap", status: "completed", ended_at: 5000 });
    const worker = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-recap",
      state: "waiting",
      latest_turn: turnDone,
      latest_event: mkEv(620),
    });
    const recapSnap = makeSnapshot({
      swarm: {
        id: "sw-recap",
        title: "Recap",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "done",
        plan_json: null,
        created_at: 1000,
        updated_at: 5000,
      },
      workers: [worker],
    });
    const detail500: WorkerDetailPayload = {
      worker,
      turns: [turnDone],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };

    // Baseline recap with no pendingCatchUp stops immediately.
    assert.equal(
      nextPollDelay(recapSnap, {
        hidden: false,
        surface: "inline",
        inlineMode: "recap",
        hasPendingCatchUp: false,
      }),
      null,
    );

    // Inline already holds 381..580; loadDetail receives 500 while snapshot is at 620.
    let turnEvents: WorkerEvent[] = Array.from({ length: 200 }, (_, i) => mkEv(381 + i));
    let turnEventsTurnId: string | null = "turn-recap";
    let pendingCatchUp: PendingCatchUp | null = null;
    let calls = 0;

    let nextTimerId = 1;
    const scheduled = new Map<number, () => void>();
    const timers: PollSchedulerTimers = {
      setTimeout: (fn) => {
        const id = nextTimerId++;
        scheduled.set(id, fn);
        return id;
      },
      clearTimeout: (id) => {
        scheduled.delete(Number(id));
      },
    };

    const ctrl: TurnCatchUpController = {
      getTurnEvents: () => turnEvents,
      setTurnEvents: (next) => {
        turnEvents = next;
      },
      getTurnEventsTurnId: () => turnEventsTurnId,
      setTurnEventsTurnId: (id) => {
        turnEventsTurnId = id;
      },
      getPendingCatchUp: () => pendingCatchUp,
      setPendingCatchUp: (next) => {
        pendingCatchUp = next;
      },
      isCurrent: () => true,
      fetchTurnEvents: async (_turnId, after) => {
        calls += 1;
        if (calls === 1) throw new Error("transient rpc error");
        assert.equal(after, 580);
        return { events: Array.from({ length: 40 }, (_, i) => mkEv(581 + i)) };
      },
    };

    const syncedKey = planWorkerDetailSync({
      snapshot: recapSnap,
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: detail500,
      currentSwarmId: "sw-recap",
      lastSyncedDetailKey: null,
      previousWorkerState: "waiting",
      selectedTurnId: "turn-recap",
      knownTurnEventTailId: 580,
    }).detailKey;

    const scheduler = createPollScheduler({
      timers,
      isHidden: () => false,
      getDelay: () =>
        nextPollDelay(recapSnap, {
          hidden: false,
          surface: "inline",
          inlineMode: "recap",
          hasPendingCatchUp: Boolean(pendingCatchUp),
        }),
      fetch: async () => recapSnap,
      isCurrent: () => true,
      apply: async (snap) => {
        const plan = planWorkerDetailSync({
          snapshot: snap,
          selectedWorkerName: "auditor-1",
          detailVisible: true,
          currentDetail: detail500,
          currentSwarmId: "sw-recap",
          lastSyncedDetailKey: syncedKey,
          previousWorkerState: "waiting",
          selectedTurnId: "turn-recap",
          knownTurnEventTailId: turnEvents.at(-1)?.id ?? 0,
          pendingCatchUp,
          turnEventsTurnId,
        });
        assert.equal(plan.fetchTurnEvents, true);
        assert.equal(plan.isCatchUp, true);
        await executeBoundedTurnCatchUp(ctrl, {
          turnId: plan.turnId!,
          startAfterId: plan.afterEventId,
          targetEventId: pendingCatchUp?.targetEventId ?? null,
          maxBatches: 2,
          maxEvents: 200,
        });
      },
    });

    // Step 1: initial detail reconciliation preserves 580 and fails first catch-up attempt.
    const initialRes = await reconcilePostDetailTurnEvents(ctrl, {
      worker,
      detail: detail500,
      selectedTurnId: "turn-recap",
      previousWorkerState: "waiting",
      forceResetTurn: false,
      maxBatches: 2,
      maxEvents: 200,
    });
    assert.equal(initialRes?.failed, true);
    assert.equal(turnEvents.at(-1)?.id, 580, "must preserve streamed 580 over truncated 500 detail");
    assert.ok(pendingCatchUp, "failed catch-up must keep pendingCatchUp");

    // Step 2: scheduler stays armed even in terminal recap mode!
    scheduler.scheduleNext();
    assert.equal(scheduler.hasTimer, true, "recap must NOT stop polling while pendingCatchUp exists");

    // Step 3: next poll retries 580 -> 620, clears pendingCatchUp, and stops recap timer.
    const retryTimer = [...scheduled.keys()][0]!;
    scheduled.get(retryTimer)!();
    scheduled.delete(retryTimer);
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(turnEvents.at(-1)?.id, 620);
    assert.equal(pendingCatchUp, null);
    assert.equal(scheduler.hasTimer, false, "recap must stop once pendingCatchUp completes");
    scheduler.dispose();

    // Verify hard retry cap stops a continuously failing backend after MAX_PENDING_CATCHUP_RETRIES rounds.
    let alwaysFailPending: PendingCatchUp | null = null;
    const failCtrl: TurnCatchUpController = {
      getTurnEvents: () => [],
      setTurnEvents: () => {},
      getTurnEventsTurnId: () => "turn-fail",
      setTurnEventsTurnId: () => {},
      getPendingCatchUp: () => alwaysFailPending,
      setPendingCatchUp: (next) => {
        alwaysFailPending = next;
      },
      isCurrent: () => true,
      fetchTurnEvents: async () => {
        throw new Error("persistent error");
      },
    };
    for (let attempt = 0; attempt < MAX_PENDING_CATCHUP_RETRIES; attempt++) {
      const currentPending = failCtrl.getPendingCatchUp();
      await executeBoundedTurnCatchUp(failCtrl, {
        turnId: "turn-fail",
        startAfterId: currentPending?.afterEventId ?? 500,
        targetEventId: 620,
        maxBatches: 2,
        maxEvents: 200,
      });
    }
    assert.equal(alwaysFailPending, null, "must clear pendingCatchUp after retry budget exhausted");
  });

  it("heals H->L concurrent completion race when full load returns top 500 rows", async () => {
    const mkEv = (id: number, turnId = "turn-L"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-test",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: `evt-${id}`,
      meta_json: null,
      created_at: 2000 + id,
    });
    const turnDone = makeTurn({ id: "turn-L", status: "completed", ended_at: 6000 });
    const idleWorkerAfterRace = makeWorker({
      name: "auditor-1",
      state: "waiting",
      latest_turn: turnDone,
      latest_event: mkEv(620),
    });
    const detailAfterRace: WorkerDetailPayload = {
      worker: idleWorkerAfterRace,
      turns: [turnDone, makeTurn({ id: "turn-H", status: "completed", ended_at: 1500 })],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };

    // Full load finished with rows 1..500 while concurrent refreshWorkerDetail updated snapshot/detail to 620 & deferred catch-up.
    const postFullGap = planPostFullLoadCatchUp({
      worker: idleWorkerAfterRace,
      detail: detailAfterRace,
      turnId: "turn-L",
      loadedEventsCount: 500,
      loadedTailId: 500,
    });
    assert.equal(postFullGap.catchUpAfterId, 500);
    assert.equal(postFullGap.targetEventId, 620);

    let turnEvents: WorkerEvent[] = Array.from({ length: 500 }, (_, i) => mkEv(i + 1));
    let turnEventsTurnId: string | null = "turn-L";
    let pendingCatchUp: PendingCatchUp | null = null;
    await executeBoundedTurnCatchUp(
      {
        getTurnEvents: () => turnEvents,
        setTurnEvents: (next) => {
          turnEvents = next;
        },
        getTurnEventsTurnId: () => turnEventsTurnId,
        setTurnEventsTurnId: (id) => {
          turnEventsTurnId = id;
        },
        getPendingCatchUp: () => pendingCatchUp,
        setPendingCatchUp: (next) => {
          pendingCatchUp = next;
        },
        isCurrent: () => true,
        fetchTurnEvents: async (turnId, after) => {
          assert.equal(turnId, "turn-L");
          assert.equal(after, 500);
          return { events: Array.from({ length: 120 }, (_, i) => mkEv(501 + i)) };
        },
      },
      {
        turnId: "turn-L",
        startAfterId: postFullGap.catchUpAfterId!,
        targetEventId: postFullGap.targetEventId,
        maxBatches: 2,
        maxEvents: MAX_LIVE_TURN_EVENTS,
      },
    );
    assert.equal(turnEvents.length, 620);
    assert.equal(turnEvents.at(-1)?.id, 620);
    assert.equal(pendingCatchUp, null);
  });

  it("catches up finished long turn on first open and supports historical trace pagination", async () => {
    const mkEv = (id: number, turnId = "turn-hist"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-test",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "tool_result",
      title: `tool-${id}`,
      content: `out-${id}`,
      meta_json: null,
      created_at: 3000 + id,
    });
    const turnLong = makeTurn({ id: "turn-hist", status: "completed", ended_at: 9000 });
    const worker = makeWorker({
      name: "auditor-1",
      state: "waiting",
      latest_turn: turnLong,
      latest_event: mkEv(620),
    });
    const detail500: WorkerDetailPayload = {
      worker,
      turns: [turnLong],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };

    // First opening an already-finished 620-event turn catches up immediately without waiting for working->idle edge.
    let turnEvents: WorkerEvent[] = [];
    let turnEventsTurnId: string | null = null;
    let pendingCatchUp: PendingCatchUp | null = null;
    let tracePage: TracePageStateLike | null = null;
    await reconcilePostDetailTurnEvents(
      {
        getTurnEvents: () => turnEvents,
        setTurnEvents: (next) => {
          turnEvents = next;
        },
        getTurnEventsTurnId: () => turnEventsTurnId,
        setTurnEventsTurnId: (id) => {
          turnEventsTurnId = id;
        },
        getPendingCatchUp: () => pendingCatchUp,
        setPendingCatchUp: (next) => {
          pendingCatchUp = next;
        },
        isCurrent: () => true,
        fetchTurnEvents: async (_t, after) => {
          assert.equal(after, 500);
          return { events: Array.from({ length: 120 }, (_, i) => mkEv(501 + i)) };
        },
        onTraceProgress: (info) => {
          tracePage = { ...info, loading: false };
        },
      },
      {
        worker,
        detail: detail500,
        selectedTurnId: "turn-hist",
        previousWorkerState: null,
        forceResetTurn: true,
        maxBatches: 2,
        maxEvents: MAX_LIVE_TURN_EVENTS,
      },
    );
    assert.equal(turnEvents.length, 620);
    assert.equal(turnEvents.at(-1)?.id, 620);
    assert.equal(pendingCatchUp, null);
    assert.equal((tracePage as TracePageStateLike | null)?.reachedEnd, true);

    // Historical trace continuation path: mock isCurrent enforces strict `histPage === p` object identity
    // (matching app.ts), and rendered HTML captured in onRender must show 620 immediately and remove CTA.
    const snap = makeSnapshot({ workers: [worker] });
    const histInitial = Array.from({ length: 500 }, (_, i) => mkEv(i + 1));
    let histEvents: WorkerEvent[] = [];
    let histTurnId: string | null = null;
    let histPage: TracePageStateLike | null = {
      turnId: "turn-hist",
      loading: false,
      reachedEnd: false,
      windowed: false,
      cursorId: 500,
    };
    const renderedSnapshots: string[] = [];
    const renderHist = () => {
      renderedSnapshots.push(
        renderEmployeeDetail(
          makeDetailState({
            detailViewMode: "trace",
            workerDetail: detail500,
            selectedTurnId: "turn-hist",
            turnEvents: histEvents,
            tracePage: histPage,
          }),
          worker,
          snap,
        ),
      );
    };
    const htmlWithMore = renderEmployeeDetail(
      makeDetailState({
        detailViewMode: "trace",
        workerDetail: detail500,
        selectedTurnId: "turn-hist",
        turnEvents: histInitial,
        tracePage: histPage,
      }),
      worker,
      snap,
    );
    assert.ok(htmlWithMore.includes("data-action=\"load-trace-events\""));

    await executeTraceEventsNextPage(
      {
        getTurnEvents: () => histEvents,
        setTurnEvents: (next) => {
          histEvents = next;
        },
        getTurnEventsTurnId: () => histTurnId,
        setTurnEventsTurnId: (id) => {
          histTurnId = id;
        },
        getTracePage: () => histPage,
        setTracePage: (next) => {
          histPage = next;
        },
        isCurrent: (p) => histPage === p,
        fetchTurnEvents: async (_t, after) => {
          assert.equal(after, 500);
          return { events: Array.from({ length: 120 }, (_, i) => mkEv(501 + i)) };
        },
        onRender: renderHist,
        onError: (msg) => {
          throw new Error(msg);
        },
      },
      { turnId: "turn-hist", initialEvents: histInitial, maxEvents: 550 },
    );

    assert.equal(histEvents.length, 550);
    assert.equal(histPage?.cursorId, 620);
    assert.equal(histPage?.reachedEnd, true);
    assert.equal(histPage?.windowed, true);
    assert.equal(renderedSnapshots.length, 2, "must render loading state and final state via strict identity check");
    assert.ok(renderedSnapshots[0]!.includes("disabled"), "first render disables button while loading");
    const finalHtml = renderedSnapshots[1]!;
    assert.ok(finalHtml.includes("out-620"), "final render immediately shows loaded tail events");
    assert.ok(!finalHtml.includes("data-action=\"load-trace-events\""), "final render removes load-more CTA");
    assert.ok(finalHtml.includes("data-trace-window-notice"), "windowed trace renders notice");

    // Failed trace continuation must also unlock and re-render via the same page reference.
    histPage = {
      turnId: "turn-hist",
      loading: false,
      reachedEnd: false,
      windowed: false,
      cursorId: 500,
    };
    const errorRenders: string[] = [];
    const errs: string[] = [];
    await executeTraceEventsNextPage(
      {
        getTurnEvents: () => histInitial,
        setTurnEvents: () => {},
        getTurnEventsTurnId: () => "turn-hist",
        setTurnEventsTurnId: () => {},
        getTracePage: () => histPage,
        setTracePage: (next) => {
          histPage = next;
        },
        isCurrent: (p) => histPage === p,
        fetchTurnEvents: async () => {
          throw new Error("trace rpc failed");
        },
        onRender: () => {
          errorRenders.push(
            renderEmployeeDetail(
              makeDetailState({
                detailViewMode: "trace",
                workerDetail: detail500,
                selectedTurnId: "turn-hist",
                turnEvents: histInitial,
                tracePage: histPage,
              }),
              worker,
              snap,
            ),
          );
        },
        onError: (msg) => errs.push(msg),
      },
      { turnId: "turn-hist" },
    );
    assert.deepEqual(errs, ["trace rpc failed"]);
    assert.equal(errorRenders.length, 2);
    const loadBtnMatch = errorRenders[1]!.match(/<button[^>]*data-action="load-trace-events"[^>]*>/);
    assert.ok(loadBtnMatch && !loadBtnMatch[0]!.includes("disabled"), "failed continuation re-enables button");
  });

  it("enforces 2 MiB chat budget before seeding cache and preserves limits across empty batch or error", async () => {
    const mkLargeEv = (id: number): WorkerEvent => ({
      id,
      turn_id: "turn-big",
      swarm_id: "sw-test",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: "X".repeat(4500),
      meta_json: null,
      created_at: 1000 + id,
    });
    const initial500 = Array.from({ length: 500 }, (_, i) => mkLargeEv(i + 1)); // ~4.56 MB raw
    const totalBytes = (evs: readonly WorkerEvent[]) => evs.reduce((sum, ev) => sum + estimateEventBytes(ev), 0);
    assert.ok(totalBytes(initial500) > MAX_CHAT_CACHE_BYTES * 2);

    // Case A: Empty batch [] returned from fetchTurnEvents.
    const pagesA = new Map<string, ChatEventPageEntry>();
    const cursorsA = new Map<string, number>();
    let observedSeededBytesDuringRpc = Infinity;
    let observedCursorDuringRpc = 0;
    const resPageA = await executeChatEventsLoad(
      {
        pages: pagesA,
        cursors: cursorsA,
        isCurrent: (p) => pagesA.get("turn-big") === p,
        fetchTurnEvents: async (turnId, after) => {
          const seeded = pagesA.get(turnId)!;
          observedSeededBytesDuringRpc = totalBytes(seeded.events);
          observedCursorDuringRpc = after;
          return { events: [] };
        },
        onRender: () => {},
        onError: (msg) => {
          throw new Error(msg);
        },
      },
      "turn-big",
      initial500,
      { ...DEFAULT_CHAT_CACHE_LIMITS, pageSize: 500 },
    );

    assert.ok(observedSeededBytesDuringRpc <= MAX_CHAT_CACHE_BYTES, "initial cache write must be <= 2 MiB before RPC");
    assert.equal(observedCursorDuringRpc, 500, "cursor preserves pre-trim tail");
    assert.ok(resPageA && totalBytes(resPageA.events) <= MAX_CHAT_CACHE_BYTES);
    assert.equal(resPageA?.reachedEnd, true);
    assert.equal(resPageA?.windowed, true);
    assert.equal(resPageA?.complete, false, "empty batch on windowed cache must NOT mark complete: true");

    // Case B: fetchTurnEvents throws -> cache still <= 2 MiB and complete remains false.
    const pagesB = new Map<string, ChatEventPageEntry>();
    const cursorsB = new Map<string, number>();
    const errs: string[] = [];
    const directSeeded = seedChatEventPage(pagesB, cursorsB, "turn-big", initial500);
    assert.ok(totalBytes(directSeeded.events) <= MAX_CHAT_CACHE_BYTES);

    const resPageB = await executeChatEventsLoad(
      {
        pages: pagesB,
        cursors: cursorsB,
        isCurrent: (p) => pagesB.get("turn-big") === p,
        fetchTurnEvents: async () => {
          throw new Error("network down");
        },
        onRender: () => {},
        onError: (msg) => errs.push(msg),
      },
      "turn-big",
      initial500,
      { ...DEFAULT_CHAT_CACHE_LIMITS, pageSize: 500 },
    );
    assert.deepEqual(errs, ["network down"]);
    assert.ok(resPageB && totalBytes(resPageB.events) <= MAX_CHAT_CACHE_BYTES);
    assert.equal(resPageB?.loading, false);
    assert.equal(resPageB?.windowed, true);
    assert.equal(resPageB?.complete, false);
  });

  it("skips ResizeObserver subscription and cleans up when workbench viewport helper runs hidden", () => {
    let observed = 0;
    let cleaned = 0;
    const hiddenResult = syncHiddenAwareViewportObserver({
      isHidden: () => true,
      getViewport: () => ({ id: "vp" }),
      cleanup: () => {
        cleaned += 1;
      },
      observe: () => {
        observed += 1;
      },
    });
    assert.equal(hiddenResult, false);
    assert.equal(observed, 0);
    assert.equal(cleaned, 1);

    const visibleResult = syncHiddenAwareViewportObserver({
      isHidden: () => false,
      getViewport: () => ({ id: "vp" }),
      cleanup: () => {
        cleaned += 1;
      },
      observe: () => {
        observed += 1;
      },
    });
    assert.equal(visibleResult, true);
    assert.equal(observed, 1);
    assert.equal(cleaned, 1);
  });

  it("returns workbench poll cadence to 30s when leaving detail tab or closing narrow detail with pendingCatchUp", async () => {
    const doneSnap = makeSnapshot({
      swarm: {
        id: "sw-done",
        title: "Done Swarm",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "done",
        closing_state: "open",
        plan_json: null,
        created_at: 1000,
        updated_at: 5000,
      },
      workers: [makeWorker({ name: "auditor-1", swarm_id: "sw-done", state: "waiting" })],
    });

    let activeTab: "detail" | "graph" | "board" = "detail";
    let workerDetailOpen = true;
    const wideMatches = false;
    let pendingCatchUp: PendingCatchUp | null = { turnId: "t1", afterEventId: 580, targetEventId: 620 };
    const isDetailVisible = () =>
      activeTab === "detail" && (workerDetailOpen || wideMatches);
    const hasPendingRecovery = () => isDetailVisible() && Boolean(pendingCatchUp);

    const delays: Array<number | null> = [];
    const scheduled = new Map<number, { delay: number; fn: () => void }>();
    let nextTimerId = 1;
    const timers: PollSchedulerTimers = {
      setTimeout: (fn, ms) => {
        const id = nextTimerId++;
        scheduled.set(id, { delay: ms, fn });
        delays.push(ms);
        return id;
      },
      clearTimeout: (id) => {
        scheduled.delete(Number(id));
      },
    };
    const scheduler = createPollScheduler({
      timers,
      isHidden: () => false,
      getDelay: () =>
        nextPollDelay(doneSnap, {
          hidden: false,
          surface: "workbench",
          hasPendingCatchUp: hasPendingRecovery(),
        }),
      fetch: async () => doneSnap,
      isCurrent: () => true,
      apply: async () => {
        // Off-detail tabs must never consume or spin on pendingCatchUp.
        assert.equal(isDetailVisible(), false);
      },
    });

    // On detail tab with pendingCatchUp -> 2.5s cadence.
    scheduler.scheduleNext();
    assert.equal(delays.at(-1), POLL_ACTIVE_WORKING_MS);

    // Switching to graph tab immediately reschedules back to normal 30s done cadence.
    activeTab = "graph";
    scheduler.scheduleNext();
    assert.equal(delays.at(-1), POLL_TERMINAL_REOPENABLE_MS);

    // Fire 3 scheduled off-detail polls and verify they stay at 30s without reverting to 2.5s.
    for (let i = 0; i < 3; i++) {
      const id = [...scheduled.keys()][0]!;
      const entry = scheduled.get(id)!;
      assert.equal(entry.delay, POLL_TERMINAL_REOPENABLE_MS);
      scheduled.delete(id);
      entry.fn();
      await new Promise((r) => setTimeout(r, 0));
    }
    assert.ok(pendingCatchUp, "pendingCatchUp remains preserved until detail tab is revisited");

    // Closing narrow detail pane while on detail tab also drops cadence from 2.5s to 30s.
    activeTab = "detail";
    workerDetailOpen = true;
    scheduler.scheduleNext();
    assert.equal(delays.at(-1), POLL_ACTIVE_WORKING_MS);

    workerDetailOpen = false;
    scheduler.scheduleNext();
    assert.equal(delays.at(-1), POLL_TERMINAL_REOPENABLE_MS);

    scheduler.dispose();
  });

  it("retries transient recap app_get_worker_detail failure, catches up 580->620, then stops polling", async () => {
    const mkEv = (id: number, turnId = "turn-recap"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-recap",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: `line-${id}`,
      meta_json: null,
      created_at: 1000 + id,
    });
    const runningTurn = makeTurn({ id: "turn-recap", status: "running" });
    const doneTurn = makeTurn({ id: "turn-recap", status: "completed", ended_at: 8000 });
    const doneWorker = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-recap",
      state: "waiting",
      latest_turn: doneTurn,
      latest_event: mkEv(620),
    });
    const doneRecapSnap = makeSnapshot({
      swarm: {
        id: "sw-recap",
        title: "Recap Done",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "done",
        plan_json: null,
        created_at: 1000,
        updated_at: 8000,
      },
      workers: [doneWorker],
    });
    const initialRunningDetail: WorkerDetailPayload = {
      worker: makeWorker({
        name: "auditor-1",
        swarm_id: "sw-recap",
        state: "working",
        latest_turn: runningTurn,
        latest_event: mkEv(580),
      }),
      turns: [runningTurn],
      latest_turn_events: Array.from({ length: 200 }, (_, i) => mkEv(381 + i)),
      diff: null,
    };
    const finalDoneDetail500: WorkerDetailPayload = {
      worker: doneWorker,
      turns: [doneTurn],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };

    let inlineTurnEvents: WorkerEvent[] = Array.from({ length: 200 }, (_, i) => mkEv(381 + i));
    let inlineTurnEventsTurnId: string | null = "turn-recap";
    let inlinePendingCatchUp: PendingCatchUp | null = null;
    let inlinePendingDetailRetry: PendingDetailRetry | null = null;
    let lastInlineDetailKey: string | null = planWorkerDetailSync({
      snapshot: makeSnapshot({
        workers: [initialRunningDetail.worker],
        swarm: { ...doneRecapSnap.swarm!, status: "active" },
      }),
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: initialRunningDetail,
      currentSwarmId: "sw-recap",
      lastSyncedDetailKey: null,
      previousWorkerState: "working",
      selectedTurnId: "turn-recap",
      knownTurnEventTailId: 580,
    }).detailKey;
    let lastInlineWorkerState: WorkerState = "working";
    let currentDetail: WorkerDetailPayload = initialRunningDetail;
    let detailCalls = 0;

    let nextTimerId = 1;
    const scheduled = new Map<number, () => void>();
    const timers: PollSchedulerTimers = {
      setTimeout: (fn) => {
        const id = nextTimerId++;
        scheduled.set(id, fn);
        return id;
      },
      clearTimeout: (id) => {
        scheduled.delete(Number(id));
      },
    };

    const ctrl: TurnCatchUpController = {
      getTurnEvents: () => inlineTurnEvents,
      setTurnEvents: (next) => {
        inlineTurnEvents = next;
      },
      getTurnEventsTurnId: () => inlineTurnEventsTurnId,
      setTurnEventsTurnId: (id) => {
        inlineTurnEventsTurnId = id;
      },
      getPendingCatchUp: () => inlinePendingCatchUp,
      setPendingCatchUp: (next) => {
        inlinePendingCatchUp = next;
      },
      isCurrent: () => true,
      fetchTurnEvents: async (_t, after) => {
        assert.equal(after, 580);
        return { events: Array.from({ length: 40 }, (_, i) => mkEv(581 + i)) };
      },
    };

    const scheduler = createPollScheduler({
      timers,
      isHidden: () => false,
      getDelay: () =>
        nextPollDelay(doneRecapSnap, {
          hidden: false,
          surface: "inline",
          inlineMode: "recap",
          hasPendingCatchUp: Boolean(inlinePendingCatchUp || inlinePendingDetailRetry),
        }),
      fetch: async () => doneRecapSnap,
      isCurrent: () => true,
      apply: async (snap) => {
        const plan = planWorkerDetailSync({
          snapshot: snap,
          selectedWorkerName: "auditor-1",
          detailVisible: true,
          currentDetail,
          currentSwarmId: "sw-recap",
          lastSyncedDetailKey: lastInlineDetailKey,
          previousWorkerState: lastInlineWorkerState,
          selectedTurnId: "turn-recap",
          knownTurnEventTailId: inlineTurnEvents.at(-1)?.id ?? 0,
          forceDetail: Boolean(inlinePendingDetailRetry),
          pendingCatchUp: inlinePendingCatchUp,
          turnEventsTurnId: inlineTurnEventsTurnId,
        });
        assert.equal(plan.fetchDetail, true);
        detailCalls += 1;
        if (detailCalls === 1) {
          inlinePendingDetailRetry = recordPendingDetailRetry(inlinePendingDetailRetry, {
            swarmId: "sw-recap",
            workerName: "auditor-1",
            detailKey: plan.detailKey,
          });
          return;
        }
        inlinePendingDetailRetry = null;
        currentDetail = finalDoneDetail500;
        lastInlineDetailKey = plan.detailKey;
        const prevState = lastInlineWorkerState;
        lastInlineWorkerState = doneWorker.state;
        await reconcilePostDetailTurnEvents(ctrl, {
          worker: doneWorker,
          detail: finalDoneDetail500,
          selectedTurnId: "turn-recap",
          previousWorkerState: prevState,
          forceResetTurn: false,
          maxBatches: 2,
          maxEvents: 200,
        });
      },
    });

    // Poll 1: detail fails once; retry is recorded and keeps recap scheduler alive.
    await scheduler.trigger({ fromPoll: true });
    assert.ok(inlinePendingDetailRetry);
    assert.equal((inlinePendingDetailRetry as PendingDetailRetry | null)?.retries, 1);
    assert.equal(scheduler.hasTimer, true, "recap must stay scheduled across single detail RPC failure");

    // Poll 2: retries detail (succeeds), preserves 580->620, clears all retries, and stops recap timer.
    const retryId = [...scheduled.keys()][0]!;
    scheduled.get(retryId)!();
    scheduled.delete(retryId);
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(inlineTurnEvents.at(-1)?.id, 620);
    assert.equal(inlinePendingDetailRetry, null);
    assert.equal(inlinePendingCatchUp, null);
    assert.equal(scheduler.hasTimer, false, "recap must stop polling once detail retry + catch-up settle");
    scheduler.dispose();

    // Persistent detail failures must hit MAX_PENDING_CATCHUP_RETRIES cap and mark exhausted: true.
    let retryState: PendingDetailRetry | null = null;
    for (let i = 1; i < MAX_PENDING_CATCHUP_RETRIES; i++) {
      retryState = recordPendingDetailRetry(retryState, {
        swarmId: "sw-recap",
        workerName: "auditor-1",
        detailKey: "k",
      });
      assert.equal(retryState?.retries, i);
      assert.equal(retryState?.exhausted, false);
    }
    const capped = recordPendingDetailRetry(retryState, {
      swarmId: "sw-recap",
      workerName: "auditor-1",
      detailKey: "k",
    });
    assert.equal(capped?.retries, MAX_PENDING_CATCHUP_RETRIES);
    assert.equal(capped?.exhausted, true, "detail retry must mark exhausted at MAX_PENDING_CATCHUP_RETRIES");
  });

  it("bounds failing detail retries to 6 when pendingCatchUp coexists, runs event catch-up independently, and stops", async () => {
    const mkEv = (id: number, turnId = "turn-coex"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-coex",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: `line-${id}`,
      meta_json: null,
      created_at: 1000 + id,
    });
    const runningTurn = makeTurn({ id: "turn-coex", status: "running" });
    const doneTurn = makeTurn({ id: "turn-coex", status: "completed", ended_at: 9000 });
    const doneWorker = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-coex",
      state: "waiting",
      latest_turn: doneTurn,
      latest_event: mkEv(620),
    });
    const initialRunningDetail: WorkerDetailPayload = {
      worker: makeWorker({
        name: "auditor-1",
        swarm_id: "sw-coex",
        state: "working",
        latest_turn: runningTurn,
        latest_event: mkEv(580),
      }),
      turns: [runningTurn],
      latest_turn_events: Array.from({ length: 200 }, (_, i) => mkEv(381 + i)),
      diff: null,
    };
    const doneRecapSnap = makeSnapshot({
      swarm: {
        id: "sw-coex",
        title: "Recap Coex",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "done",
        plan_json: null,
        created_at: 1000,
        updated_at: 9000,
      },
      workers: [doneWorker],
    });

    let inlineTurnEvents: WorkerEvent[] = Array.from({ length: 200 }, (_, i) => mkEv(381 + i));
    let inlineTurnEventsTurnId: string | null = "turn-coex";
    // Pending catch-up retained from a prior transient running-phase event failure (580 -> 620).
    let inlinePendingCatchUp: PendingCatchUp | null = {
      turnId: "turn-coex",
      afterEventId: 580,
      targetEventId: 620,
      retries: 1,
    };
    let inlinePendingDetailRetry: PendingDetailRetry | null = null;
    const lastInlineDetailKey: string | null = planWorkerDetailSync({
      snapshot: makeSnapshot({
        workers: [initialRunningDetail.worker],
        swarm: { ...doneRecapSnap.swarm!, status: "active" },
      }),
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: initialRunningDetail,
      currentSwarmId: "sw-coex",
      lastSyncedDetailKey: null,
      previousWorkerState: "working",
      selectedTurnId: "turn-coex",
      knownTurnEventTailId: 580,
    }).detailKey;
    const lastInlineWorkerState: WorkerState = "working";
    let detailCallCount = 0;
    let eventCatchUpCallCount = 0;

    let nextTimerId = 1;
    const scheduled = new Map<number, () => void>();
    const timers: PollSchedulerTimers = {
      setTimeout: (fn) => {
        const id = nextTimerId++;
        scheduled.set(id, fn);
        return id;
      },
      clearTimeout: (id) => {
        scheduled.delete(Number(id));
      },
    };
    const ctrl: TurnCatchUpController = {
      getTurnEvents: () => inlineTurnEvents,
      setTurnEvents: (next) => {
        inlineTurnEvents = next;
      },
      getTurnEventsTurnId: () => inlineTurnEventsTurnId,
      setTurnEventsTurnId: (id) => {
        inlineTurnEventsTurnId = id;
      },
      getPendingCatchUp: () => inlinePendingCatchUp,
      setPendingCatchUp: (next) => {
        inlinePendingCatchUp = next;
      },
      isCurrent: () => true,
      fetchTurnEvents: async (_t, after) => {
        eventCatchUpCallCount += 1;
        assert.equal(after, 580);
        return { events: Array.from({ length: 40 }, (_, i) => mkEv(581 + i)) };
      },
    };

    const hasPendingWork = () =>
      Boolean(inlinePendingCatchUp || (inlinePendingDetailRetry && !inlinePendingDetailRetry.exhausted));

    const scheduler = createPollScheduler({
      timers,
      isHidden: () => false,
      getDelay: () =>
        nextPollDelay(doneRecapSnap, {
          hidden: false,
          surface: "inline",
          inlineMode: "recap",
          hasPendingCatchUp: hasPendingWork(),
        }),
      fetch: async () => doneRecapSnap,
      isCurrent: () => true,
      apply: async (snap) => {
        const exhaustedKey = inlinePendingDetailRetry?.exhausted
          ? inlinePendingDetailRetry.detailKey
          : null;
        const plan = planWorkerDetailSync({
          snapshot: snap,
          selectedWorkerName: "auditor-1",
          detailVisible: true,
          currentDetail: initialRunningDetail,
          currentSwarmId: "sw-coex",
          lastSyncedDetailKey: lastInlineDetailKey,
          previousWorkerState: lastInlineWorkerState,
          selectedTurnId: "turn-coex",
          knownTurnEventTailId: inlineTurnEvents.at(-1)?.id ?? 0,
          forceDetail: Boolean(inlinePendingDetailRetry && !inlinePendingDetailRetry.exhausted),
          exhaustedDetailKey: exhaustedKey,
          pendingCatchUp: inlinePendingCatchUp,
          turnEventsTurnId: inlineTurnEventsTurnId,
        });
        if (plan.fetchDetail) {
          detailCallCount += 1;
          inlinePendingDetailRetry = recordPendingDetailRetry(inlinePendingDetailRetry, {
            swarmId: "sw-coex",
            workerName: "auditor-1",
            detailKey: plan.detailKey,
          });
          return;
        }
        if (plan.fetchTurnEvents && plan.turnId) {
          await executeBoundedTurnCatchUp(ctrl, {
            turnId: plan.turnId,
            startAfterId: plan.afterEventId,
            targetEventId: inlinePendingCatchUp?.targetEventId ?? null,
            maxBatches: 2,
            maxEvents: 200,
          });
        }
      },
    });

    // Rounds 1..6: detail fails 6 times, reaching exhausted on attempt 6.
    await scheduler.trigger({ fromPoll: true });
    for (let i = 2; i <= MAX_PENDING_CATCHUP_RETRIES; i++) {
      assert.equal(scheduler.hasTimer, true);
      const id = [...scheduled.keys()][0]!;
      scheduled.get(id)!();
      scheduled.delete(id);
      await new Promise((r) => setTimeout(r, 0));
    }
    assert.equal(detailCallCount, MAX_PENDING_CATCHUP_RETRIES);
    assert.equal((inlinePendingDetailRetry as PendingDetailRetry | null)?.exhausted, true);
    assert.equal(eventCatchUpCallCount, 0);
    assert.equal(scheduler.hasTimer, true, "pendingCatchUp still triggers one independent catch-up turn");

    // Round 7: exhausted detail key skips detail fetch, runs event catch-up to 620, then stops timer!
    const round7Id = [...scheduled.keys()][0]!;
    scheduled.get(round7Id)!();
    scheduled.delete(round7Id);
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(detailCallCount, MAX_PENDING_CATCHUP_RETRIES, "exhausted detail must NOT exceed 6 failures");
    assert.equal(eventCatchUpCallCount, 1);
    assert.equal(inlineTurnEvents.at(-1)?.id, 620);
    assert.equal(inlinePendingCatchUp, null);
    assert.equal(scheduler.hasTimer, false, "scheduler stops once pendingCatchUp clears and detail is exhausted");
    scheduler.dispose();
  });

  it("resumes in-flight terminal recap detail poll or standalone loadDetail interrupted by hide", async () => {
    const mkEv = (id: number, turnId = "turn-hide"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-hide",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: `evt-${id}`,
      meta_json: null,
      created_at: 2000 + id,
    });
    const runningTurn = makeTurn({ id: "turn-hide", status: "running" });
    const doneTurn = makeTurn({ id: "turn-hide", status: "completed", ended_at: 9000 });
    const doneWorker = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-hide",
      state: "waiting",
      latest_turn: doneTurn,
      latest_event: mkEv(620),
    });
    const doneRecapSnap = makeSnapshot({
      swarm: {
        id: "sw-hide",
        title: "Recap Hide",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "done",
        plan_json: null,
        created_at: 1000,
        updated_at: 9000,
      },
      workers: [doneWorker],
    });
    const initialRunningDetail: WorkerDetailPayload = {
      worker: makeWorker({
        name: "auditor-1",
        swarm_id: "sw-hide",
        state: "working",
        latest_turn: runningTurn,
        latest_event: mkEv(580),
      }),
      turns: [runningTurn],
      latest_turn_events: Array.from({ length: 200 }, (_, i) => mkEv(381 + i)),
      diff: null,
    };
    const finalDoneDetail500: WorkerDetailPayload = {
      worker: doneWorker,
      turns: [doneTurn],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };

    // Subcase A: Automatic poll (fromPoll: true) receives done/620 and gets hidden while detail RPC is in flight.
    let hidden = false;
    let inlineTurnEvents: WorkerEvent[] = Array.from({ length: 200 }, (_, i) => mkEv(381 + i));
    let inlineTurnEventsTurnId: string | null = "turn-hide";
    let inlinePendingCatchUp: PendingCatchUp | null = null;
    let lastInlineDetailKey: string | null = planWorkerDetailSync({
      snapshot: makeSnapshot({
        workers: [initialRunningDetail.worker],
        swarm: { ...doneRecapSnap.swarm!, status: "active" },
      }),
      selectedWorkerName: "auditor-1",
      detailVisible: true,
      currentDetail: initialRunningDetail,
      currentSwarmId: "sw-hide",
      lastSyncedDetailKey: null,
      previousWorkerState: "working",
      selectedTurnId: "turn-hide",
      knownTurnEventTailId: 580,
    }).detailKey;
    let lastInlineWorkerState: WorkerState = "working";
    let currentDetail: WorkerDetailPayload = initialRunningDetail;
    const detailResolvers: Array<(payload: WorkerDetailPayload) => void> = [];
    let detailFetchCount = 0;

    const ctrl: TurnCatchUpController = {
      getTurnEvents: () => inlineTurnEvents,
      setTurnEvents: (next) => {
        inlineTurnEvents = next;
      },
      getTurnEventsTurnId: () => inlineTurnEventsTurnId,
      setTurnEventsTurnId: (id) => {
        inlineTurnEventsTurnId = id;
      },
      getPendingCatchUp: () => inlinePendingCatchUp,
      setPendingCatchUp: (next) => {
        inlinePendingCatchUp = next;
      },
      isCurrent: () => !hidden,
      fetchTurnEvents: async (_t, after) => {
        assert.equal(after, 580);
        return { events: Array.from({ length: 40 }, (_, i) => mkEv(581 + i)) };
      },
    };

    const scheduler = createPollScheduler({
      isHidden: () => hidden,
      getDelay: () =>
        nextPollDelay(doneRecapSnap, {
          hidden,
          surface: "inline",
          inlineMode: "recap",
          hasPendingCatchUp: Boolean(inlinePendingCatchUp),
        }),
      fetch: async () => doneRecapSnap,
      isCurrent: () => true,
      apply: async (snap, ctx) => {
        const plan = planWorkerDetailSync({
          snapshot: snap,
          selectedWorkerName: "auditor-1",
          detailVisible: !hidden,
          currentDetail,
          currentSwarmId: "sw-hide",
          lastSyncedDetailKey: lastInlineDetailKey,
          previousWorkerState: lastInlineWorkerState,
          selectedTurnId: "turn-hide",
          knownTurnEventTailId: inlineTurnEvents.at(-1)?.id ?? 0,
          forceDetail: ctx.forceDetail,
          pendingCatchUp: inlinePendingCatchUp,
          turnEventsTurnId: inlineTurnEventsTurnId,
        });
        if (plan.fetchDetail) {
          detailFetchCount += 1;
          const nextDetail = await new Promise<WorkerDetailPayload>((resolve) => {
            detailResolvers.push(resolve);
          });
          if (hidden || ctx.epoch !== scheduler.currentEpoch) {
            return;
          }
          currentDetail = nextDetail;
          lastInlineDetailKey = plan.detailKey;
          const prevState = lastInlineWorkerState;
          lastInlineWorkerState = doneWorker.state;
          await reconcilePostDetailTurnEvents(ctrl, {
            worker: doneWorker,
            detail: nextDetail,
            selectedTurnId: "turn-hide",
            previousWorkerState: prevState,
            forceResetTurn: false,
            maxBatches: 2,
            maxEvents: 200,
          });
        }
      },
    });

    const firstPoll = scheduler.trigger({ fromPoll: true });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(detailFetchCount, 1);

    // Hide mid-flight while automatic detail RPC is awaiting response; resolve late detail response -> discarded!
    hidden = true;
    scheduler.setHidden(true);
    detailResolvers[0]!(finalDoneDetail500);
    await firstPoll;
    assert.equal(inlineTurnEvents.at(-1)?.id, 580, "stale response discarded while hidden");
    assert.equal(scheduler.hasTimer, false);

    // Restore visibility: even in terminal recap (getDelay() === null), interrupted poll runs 1 catch-up!
    hidden = false;
    scheduler.setHidden(false);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(detailFetchCount, 2, "must replay interrupted terminal detail fetch on visible");

    detailResolvers[1]!(finalDoneDetail500);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(inlineTurnEvents.at(-1)?.id, 620);
    assert.equal(inlinePendingCatchUp, null);
    assert.equal(scheduler.hasTimer, false, "recap stops cleanly once visibility recovery completes");
    scheduler.dispose();

    // Subcase B: Standalone loadDetail interrupted by hide marks interrupted flag so setHidden(false, { forceDetail: true }) recovers even when inFlight was null.
    let standaloneHidden = false;
    let standaloneRecovered = false;
    const standaloneScheduler = createPollScheduler({
      isHidden: () => standaloneHidden,
      getDelay: () => null, // Terminal recap already settled.
      fetch: async (ctx) => {
        if (ctx.forceDetail) standaloneRecovered = true;
        return doneRecapSnap;
      },
      isCurrent: () => true,
      apply: async () => {},
    });
    standaloneHidden = true;
    standaloneScheduler.setHidden(true);
    standaloneHidden = false;
    standaloneScheduler.setHidden(false, { forceDetail: true, skipNoopRender: true });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(standaloneRecovered, true);
    standaloneScheduler.dispose();
  });

  it("clears expired turn catch-up when advancing to a new turn and caps failing detail retries at 6", async () => {
    const mkEv = (id: number, turnId: string): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-turn",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: `msg-${id}`,
      meta_json: null,
      created_at: 1000 + id,
    });
    const turnL = makeTurn({ id: "turn-L", status: "completed", ended_at: 3000 });
    const turnM = makeTurn({ id: "turn-M", status: "completed", ended_at: 8000 });
    const detailL: WorkerDetailPayload = {
      worker: makeWorker({
        name: "auditor-1",
        swarm_id: "sw-turn",
        state: "waiting",
        latest_turn: turnL,
        latest_event: mkEv(580, "turn-L"),
      }),
      turns: [turnL],
      latest_turn_events: [mkEv(580, "turn-L")],
      diff: null,
    };
    const workerM = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-turn",
      state: "waiting",
      latest_turn: turnM,
      latest_event: mkEv(60, "turn-M"),
    });
    const snapM = makeSnapshot({
      swarm: {
        id: "sw-turn",
        title: "Turn Switch Cap",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "done",
        plan_json: null,
        created_at: 1000,
        updated_at: 8000,
      },
      workers: [workerM],
    });

    const inlineTurnEventsTurnId: string | null = "turn-L"; // Still holding old turn L.
    let inlinePendingCatchUp: PendingCatchUp | null = {
      turnId: "turn-L",
      afterEventId: 580,
      targetEventId: 620,
      retries: 1,
    };
    let inlinePendingDetailRetry: PendingDetailRetry | null = null;
    const lastInlineDetailKey: string | null = computeWorkerDetailKey(
      makeSnapshot({ workers: [detailL.worker], swarm: { ...snapM.swarm!, status: "active" } }),
      detailL.worker,
    );
    let detailCallCount = 0;
    let reloadAttempted = false;

    let nextTimerId = 1;
    const scheduled = new Map<number, () => void>();
    const timers: PollSchedulerTimers = {
      setTimeout: (fn) => {
        const id = nextTimerId++;
        scheduled.set(id, fn);
        return id;
      },
      clearTimeout: (id) => {
        scheduled.delete(Number(id));
      },
    };

    const applyPoll = async (snap: DashboardSnapshot, forceDetailFromCtx = false) => {
      const activeSwarmId = snap.swarm?.id ?? null;
      const worker = snap.workers.find((w) => w.name === "auditor-1") ?? null;
      const liveTurnId = worker?.latest_turn?.id ?? null;
      // Clear expired pendingCatchUp belonging to previous turn L when advancing to turn M.
      if (inlinePendingCatchUp && (!worker || !liveTurnId || inlinePendingCatchUp.turnId !== liveTurnId)) {
        inlinePendingCatchUp = null;
      }
      const exhaustedKey = inlinePendingDetailRetry?.exhausted
        ? inlinePendingDetailRetry.detailKey
        : null;
      const currentDetailKey =
        activeSwarmId && worker ? computeWorkerDetailKey(snap, worker) : null;
      const canForceDetail = !(exhaustedKey && currentDetailKey && exhaustedKey === currentDetailKey);
      const plan = planWorkerDetailSync({
        snapshot: snap,
        selectedWorkerName: "auditor-1",
        detailVisible: true,
        currentDetail: detailL,
        currentSwarmId: "sw-turn",
        lastSyncedDetailKey: lastInlineDetailKey,
        previousWorkerState: "waiting",
        selectedTurnId: liveTurnId,
        knownTurnEventTailId: 0,
        forceDetail:
          canForceDetail &&
          (forceDetailFromCtx || Boolean(inlinePendingDetailRetry && !inlinePendingDetailRetry.exhausted)),
        exhaustedDetailKey: exhaustedKey,
        pendingCatchUp: inlinePendingCatchUp,
        turnEventsTurnId: inlineTurnEventsTurnId,
      });
      if (plan.reloadTurnEvents || plan.fetchTurnEvents) {
        reloadAttempted = true;
      }
      if (plan.fetchDetail) {
        detailCallCount += 1;
        inlinePendingDetailRetry = recordPendingDetailRetry(inlinePendingDetailRetry, {
          swarmId: "sw-turn",
          workerName: "auditor-1",
          detailKey: plan.detailKey,
        });
      }
    };

    const scheduler = createPollScheduler({
      timers,
      isHidden: () => false,
      getDelay: () =>
        nextPollDelay(snapM, {
          hidden: false,
          surface: "inline",
          inlineMode: "recap",
          hasPendingCatchUp: Boolean(
            inlinePendingCatchUp || (inlinePendingDetailRetry && !inlinePendingDetailRetry.exhausted),
          ),
        }),
      fetch: async () => snapM,
      isCurrent: () => true,
      apply: async (snap, ctx) => {
        await applyPoll(snap, ctx.forceDetail);
      },
    });

    await scheduler.trigger({ fromPoll: true });
    assert.equal(inlinePendingCatchUp, null, "expired turn-L catch-up must be cleared on turn-M transition");

    for (let i = 2; i <= MAX_PENDING_CATCHUP_RETRIES; i++) {
      assert.equal(scheduler.hasTimer, true);
      const id = [...scheduled.keys()][0]!;
      scheduled.get(id)!();
      scheduled.delete(id);
      await new Promise((r) => setTimeout(r, 0));
    }

    assert.equal(detailCallCount, MAX_PENDING_CATCHUP_RETRIES);
    assert.equal((inlinePendingDetailRetry as PendingDetailRetry | null)?.exhausted, true);
    assert.equal(scheduler.hasTimer, false, "scheduler must stop completely once retries exhaust");

    // Verify directly that an extra poll with exhausted key + stale buffer neither retries detail nor falls through to reloadTurnEvents!
    await applyPoll(snapM, true);
    assert.equal(detailCallCount, MAX_PENDING_CATCHUP_RETRIES);
    assert.equal(reloadAttempted, false, "exhausted detail must block reloadTurnEvents fallback");
    scheduler.dispose();
  });

  it("retries failed first dashboard fetch on visibility resume with forceDetail, and stops at 6-retry cap", async () => {
    const mkEv = (id: number, turnId = "turn-res"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-res",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: `evt-${id}`,
      meta_json: null,
      created_at: 3000 + id,
    });
    const runningTurn = makeTurn({ id: "turn-res", status: "running" });
    const doneTurn = makeTurn({ id: "turn-res", status: "completed", ended_at: 9000 });
    const doneWorker = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-res",
      state: "waiting",
      latest_turn: doneTurn,
      latest_event: mkEv(620),
    });
    const initialRunningDetail: WorkerDetailPayload = {
      worker: makeWorker({
        name: "auditor-1",
        swarm_id: "sw-res",
        state: "working",
        latest_turn: runningTurn,
        latest_event: mkEv(580),
      }),
      turns: [runningTurn],
      latest_turn_events: Array.from({ length: 200 }, (_, i) => mkEv(381 + i)),
      diff: null,
    };
    const finalDoneDetail500: WorkerDetailPayload = {
      worker: doneWorker,
      turns: [doneTurn],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };
    const doneRecapSnap = makeSnapshot({
      swarm: {
        id: "sw-res",
        title: "Recap Resume Failure",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "done",
        plan_json: null,
        created_at: 1000,
        updated_at: 9000,
      },
      workers: [doneWorker],
    });

    // Part A: Resume fails on 1st dashboard fetch -> stays scheduled at 2.5s -> 2nd succeeds with forceDetail -> finishes 620 and stops.
    let hidden = false;
    let inlineTurnEvents: WorkerEvent[] = Array.from({ length: 200 }, (_, i) => mkEv(381 + i));
    let inlineTurnEventsTurnId: string | null = "turn-res";
    let inlinePendingCatchUp: PendingCatchUp | null = null;
    let currentDetail: WorkerDetailPayload = initialRunningDetail;
    const syncedInitialKey = computeWorkerDetailKey(
      makeSnapshot({
        workers: [initialRunningDetail.worker],
        swarm: { ...doneRecapSnap.swarm!, status: "active" },
      }),
      initialRunningDetail.worker,
    );
    let lastInlineDetailKey: string | null = syncedInitialKey;
    let lastInlineWorkerState: WorkerState = "working";
    const observedForceDetails: boolean[] = [];

    let nextTimerId = 1;
    const scheduled = new Map<number, { delay: number; fn: () => void }>();
    const timers: PollSchedulerTimers = {
      setTimeout: (fn, ms) => {
        const id = nextTimerId++;
        scheduled.set(id, { delay: ms, fn });
        return id;
      },
      clearTimeout: (id) => {
        scheduled.delete(Number(id));
      },
    };
    let fetchAttempt = 0;
    const ctrl: TurnCatchUpController = {
      getTurnEvents: () => inlineTurnEvents,
      setTurnEvents: (next) => {
        inlineTurnEvents = next;
      },
      getTurnEventsTurnId: () => inlineTurnEventsTurnId,
      setTurnEventsTurnId: (id) => {
        inlineTurnEventsTurnId = id;
      },
      getPendingCatchUp: () => inlinePendingCatchUp,
      setPendingCatchUp: (next) => {
        inlinePendingCatchUp = next;
      },
      isCurrent: () => !hidden,
      fetchTurnEvents: async (_t, after) => {
        assert.equal(after, 580);
        return { events: Array.from({ length: 40 }, (_, i) => mkEv(581 + i)) };
      },
    };
    let holdApplyResolve: (() => void) | null = null;
    const scheduler = createPollScheduler({
      timers,
      isHidden: () => hidden,
      getDelay: () =>
        nextPollDelay(doneRecapSnap, {
          hidden,
          surface: "inline",
          inlineMode: "recap",
          hasPendingCatchUp: Boolean(inlinePendingCatchUp),
        }),
      fetch: async () => {
        fetchAttempt += 1;
        // Call 1: initial auto poll; Call 2: first resume attempt fails transiently; Call 3: retry succeeds!
        if (fetchAttempt === 2) {
          throw new Error("dashboard resume failed once");
        }
        return doneRecapSnap;
      },
      isCurrent: () => true,
      apply: async (snap, ctx) => {
        if (fetchAttempt === 1) {
          await new Promise<void>((resolve) => {
            holdApplyResolve = resolve;
          });
          return;
        }
        observedForceDetails.push(ctx.forceDetail);
        const plan = planWorkerDetailSync({
          snapshot: snap,
          selectedWorkerName: "auditor-1",
          detailVisible: true,
          currentDetail,
          currentSwarmId: "sw-res",
          lastSyncedDetailKey: lastInlineDetailKey,
          previousWorkerState: lastInlineWorkerState,
          selectedTurnId: "turn-res",
          knownTurnEventTailId: inlineTurnEvents.at(-1)?.id ?? 0,
          forceDetail: ctx.forceDetail,
          pendingCatchUp: inlinePendingCatchUp,
          turnEventsTurnId: inlineTurnEventsTurnId,
        });
        if (plan.fetchDetail) {
          currentDetail = finalDoneDetail500;
          lastInlineDetailKey = plan.detailKey;
          const prev = lastInlineWorkerState;
          lastInlineWorkerState = doneWorker.state;
          await reconcilePostDetailTurnEvents(ctrl, {
            worker: doneWorker,
            detail: finalDoneDetail500,
            selectedTurnId: "turn-res",
            previousWorkerState: prev,
            forceResetTurn: false,
            maxBatches: 2,
            maxEvents: 200,
          });
        }
      },
    });

    const p1 = scheduler.trigger({ fromPoll: true });
    await new Promise((r) => setTimeout(r, 0));
    hidden = true;
    scheduler.setHidden(true);
    holdApplyResolve!();
    await p1;

    // Reveal with interrupted forceDetail; 1st dashboard fetch throws -> scheduler keeps resume retry at 2.5s!
    hidden = false;
    scheduler.setHidden(false, { forceDetail: true, skipNoopRender: true });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fetchAttempt, 2);
    assert.equal(scheduler.hasTimer, true, "failed resume fetch must schedule retry even in recap");
    const retryEntry = [...scheduled.values()][0]!;
    assert.equal(retryEntry.delay, POLL_ACTIVE_WORKING_MS);

    // Execute retry timer: succeeds and forwards ctx.forceDetail = true to sync!
    const retryId = [...scheduled.keys()][0]!;
    scheduled.delete(retryId);
    retryEntry.fn();
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(fetchAttempt, 3);
    assert.deepEqual(observedForceDetails, [true]);
    assert.equal(inlineTurnEvents.at(-1)?.id, 620);
    assert.equal(inlinePendingCatchUp, null);
    assert.equal(scheduler.hasTimer, false, "recap stops cleanly once resumed fetch + catch-up settle");
    scheduler.dispose();

    // Part B: Persistent dashboard resume failure stops cleanly after MAX_PENDING_CATCHUP_RETRIES (6).
    let failHidden = false;
    let persistentFails = 0;
    const capScheduled = new Map<number, () => void>();
    let capNextId = 1;
    const capScheduler = createPollScheduler({
      timers: {
        setTimeout: (fn) => {
          const id = capNextId++;
          capScheduled.set(id, fn);
          return id;
        },
        clearTimeout: (id) => {
          capScheduled.delete(Number(id));
        },
      },
      isHidden: () => failHidden,
      getDelay: () => null,
      fetch: async () => {
        persistentFails += 1;
        throw new Error("persistent dashboard outage");
      },
      isCurrent: () => true,
      apply: async () => {},
    });

    // Interrupt while initial request is pending to simulate pendingOnVisible queue on reveal.
    failHidden = true;
    capScheduler.setHidden(true);
    failHidden = false;
    capScheduler.setHidden(false, { forceDetail: true });
    await new Promise((r) => setTimeout(r, 0));
    while (capScheduled.size > 0) {
      const id = [...capScheduled.keys()][0]!;
      const fn = capScheduled.get(id)!;
      capScheduled.delete(id);
      fn();
      await new Promise((r) => setTimeout(r, 0));
    }
    assert.equal(persistentFails, MAX_PENDING_CATCHUP_RETRIES, "resume failures must stop at MAX_PENDING_CATCHUP_RETRIES");
    assert.equal(capScheduler.hasTimer, false);
    capScheduler.dispose();
  });

  it("merges host manual refresh with pendingResumeRetry so a failing host refresh never drops the 2.5s retry", async () => {
    const mkEv = (id: number, turnId = "turn-host"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-host",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: `evt-${id}`,
      meta_json: null,
      created_at: 4000 + id,
    });
    const doneTurn = makeTurn({ id: "turn-host", status: "completed", ended_at: 9000 });
    const doneWorker = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-host",
      state: "waiting",
      latest_turn: doneTurn,
      latest_event: mkEv(620),
    });
    const doneRecapSnap = makeSnapshot({
      swarm: {
        id: "sw-host",
        title: "Host Refresh Merge",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "done",
        plan_json: null,
        created_at: 1000,
        updated_at: 9000,
      },
      workers: [doneWorker],
    });
    const finalDoneDetail500: WorkerDetailPayload = {
      worker: doneWorker,
      turns: [doneTurn],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };

    let hidden = false;
    let attempt = 0;
    let finalDetailApplied = false;
    let inlineTurnEvents: WorkerEvent[] = Array.from({ length: 200 }, (_, i) => mkEv(381 + i));
    let inlineTurnEventsTurnId: string | null = "turn-host";
    let inlinePendingCatchUp: PendingCatchUp | null = null;
    const ctrl: TurnCatchUpController = {
      getTurnEvents: () => inlineTurnEvents,
      setTurnEvents: (next) => {
        inlineTurnEvents = next;
      },
      getTurnEventsTurnId: () => inlineTurnEventsTurnId,
      setTurnEventsTurnId: (id) => {
        inlineTurnEventsTurnId = id;
      },
      getPendingCatchUp: () => inlinePendingCatchUp,
      setPendingCatchUp: (next) => {
        inlinePendingCatchUp = next;
      },
      isCurrent: () => true,
      fetchTurnEvents: async (_t, after) => {
        assert.equal(after, 580);
        return { events: Array.from({ length: 40 }, (_, i) => mkEv(581 + i)) };
      },
    };

    let nextTimerId = 1;
    const scheduled = new Map<number, { delay: number; fn: () => void }>();
    const scheduler = createPollScheduler({
      timers: {
        setTimeout: (fn, ms) => {
          const id = nextTimerId++;
          scheduled.set(id, { delay: ms, fn });
          return id;
        },
        clearTimeout: (id) => {
          scheduled.delete(Number(id));
        },
      },
      isHidden: () => hidden,
      getDelay: () =>
        nextPollDelay(doneRecapSnap, {
          hidden,
          surface: "inline",
          inlineMode: "recap",
          hasPendingCatchUp: Boolean(inlinePendingCatchUp),
        }),
      fetch: async () => {
        attempt += 1;
        if (attempt === 1 || attempt === 2) {
          throw new Error(`outage-${attempt}`);
        }
        return doneRecapSnap;
      },
      isCurrent: () => true,
      apply: async (_snap, ctx) => {
        assert.equal(ctx.forceDetail, true, "absorbed host failure must preserve forceDetail");
        finalDetailApplied = true;
        await reconcilePostDetailTurnEvents(ctrl, {
          worker: doneWorker,
          detail: finalDoneDetail500,
          selectedTurnId: "turn-host",
          previousWorkerState: "working",
          forceResetTurn: false,
          maxBatches: 2,
          maxEvents: 200,
        });
      },
    });

    // Queue pendingOnVisible and reveal: 1st attempt fails -> arms 2.5s retry.
    hidden = true;
    scheduler.setHidden(true);
    hidden = false;
    scheduler.setHidden(false, { forceDetail: true, skipNoopRender: true });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(attempt, 1);
    assert.equal(scheduler.hasTimer, true);
    assert.equal([...scheduled.values()][0]!.delay, POLL_ACTIVE_WORKING_MS);

    // Host triggers a manual refresh while 2.5s retry is waiting -> fails too -> retry timer MUST remain armed!
    await scheduler.trigger({ fromPoll: false });
    assert.equal(attempt, 2);
    assert.equal(scheduler.hasTimer, true, "failing manual host refresh must not drop pendingResumeRetry");
    assert.equal([...scheduled.values()][0]!.delay, POLL_ACTIVE_WORKING_MS);

    // Next 2.5s timer fires -> 3rd attempt succeeds with preserved forceDetail, reaches 620, and stops!
    const retryId = [...scheduled.keys()][0]!;
    const retryFn = scheduled.get(retryId)!.fn;
    scheduled.delete(retryId);
    retryFn();
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(attempt, 3);
    assert.equal(finalDetailApplied, true);
    assert.equal(inlineTurnEvents.at(-1)?.id, 620);
    assert.equal(inlinePendingCatchUp, null);
    assert.equal(scheduler.hasTimer, false);
    scheduler.dispose();

    // Persistent mixed resume + host failures still terminate cleanly at MAX_PENDING_CATCHUP_RETRIES (6).
    let mixedHidden = false;
    let mixedAttempts = 0;
    const mixedTimers = new Map<number, () => void>();
    let mixedNextId = 1;
    const mixedScheduler = createPollScheduler({
      timers: {
        setTimeout: (fn) => {
          const id = mixedNextId++;
          mixedTimers.set(id, fn);
          return id;
        },
        clearTimeout: (id) => {
          mixedTimers.delete(Number(id));
        },
      },
      isHidden: () => mixedHidden,
      getDelay: () => null,
      fetch: async () => {
        mixedAttempts += 1;
        throw new Error("outage");
      },
      isCurrent: () => true,
      apply: async () => {},
    });
    mixedHidden = true;
    mixedScheduler.setHidden(true);
    mixedHidden = false;
    mixedScheduler.setHidden(false, { forceDetail: true });
    await new Promise((r) => setTimeout(r, 0));
    await mixedScheduler.trigger({ fromPoll: false });
    while (mixedTimers.size > 0) {
      const id = [...mixedTimers.keys()][0]!;
      const fn = mixedTimers.get(id)!;
      mixedTimers.delete(id);
      fn();
      await new Promise((r) => setTimeout(r, 0));
    }
    assert.equal(mixedAttempts, MAX_PENDING_CATCHUP_RETRIES);
    assert.equal(mixedScheduler.hasTimer, false);
    mixedScheduler.dispose();
  });

  it("preserves pending detail retry across collapse and fetches stale terminal detail immediately on re-expand", async () => {
    const mkEv = (id: number, turnId = "turn-col"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-col",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: `evt-${id}`,
      meta_json: null,
      created_at: 5000 + id,
    });
    const runningTurn = makeTurn({ id: "turn-col", status: "running" });
    const doneTurn = makeTurn({ id: "turn-col", status: "completed", ended_at: 9000 });
    const runningWorker = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-col",
      state: "working",
      latest_turn: runningTurn,
      latest_event: mkEv(580),
    });
    const doneWorker = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-col",
      state: "waiting",
      latest_turn: doneTurn,
      latest_event: mkEv(620),
    });
    const runningDetail: WorkerDetailPayload = {
      worker: runningWorker,
      turns: [runningTurn],
      latest_turn_events: Array.from({ length: 200 }, (_, i) => mkEv(381 + i)),
      diff: null,
    };
    const finalDoneDetail500: WorkerDetailPayload = {
      worker: doneWorker,
      turns: [doneTurn],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };
    const doneSnap = makeSnapshot({
      swarm: {
        id: "sw-col",
        title: "Collapse Reopen",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "done",
        plan_json: null,
        created_at: 1000,
        updated_at: 9000,
      },
      workers: [doneWorker],
    });

    let collapsed = false;
    const expanded = "auditor-1";
    let detail: WorkerDetailPayload = runningDetail;
    let inlineTurnEvents: WorkerEvent[] = Array.from({ length: 200 }, (_, i) => mkEv(381 + i));
    let inlineTurnEventsTurnId: string | null = "turn-col";
    let inlinePendingCatchUp: PendingCatchUp | null = null;
    let inlinePendingDetailRetry: PendingDetailRetry | null = null;
    let lastInlineDetailKey: string | null = computeWorkerDetailKey(
      makeSnapshot({ workers: [runningWorker], swarm: { ...doneSnap.swarm!, status: "active" } }),
      runningWorker,
    );
    let lastInlineWorkerState: WorkerState = "working";
    let detailAttempts = 0;

    const scheduled = new Map<number, () => void>();
    let nextTimerId = 1;
    const ctrl: TurnCatchUpController = {
      getTurnEvents: () => inlineTurnEvents,
      setTurnEvents: (next) => {
        inlineTurnEvents = next;
        detail = { ...detail, latest_turn_events: next };
      },
      getTurnEventsTurnId: () => inlineTurnEventsTurnId,
      setTurnEventsTurnId: (id) => {
        inlineTurnEventsTurnId = id;
      },
      getPendingCatchUp: () => inlinePendingCatchUp,
      setPendingCatchUp: (next) => {
        inlinePendingCatchUp = next;
      },
      isCurrent: () => true,
      fetchTurnEvents: async (_t, after) => {
        assert.equal(after, 580);
        return { events: Array.from({ length: 40 }, (_, i) => mkEv(581 + i)) };
      },
    };

    const hasInlineWork = () =>
      Boolean(
        (inlinePendingCatchUp || (inlinePendingDetailRetry && !inlinePendingDetailRetry.exhausted)) &&
          !collapsed,
      );

    const scheduler = createPollScheduler({
      timers: {
        setTimeout: (fn) => {
          const id = nextTimerId++;
          scheduled.set(id, fn);
          return id;
        },
        clearTimeout: (id) => {
          scheduled.delete(Number(id));
        },
      },
      isHidden: () => false,
      getDelay: () =>
        nextPollDelay(doneSnap, {
          hidden: false,
          surface: "inline",
          inlineMode: "recap",
          hasPendingCatchUp: hasInlineWork(),
        }),
      fetch: async () => doneSnap,
      isCurrent: () => true,
      apply: async (snap) => {
        await runExpandedSync(snap, Boolean(inlinePendingDetailRetry && !inlinePendingDetailRetry.exhausted));
      },
    });

    const runExpandedSync = async (snap: DashboardSnapshot, forceDetail: boolean) => {
      const plan = planWorkerDetailSync({
        snapshot: snap,
        selectedWorkerName: expanded,
        detailVisible: !collapsed,
        currentDetail: detail,
        currentSwarmId: "sw-col",
        lastSyncedDetailKey: lastInlineDetailKey,
        previousWorkerState: lastInlineWorkerState,
        selectedTurnId: "turn-col",
        knownTurnEventTailId: inlineTurnEvents.at(-1)?.id ?? 0,
        forceDetail,
        pendingCatchUp: inlinePendingCatchUp,
        turnEventsTurnId: inlineTurnEventsTurnId,
      });
      if (plan.fetchDetail) {
        detailAttempts += 1;
        if (detailAttempts === 1) {
          inlinePendingDetailRetry = recordPendingDetailRetry(inlinePendingDetailRetry, {
            swarmId: "sw-col",
            workerName: "auditor-1",
            detailKey: plan.detailKey,
          });
          return;
        }
        inlinePendingDetailRetry = null;
        detail = finalDoneDetail500;
        lastInlineDetailKey = plan.detailKey;
        const prevState = lastInlineWorkerState;
        lastInlineWorkerState = doneWorker.state;
        await reconcilePostDetailTurnEvents(ctrl, {
          worker: doneWorker,
          detail: finalDoneDetail500,
          selectedTurnId: "turn-col",
          previousWorkerState: prevState,
          forceResetTurn: false,
          maxBatches: 2,
          maxEvents: 200,
        });
      }
    };

    // Poll 1: detail fails once; retry queued & 2.5s timer armed.
    await scheduler.trigger({ fromPoll: true });
    assert.equal(detailAttempts, 1);
    assert.ok(inlinePendingDetailRetry);
    assert.equal(scheduler.hasTimer, true);

    // Click collapse: retry is preserved (NOT cleared!), while timer stops cleanly.
    collapsed = true;
    scheduler.scheduleNext();
    assert.ok(inlinePendingDetailRetry, "collapse must retain inlinePendingDetailRetry while paused");
    assert.equal(scheduler.hasTimer, false, "collapsed recap cancels poll timer");

    // Re-expand: immediately syncs stale running detail, fetches terminal detail + 620, clears retry, and stops timer!
    collapsed = false;
    const activeRetry = inlinePendingDetailRetry as PendingDetailRetry | null;
    await runExpandedSync(doneSnap, Boolean(activeRetry && !activeRetry.exhausted));
    scheduler.scheduleNext();

    assert.equal(detailAttempts, 2);
    assert.equal(detail.worker.state, "waiting");
    assert.equal(inlineTurnEvents.at(-1)?.id, 620);
    assert.equal(inlinePendingDetailRetry, null);
    assert.equal(inlinePendingCatchUp, null);
    assert.equal(scheduler.hasTimer, false);
    scheduler.dispose();
  });

  it("keeps recap polling at 2.5s while swarm is done with working workers or closing, then stops when settled", async () => {
    const workingTurn = makeTurn({ id: "turn-close", status: "running" });
    const settledTurn = makeTurn({ id: "turn-close", status: "completed", ended_at: 9000 });
    const doneClosingWorkingSnap = makeSnapshot({
      swarm: {
        id: "sw-close",
        title: "Closing Recap",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "done",
        closing_state: "closing",
        plan_json: null,
        created_at: 1000,
        updated_at: 8000,
      },
      workers: [makeWorker({ name: "auditor-1", swarm_id: "sw-close", state: "working", latest_turn: workingTurn })],
    });
    const doneStillWorkingSnap = makeSnapshot({
      swarm: { ...doneClosingWorkingSnap.swarm!, closing_state: "open" },
      workers: [makeWorker({ name: "auditor-1", swarm_id: "sw-close", state: "working", latest_turn: workingTurn })],
    });
    const settledSnap = makeSnapshot({
      swarm: { ...doneClosingWorkingSnap.swarm!, closing_state: "open" },
      workers: [makeWorker({ name: "auditor-1", swarm_id: "sw-close", state: "waiting", latest_turn: settledTurn })],
    });

    assert.equal(
      nextPollDelay(doneClosingWorkingSnap, { hidden: false, surface: "inline", inlineMode: "recap" }),
      POLL_ACTIVE_WORKING_MS,
    );
    assert.equal(
      nextPollDelay(doneStillWorkingSnap, { hidden: false, surface: "inline", inlineMode: "recap" }),
      POLL_ACTIVE_WORKING_MS,
    );
    assert.equal(
      nextPollDelay(settledSnap, { hidden: false, surface: "inline", inlineMode: "recap" }),
      null,
    );

    let pollCount = 0;
    let currentSnap = doneClosingWorkingSnap;
    const scheduled = new Map<number, { delay: number; fn: () => void }>();
    let nextTimerId = 1;
    const scheduler = createPollScheduler({
      timers: {
        setTimeout: (fn, ms) => {
          const id = nextTimerId++;
          scheduled.set(id, { delay: ms, fn });
          return id;
        },
        clearTimeout: (id) => {
          scheduled.delete(Number(id));
        },
      },
      isHidden: () => false,
      getDelay: () => nextPollDelay(currentSnap, { hidden: false, surface: "inline", inlineMode: "recap" }),
      fetch: async () => {
        pollCount += 1;
        return pollCount === 1 ? doneStillWorkingSnap : settledSnap;
      },
      isCurrent: () => true,
      apply: async (snap) => {
        currentSnap = snap;
      },
    });

    // Initial schedule on done + closing -> 2.5s active timer.
    scheduler.scheduleNext();
    assert.equal(scheduler.hasTimer, true);
    assert.equal([...scheduled.values()][0]!.delay, POLL_ACTIVE_WORKING_MS);

    // Tick 1: swarm no longer closing, but worker still working -> keeps 2.5s timer!
    const id1 = [...scheduled.keys()][0]!;
    const fn1 = scheduled.get(id1)!.fn;
    scheduled.delete(id1);
    fn1();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(currentSnap.workers[0]!.state, "working");
    assert.equal(scheduler.hasTimer, true);
    assert.equal([...scheduled.values()][0]!.delay, POLL_ACTIVE_WORKING_MS);

    // Tick 2: worker settled & waiting -> timer stops cleanly (null)!
    const id2 = [...scheduled.keys()][0]!;
    const fn2 = scheduled.get(id2)!.fn;
    scheduled.delete(id2);
    fn2();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(currentSnap.workers[0]!.state, "waiting");
    assert.equal(scheduler.hasTimer, false);
    scheduler.dispose();
  });

  async function withInlineTestHarness(
    search: string,
    fetchHandler: (url: string) => Promise<{ ok: boolean; status?: number; body: unknown }>,
    run: (ctx: {
      clickAction: (action: string, worker?: string) => void;
      timers: Map<number, { delay: number; fn: () => void }>;
      fireNextTimer: () => Promise<void>;
      flushMicrotasks: () => Promise<void>;
      getMarkup: () => string;
    }) => Promise<void>,
    injectedMcpApp?: Parameters<typeof bootInlineUiForTest>[0],
  ): Promise<void> {
    const g = globalThis as Record<string, unknown>;
    const saved = {
      defer: g.__POLY_SWARM_DEFER_INLINE_BOOT__,
      embedWorkbench: g.__POLY_SWARM_EMBED_WORKBENCH__,
      window: g.window,
      document: g.document,
      fetch: g.fetch,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      HTMLButtonElement: g.HTMLButtonElement,
      HTMLInputElement: g.HTMLInputElement,
    };
    const realSetTimeout = saved.setTimeout;
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => realSetTimeout(r, 0));
      }
    };

    class MockElement {
      dataset: Record<string, string> = {};
      id = "";
      hidden = false;
      select(): void {}
      focus(): void {}
      closest(): MockElement | null {
        return null;
      }
    }
    class MockButtonElement extends MockElement {}
    class MockInputElement extends MockElement {}

    const rootListeners = new Map<string, Array<(ev: unknown) => void>>();
    let markup = "";
    const root = {
      innerHTML: "",
      contains: () => false,
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = rootListeners.get(type) ?? [];
        list.push(fn);
        rootListeners.set(type, list);
      },
    };
    Object.defineProperty(root, "innerHTML", {
      get: () => markup,
      set: (value: string) => {
        markup = value;
      },
    });

    const timers = new Map<number, { delay: number; fn: () => void }>();
    let nextTimerId = 1;
    let nextIntervalId = 1;
    const docListeners = new Map<string, Set<() => void>>();

    const mockWindow: Record<string, unknown> = {
      location: { origin: injectedMcpApp ? "null" : "http://127.0.0.1:4100", search },
      frameElement: null,
      setInterval: () => nextIntervalId++,
      clearInterval: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    };
    mockWindow.parent = mockWindow;

    const mockDocument = {
      visibilityState: "visible",
      activeElement: null,
      documentElement: {
        dataset: {} as Record<string, string>,
        lang: "",
        style: { setProperty: () => {}, removeProperty: () => {} },
        classList: { toggle: () => {} },
        toggleAttribute: () => {},
      },
      getElementById: (id: string) => (id === "root" ? root : null),
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: () => void) => {
        const set = docListeners.get(type) ?? new Set<() => void>();
        set.add(fn);
        docListeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };

    try {
      g.__POLY_SWARM_DEFER_INLINE_BOOT__ = true;
      g.__POLY_SWARM_EMBED_WORKBENCH__ = false;
      g.HTMLButtonElement = MockButtonElement;
      g.HTMLInputElement = MockInputElement;
      g.window = mockWindow;
      g.document = mockDocument;
      g.setTimeout = ((fn: () => void, ms = 0) => {
        const id = nextTimerId++;
        timers.set(id, { delay: ms, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout;
      g.clearTimeout = ((id: unknown) => {
        timers.delete(Number(id));
      }) as typeof clearTimeout;
      g.fetch = async (input: unknown) => {
        const url = typeof input === "string" ? input : String(input);
        const res = await fetchHandler(url);
        return {
          ok: res.ok,
          status: res.status ?? (res.ok ? 200 : 500),
          json: async () => res.body,
          text: async () => (typeof res.body === "string" ? res.body : JSON.stringify(res.body)),
        };
      };

      await bootInlineUiForTest(injectedMcpApp);
      await flushMicrotasks();

      const clickAction = (action: string, worker?: string) => {
        const btn = new MockButtonElement();
        btn.dataset.action = action;
        if (worker) btn.dataset.worker = worker;
        const ev = {
          target: {
            closest: (selector: string) => (selector === "[data-action]" ? btn : null),
          },
        };
        for (const fn of rootListeners.get("click") ?? []) {
          fn(ev);
        }
      };

      const fireNextTimer = async () => {
        const first = timers.entries().next().value as [number, { delay: number; fn: () => void }] | undefined;
        assert.ok(first, "expected an armed timer to fire");
        timers.delete(first[0]);
        first[1].fn();
        await flushMicrotasks();
      };

      await run({
        clickAction,
        timers,
        fireNextTimer,
        flushMicrotasks,
        getMarkup: () => markup,
      });
    } finally {
      disposeInlineUiForTest();
      g.__POLY_SWARM_DEFER_INLINE_BOOT__ = saved.defer;
      g.__POLY_SWARM_EMBED_WORKBENCH__ = saved.embedWorkbench;
      g.window = saved.window;
      g.document = saved.document;
      g.fetch = saved.fetch;
      globalThis.setTimeout = saved.setTimeout;
      globalThis.clearTimeout = saved.clearTimeout;
      g.HTMLButtonElement = saved.HTMLButtonElement;
      g.HTMLInputElement = saved.HTMLInputElement;
    }
  }

  it("opens the WorkBuddy panel directly from the inline card and approval badge", async () => {
    const swarmId = "sw-7f6f49cd";
    const author = makeWorker({ name: "author" });
    const reviewer = makeWorker({ name: "reviewer", role: "verifier", review_of: "author", pending_approval_count: 1 });
    const snap = makeSnapshot({
      swarm: { ...makeSnapshot().swarm!, id: swarmId },
      workers: [author, reviewer],
      ui_focus: {
        swarm_id: swarmId, worker_name: null, tab: "detail", seq: 1,
        updated_at: Date.now(), workbench_alive: false,
      },
    });
    const calls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
    const mcpApp: {
      ontoolinput?: (params: { arguments?: Record<string, unknown> }) => void;
      ontoolresult?: (result: { structuredContent?: Record<string, unknown> }) => void;
      ontoolcancelled?: () => void;
      onhostcontextchanged?: (ctx: Record<string, unknown>) => void;
      onteardown?: () => Promise<Record<string, unknown>>;
      connect: () => Promise<void>;
      getHostContext: () => Record<string, unknown>;
      getHostCapabilities: () => Record<string, unknown>;
      getHostVersion: () => { name: string; version: string };
      callServerTool: (req: { name: string; arguments?: Record<string, unknown> }) => Promise<{ structuredContent: unknown }>;
    } = {
      connect: async () => {},
      getHostContext: () => ({ workbuddy: true, containerDimensions: { maxHeight: 180 } }),
      getHostCapabilities: () => ({}),
      getHostVersion: () => ({ name: "WorkBuddy", version: "1" }),
      callServerTool: async (request) => {
        calls.push(request);
        assert.equal(request.name, "poly_swarm_open");
        return { structuredContent: { ui_focus: { ...snap.ui_focus, worker_name: request.arguments?.worker_name ?? null, seq: calls.length + 1, workbench_alive: true } } };
      },
    };

    await withInlineTestHarness("", async () => ({ ok: true, body: {} }), async (ctx) => {
      mcpApp.ontoolresult?.({ structuredContent: snap as unknown as Record<string, unknown> });
      assert.match(ctx.getMarkup(), /data-action="open-workbuddy-sidebar"/);
      ctx.clickAction("open-workbuddy-sidebar");
      await ctx.flushMicrotasks();
      assert.deepEqual(calls[0], {
        name: "poly_swarm_open",
        arguments: { swarm_id: swarmId, worker_name: "author", tab: "detail", auto_select: false },
      });

      ctx.clickAction("approval-focus", "reviewer");
      await ctx.flushMicrotasks();
      assert.deepEqual(calls[1], {
        name: "poly_swarm_open",
        arguments: { swarm_id: swarmId, worker_name: "reviewer", tab: "detail", auto_select: false },
      });
    }, mcpApp as unknown as Parameters<typeof bootInlineUiForTest>[0]);
  });

  it("coalesces in-flight retry loadDetail across 6 collapse/re-expand cycles, applies valid response to 620, and stops polling", async () => {
    const mkEv = (id: number, turnId = "turn-coalesce"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-coalesce",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "tool_result",
      title: null,
      content: `evt-${id}`,
      meta_json: null,
      created_at: 5000 + id,
    });
    const runningTurn = makeTurn({ id: "turn-coalesce", status: "running" });
    const doneTurn = makeTurn({ id: "turn-coalesce", status: "completed", ended_at: 9000 });
    const runningWorker = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-coalesce",
      state: "working",
      latest_turn: runningTurn,
      latest_event: mkEv(580),
    });
    const doneWorker = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-coalesce",
      state: "waiting",
      latest_turn: doneTurn,
      latest_event: mkEv(620),
    });
    const runningSnap = makeSnapshot({
      swarm: {
        id: "sw-coalesce",
        title: "Coalesce Retry",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "active",
        plan_json: null,
        created_at: 1000,
        updated_at: 5000,
      },
      workers: [runningWorker],
    });
    const doneSnap = makeSnapshot({
      swarm: { ...runningSnap.swarm!, status: "done", updated_at: 9000 },
      workers: [doneWorker],
    });
    const runningDetail: WorkerDetailPayload = {
      worker: runningWorker,
      turns: [runningTurn],
      latest_turn_events: Array.from({ length: 200 }, (_, i) => mkEv(381 + i)),
      diff: null,
    };
    const finalDoneDetail500: WorkerDetailPayload = {
      worker: doneWorker,
      turns: [doneTurn],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };

    let currentSnap = runningSnap;
    let detailCallCount = 0;
    let detailMode: "running" | "fail" | "deferred-success" = "running";
    let releaseDeferredDetail: (() => void) | null = null;
    let turnEventsCalls = 0;

    await withInlineTestHarness(
      "?swarm_id=sw-coalesce&mode=recap",
      async (url) => {
        if (url.startsWith("/api/dashboard")) {
          return { ok: true, body: currentSnap };
        }
        if (url.startsWith("/api/worker")) {
          detailCallCount += 1;
          if (detailMode === "running") {
            return { ok: true, body: runningDetail };
          }
          if (detailMode === "fail") {
            return { ok: false, status: 503, body: "temporary detail outage" };
          }
          await new Promise<void>((resolve) => {
            releaseDeferredDetail = resolve;
          });
          return { ok: true, body: finalDoneDetail500 };
        }
        if (url.startsWith("/api/turn-events")) {
          turnEventsCalls += 1;
          const u = new URL(url, "http://127.0.0.1");
          assert.equal(u.searchParams.get("after_event_id"), "580");
          return {
            ok: true,
            body: { turn: doneTurn, events: Array.from({ length: 40 }, (_, i) => mkEv(581 + i)) },
          };
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      async ({ clickAction, timers, fireNextTimer, flushMicrotasks, getMarkup }) => {
        // ?mode=recap boots collapsed; click pill to expand card, then expand auditor-1.
        assert.equal(getInlineUiTestState().collapsed, true);
        clickAction("collapse");
        await flushMicrotasks();
        assert.equal(getInlineUiTestState().collapsed, false);
        clickAction("worker", "auditor-1");
        await flushMicrotasks();
        assert.equal(detailCallCount, 1);
        assert.equal(getInlineUiTestState().detail?.worker.state, "working");
        assert.equal(getInlineUiTestState().turnEvents.at(-1)?.id, 580);

        // Transition snapshot to terminal done and arm first retry via failing detail fetch.
        currentSnap = doneSnap;
        detailMode = "fail";
        await fireNextTimer();
        assert.equal(detailCallCount, 2);
        assert.equal(getInlineUiTestState().pendingDetailRetry?.retries, 1);
        assert.equal(timers.size, 1);

        // Fire auto-retry with a deferred detail RPC (now in flight).
        detailMode = "deferred-success";
        const autoRetryPromise = fireNextTimer();
        await flushMicrotasks();
        assert.equal(detailCallCount, 3);
        assert.equal(getInlineUiTestState().inFlightDetailActive, true);

        // Collapse and re-expand 6 times while auto-retry is in flight: zero duplicate RPCs!
        for (let i = 0; i < 6; i++) {
          clickAction("collapse");
          await flushMicrotasks();
          clickAction("collapse");
          await flushMicrotasks();
        }
        assert.equal(detailCallCount, 3, "6 collapse/re-expand cycles must coalesce onto the 1 in-flight retry");
        assert.equal(getInlineUiTestState().collapsed, false);

        // Resolve original in-flight auto-retry -> response must NOT be discarded!
        assert.ok(releaseDeferredDetail);
        releaseDeferredDetail();
        await autoRetryPromise;
        await flushMicrotasks();

        const st = getInlineUiTestState();
        assert.equal(detailCallCount, 3, "no extra app_get_worker_detail emitted after resolve");
        assert.equal(turnEventsCalls, 1, "catch-up delta runs once to 620");
        assert.equal(st.detail?.worker.state, "waiting");
        assert.equal(st.turnEvents.at(-1)?.id, 620);
        assert.equal(st.pendingDetailRetry, null);
        assert.equal(st.pendingCatchUp, null);
        assert.equal(st.inFlightDetailActive, false);
        assert.equal(st.hasTimer, false);
        assert.ok(getMarkup().includes("evt-620"));
      },
    );
  });

  it("caps total app_get_worker_detail retries at 6 when collapsing and re-expanding during persistent failures", async () => {
    const mkEv = (id: number, turnId = "turn-cap"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-cap",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: `evt-${id}`,
      meta_json: null,
      created_at: 5000 + id,
    });
    const runningTurn = makeTurn({ id: "turn-cap", status: "running" });
    const doneTurn = makeTurn({ id: "turn-cap", status: "completed", ended_at: 9000 });
    const runningWorker = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-cap",
      state: "working",
      latest_turn: runningTurn,
      latest_event: mkEv(580),
    });
    const doneWorker = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-cap",
      state: "waiting",
      latest_turn: doneTurn,
      latest_event: mkEv(620),
    });
    const runningSnap = makeSnapshot({
      swarm: {
        id: "sw-cap",
        title: "Cap Retries",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "active",
        plan_json: null,
        created_at: 1000,
        updated_at: 5000,
      },
      workers: [runningWorker],
    });
    const doneSnap = makeSnapshot({
      swarm: { ...runningSnap.swarm!, status: "done", updated_at: 9000 },
      workers: [doneWorker],
    });
    const runningDetail: WorkerDetailPayload = {
      worker: runningWorker,
      turns: [runningTurn],
      latest_turn_events: Array.from({ length: 200 }, (_, i) => mkEv(381 + i)),
      diff: null,
    };

    let currentSnap = runningSnap;
    let initialDetailCalls = 0;
    let terminalRetryDetailCalls = 0;
    let holdAttempt2: ((ok: boolean) => void) | null = null;

    await withInlineTestHarness(
      "?swarm_id=sw-cap&mode=recap",
      async (url) => {
        if (url.startsWith("/api/dashboard")) {
          return { ok: true, body: currentSnap };
        }
        if (url.startsWith("/api/worker")) {
          if (currentSnap === runningSnap) {
            initialDetailCalls += 1;
            return { ok: true, body: runningDetail };
          }
          terminalRetryDetailCalls += 1;
          if (terminalRetryDetailCalls === 2) {
            await new Promise<void>((resolve) => {
              holdAttempt2 = () => resolve();
            });
          }
          return { ok: false, status: 503, body: "persistent detail outage" };
        }
        if (url.startsWith("/api/turn-events")) {
          return { ok: false, status: 503, body: "persistent turn-events outage" };
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      async ({ clickAction, timers, fireNextTimer, flushMicrotasks }) => {
        clickAction("collapse");
        await flushMicrotasks();
        assert.equal(getInlineUiTestState().collapsed, false);
        clickAction("worker", "auditor-1");
        await flushMicrotasks();
        assert.equal(initialDetailCalls, 1);

        // Terminal failure #1 -> arms 2.5s retry timer.
        currentSnap = doneSnap;
        await fireNextTimer();
        assert.equal(terminalRetryDetailCalls, 1);
        assert.equal(getInlineUiTestState().pendingDetailRetry?.retries, 1);
        assert.equal(timers.size, 1);

        // Auto-retry #2 stays in flight while user toggles collapse/re-expand 6 times.
        const retry2Promise = fireNextTimer();
        await flushMicrotasks();
        assert.equal(terminalRetryDetailCalls, 2);
        for (let i = 0; i < 6; i++) {
          clickAction("collapse");
          await flushMicrotasks();
          clickAction("collapse");
          await flushMicrotasks();
        }
        assert.equal(terminalRetryDetailCalls, 2, "must coalesce all 6 re-expands into retry #2");

        // Reject retry #2 -> retries increments to 2 cleanly, then drive retries #3..#6.
        assert.ok(holdAttempt2);
        holdAttempt2(false);
        await retry2Promise;
        await flushMicrotasks();
        assert.equal(getInlineUiTestState().pendingDetailRetry?.retries, 2);

        while (timers.size > 0) {
          await fireNextTimer();
        }

        const st = getInlineUiTestState();
        assert.equal(terminalRetryDetailCalls, MAX_PENDING_CATCHUP_RETRIES, "must not amplify 6 retries to 12");
        assert.equal(st.pendingDetailRetry?.exhausted, true);
        assert.equal(st.pendingDetailRetry?.retries, MAX_PENDING_CATCHUP_RETRIES);
        assert.equal(st.hasTimer, false);

        // Even collapsing & re-expanding after exhaustion must never issue retry #7 for app_get_worker_detail.
        clickAction("collapse");
        await flushMicrotasks();
        clickAction("collapse");
        await flushMicrotasks();
        while (timers.size > 0) {
          await fireNextTimer();
        }
        assert.equal(terminalRetryDetailCalls, MAX_PENDING_CATCHUP_RETRIES);
        assert.equal(getInlineUiTestState().hasTimer, false);
      },
    );
  });

  it("coalesces in-flight fetchInlineTurnEventsDelta across collapse and re-expand cycles to a single app_get_turn_events call", async () => {
    const mkEv = (id: number, turnId = "turn-ev-coalesce"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-ev",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "text",
      title: null,
      content: `evt-${id}`,
      meta_json: null,
      created_at: 5000 + id,
    });
    const runningTurn = makeTurn({ id: "turn-ev-coalesce", status: "running" });
    const doneTurn = makeTurn({ id: "turn-ev-coalesce", status: "completed", ended_at: 9000 });
    const runningWorker = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-ev",
      state: "working",
      latest_turn: runningTurn,
      latest_event: mkEv(580),
    });
    const doneWorker = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-ev",
      state: "waiting",
      latest_turn: doneTurn,
      latest_event: mkEv(620),
    });
    const runningSnap = makeSnapshot({
      swarm: {
        id: "sw-ev",
        title: "Coalesce Delta",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "active",
        plan_json: null,
        created_at: 1000,
        updated_at: 5000,
      },
      workers: [runningWorker],
    });
    const doneSnap = makeSnapshot({
      swarm: { ...runningSnap.swarm!, status: "done", updated_at: 9000 },
      workers: [doneWorker],
    });
    const runningDetail: WorkerDetailPayload = {
      worker: runningWorker,
      turns: [runningTurn],
      latest_turn_events: Array.from({ length: 200 }, (_, i) => mkEv(381 + i)),
      diff: null,
    };
    const finalDoneDetail500: WorkerDetailPayload = {
      worker: doneWorker,
      turns: [doneTurn],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };

    let currentSnap = runningSnap;
    let turnEventsCalls = 0;
    let releaseDeferredTurnEvents: (() => void) | null = null;

    await withInlineTestHarness(
      "?swarm_id=sw-ev&mode=recap",
      async (url) => {
        if (url.startsWith("/api/dashboard")) {
          return { ok: true, body: currentSnap };
        }
        if (url.startsWith("/api/worker")) {
          return {
            ok: true,
            body: currentSnap === runningSnap ? runningDetail : finalDoneDetail500,
          };
        }
        if (url.startsWith("/api/turn-events")) {
          turnEventsCalls += 1;
          if (turnEventsCalls === 1) {
            return { ok: false, status: 503, body: "turn-events temporarily unavailable" };
          }
          await new Promise<void>((resolve) => {
            releaseDeferredTurnEvents = resolve;
          });
          return {
            ok: true,
            body: { turn: doneTurn, events: Array.from({ length: 40 }, (_, i) => mkEv(581 + i)) },
          };
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      async ({ clickAction, timers, fireNextTimer, flushMicrotasks }) => {
        clickAction("collapse");
        await flushMicrotasks();
        assert.equal(getInlineUiTestState().collapsed, false);
        clickAction("worker", "auditor-1");
        await flushMicrotasks();
        assert.equal(getInlineUiTestState().turnEvents.at(-1)?.id, 580);

        // Next poll fetches doneDetail500 successfully, but initial catch-up turn-events fails once.
        currentSnap = doneSnap;
        await fireNextTimer();
        assert.equal(turnEventsCalls, 1);
        assert.equal(getInlineUiTestState().detail?.worker.state, "waiting");
        assert.ok(getInlineUiTestState().pendingCatchUp);
        assert.equal(timers.size, 1);

        // Auto-retry poll triggers fetchInlineTurnEventsDelta with a deferred /api/turn-events response.
        const deltaRetryPromise = fireNextTimer();
        await flushMicrotasks();
        assert.equal(turnEventsCalls, 2);
        assert.equal(getInlineUiTestState().inFlightTurnEventsActive, true);

        // Collapse and re-expand 6 times while fetchInlineTurnEventsDelta is in flight!
        for (let i = 0; i < 6; i++) {
          clickAction("collapse");
          await flushMicrotasks();
          clickAction("collapse");
          await flushMicrotasks();
        }
        assert.equal(turnEventsCalls, 2, "must coalesce all 6 re-expands onto the single in-flight app_get_turn_events");

        assert.ok(releaseDeferredTurnEvents);
        releaseDeferredTurnEvents();
        await deltaRetryPromise;
        await flushMicrotasks();

        const st = getInlineUiTestState();
        assert.equal(turnEventsCalls, 2);
        assert.equal(st.turnEvents.at(-1)?.id, 620);
        assert.equal(st.pendingCatchUp, null);
        assert.equal(st.inFlightTurnEventsActive, false);
        assert.equal(st.hasTimer, false);
      },
    );
  });

  it("continues catch-up from actual cursor when a newer terminal snapshot lifts targetEventId during an in-flight turn-events catch-up", async () => {
    const mkEv = (id: number, turnId = "turn-p11"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-p11",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "tool_result",
      title: null,
      content: `evt-${id}`,
      meta_json: null,
      created_at: 5000 + id,
    });
    const doneTurn = makeTurn({ id: "turn-p11", status: "completed", ended_at: 9000 });
    const worker600 = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-p11",
      state: "waiting",
      latest_turn: doneTurn,
      latest_event: mkEv(600),
    });
    const worker620 = makeWorker({
      ...worker600,
      latest_event: mkEv(620),
    });
    const snap600Active = makeSnapshot({
      swarm: {
        id: "sw-p11",
        title: "Target Lift CatchUp",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "active",
        plan_json: null,
        created_at: 1000,
        updated_at: 6000,
      },
      workers: [worker600],
    });
    const doneSnap620 = makeSnapshot({
      swarm: { ...snap600Active.swarm!, status: "done", updated_at: 9000 },
      workers: [worker620],
    });
    const detail500: WorkerDetailPayload = {
      worker: worker600,
      turns: [doneTurn],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };

    let currentSnap = snap600Active;
    let turnEventsCalls = 0;
    const seenAfterIds: string[] = [];
    let releaseCall2: (() => void) | null = null;

    await withInlineTestHarness(
      "?swarm_id=sw-p11&mode=recap",
      async (url) => {
        if (url.startsWith("/api/dashboard")) {
          return { ok: true, body: currentSnap };
        }
        if (url.startsWith("/api/worker")) {
          return { ok: true, body: detail500 };
        }
        if (url.startsWith("/api/turn-events")) {
          turnEventsCalls += 1;
          const after = new URL(url, "http://127.0.0.1").searchParams.get("after_event_id") ?? "";
          seenAfterIds.push(after);
          if (turnEventsCalls === 1) {
            return { ok: false, status: 503, body: "initial catch-up error" };
          }
          if (turnEventsCalls === 2) {
            assert.equal(after, "500");
            await new Promise<void>((resolve) => {
              releaseCall2 = resolve;
            });
            return {
              ok: true,
              body: { turn: doneTurn, events: Array.from({ length: 100 }, (_, i) => mkEv(501 + i)) },
            };
          }
          if (turnEventsCalls === 3) {
            assert.equal(after, "600");
            return {
              ok: true,
              body: { turn: doneTurn, events: Array.from({ length: 20 }, (_, i) => mkEv(601 + i)) },
            };
          }
          throw new Error(`unexpected extra turn-events call #${turnEventsCalls} after=${after}`);
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      async ({ clickAction, timers, fireNextTimer, flushMicrotasks, getMarkup }) => {
        // Expand recap card, open auditor-1 -> initial detail ok, catch-up fails once (pending target=600).
        clickAction("collapse");
        await flushMicrotasks();
        clickAction("worker", "auditor-1");
        await flushMicrotasks();
        assert.equal(turnEventsCalls, 1);
        assert.equal(getInlineUiTestState().pendingCatchUp?.targetEventId, 600);
        assert.equal(timers.size, 1);

        // Collapse (keeps active poll timer armed), then re-expand to fire deferred catch-up -> 600.
        clickAction("collapse");
        await flushMicrotasks();
        assert.equal(timers.size, 1);
        clickAction("collapse");
        await flushMicrotasks();
        assert.equal(turnEventsCalls, 2);
        assert.equal(getInlineUiTestState().inFlightTurnEventsActive, true);

        // While 501..600 is still in flight, background poll delivers terminal snapshot ending at 620.
        currentSnap = doneSnap620;
        await fireNextTimer();
        assert.equal(turnEventsCalls, 2, "must coalesce onto existing in-flight catch-up and lift its target");
        assert.equal(getInlineUiTestState().pendingCatchUp?.targetEventId, 620);

        // Release 501..600: must immediately follow up from cursor 600 -> 620 without stopping early!
        assert.ok(releaseCall2);
        releaseCall2();
        await flushMicrotasks();

        const st = getInlineUiTestState();
        assert.deepEqual(seenAfterIds, ["500", "500", "600"]);
        assert.equal(turnEventsCalls, 3);
        assert.equal(st.turnEvents.at(-1)?.id, 620);
        assert.equal(st.pendingCatchUp, null);
        assert.equal(st.hasTimer, false);
        assert.equal(st.inFlightTurnEventsActive, false);
        assert.ok(getMarkup().includes("evt-620"));
      },
    );
  });

  it("preserves an in-flight turn-events stream when loadDetail settles with terminal detail and coalesces catch-up without extra RPCs", async () => {
    const mkEv = (id: number, turnId = "turn-p12"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-p12",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "tool_result",
      title: null,
      content: `evt-${id}`,
      meta_json: null,
      created_at: 5000 + id,
    });
    const runningTurn = makeTurn({ id: "turn-p12", status: "running" });
    const doneTurn = makeTurn({ id: "turn-p12", status: "completed", ended_at: 9000 });
    const worker500 = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-p12",
      state: "working",
      latest_turn: runningTurn,
      latest_event: mkEv(500),
    });
    const worker560 = makeWorker({ ...worker500, latest_event: mkEv(560) });
    const worker620Done = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-p12",
      state: "waiting",
      latest_turn: doneTurn,
      latest_event: mkEv(620),
    });
    const snap500 = makeSnapshot({
      swarm: {
        id: "sw-p12",
        title: "Stream Upgrade",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "active",
        plan_json: null,
        created_at: 1000,
        updated_at: 5000,
      },
      workers: [worker500],
    });
    const snap560 = makeSnapshot({ ...snap500, workers: [worker560] });
    const doneSnap620 = makeSnapshot({
      swarm: { ...snap500.swarm!, status: "done", updated_at: 9000 },
      workers: [worker620Done],
    });
    const runningDetail500: WorkerDetailPayload = {
      worker: worker500,
      turns: [runningTurn],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };
    const finalDoneDetail500: WorkerDetailPayload = {
      worker: worker620Done,
      turns: [doneTurn],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };

    let currentSnap = snap500;
    let turnEventsCalls = 0;
    let releaseFirstTurnEvents: (() => void) | null = null;

    await withInlineTestHarness(
      "?swarm_id=sw-p12&mode=recap",
      async (url) => {
        if (url.startsWith("/api/dashboard")) {
          return { ok: true, body: currentSnap };
        }
        if (url.startsWith("/api/worker")) {
          return {
            ok: true,
            body: currentSnap === doneSnap620 ? finalDoneDetail500 : runningDetail500,
          };
        }
        if (url.startsWith("/api/turn-events")) {
          turnEventsCalls += 1;
          if (turnEventsCalls > 1) {
            return { ok: false, status: 500, body: "must never issue a second turn-events request" };
          }
          const u = new URL(url, "http://127.0.0.1");
          assert.equal(u.searchParams.get("after_event_id"), "500");
          await new Promise<void>((resolve) => {
            releaseFirstTurnEvents = resolve;
          });
          return {
            ok: true,
            body: { turn: doneTurn, events: Array.from({ length: 120 }, (_, i) => mkEv(501 + i)) },
          };
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      async ({ clickAction, timers, fireNextTimer, flushMicrotasks, getMarkup }) => {
        // Expand card & open worker with initial 1..500.
        clickAction("collapse");
        await flushMicrotasks();
        clickAction("worker", "auditor-1");
        await flushMicrotasks();
        assert.equal(getInlineUiTestState().turnEvents.at(-1)?.id, 500);

        // Collapse, poll delivers newer working snapshot 560 while collapsed, then re-expand to launch #1 !isCatchUp stream.
        clickAction("collapse");
        await flushMicrotasks();
        currentSnap = snap560;
        await fireNextTimer();
        assert.equal(turnEventsCalls, 0);

        clickAction("collapse");
        await flushMicrotasks();
        assert.equal(turnEventsCalls, 1, "re-expand starts single streaming turn-events delta #1");
        assert.equal(getInlineUiTestState().inFlightTurnEventsActive, true);
        assert.equal(timers.size, 1);

        // While #1 /api/turn-events(after=500) is still in flight, poll receives doneSnap620 and loads truncated finalDoneDetail500!
        currentSnap = doneSnap620;
        const pollPromise = fireNextTimer();
        await flushMicrotasks();
        assert.equal(turnEventsCalls, 1, "loadDetail must upgrade & coalesce onto #1 instead of aborting/duplicating it");
        assert.equal(getInlineUiTestState().detail?.worker.state, "waiting");

        // Now resolve the single original #1 response (501..620) -> must apply directly and settle!
        assert.ok(releaseFirstTurnEvents);
        releaseFirstTurnEvents();
        await pollPromise;
        await flushMicrotasks();

        const st = getInlineUiTestState();
        assert.equal(turnEventsCalls, 1);
        assert.equal(st.detail?.worker.state, "waiting");
        assert.equal(st.turnEvents.at(-1)?.id, 620);
        assert.equal(st.pendingCatchUp, null);
        assert.equal(st.hasTimer, false);
        assert.equal(st.inFlightTurnEventsActive, false);
        assert.ok(getMarkup().includes("evt-620"));
      },
    );
  });

  it("queues bounded pendingCatchUp retry cleanly when an upgraded in-flight turn-events stream rejects", async () => {
    const mkEv = (id: number, turnId = "turn-upg-err"): WorkerEvent => ({
      id,
      turn_id: turnId,
      swarm_id: "sw-upg-err",
      worker_name: "auditor-1",
      seq_in_turn: id,
      kind: "tool_result",
      title: null,
      content: `evt-${id}`,
      meta_json: null,
      created_at: 5000 + id,
    });
    const runningTurn = makeTurn({ id: "turn-upg-err", status: "running" });
    const doneTurn = makeTurn({ id: "turn-upg-err", status: "completed", ended_at: 9000 });
    const worker500 = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-upg-err",
      state: "working",
      latest_turn: runningTurn,
      latest_event: mkEv(500),
    });
    const worker560 = makeWorker({ ...worker500, latest_event: mkEv(560) });
    const worker620Done = makeWorker({
      name: "auditor-1",
      swarm_id: "sw-upg-err",
      state: "waiting",
      latest_turn: doneTurn,
      latest_event: mkEv(620),
    });
    const snap500 = makeSnapshot({
      swarm: {
        id: "sw-upg-err",
        title: "Upgrade Error Fallback",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "active",
        plan_json: null,
        created_at: 1000,
        updated_at: 5000,
      },
      workers: [worker500],
    });
    const snap560 = makeSnapshot({ ...snap500, workers: [worker560] });
    const doneSnap620 = makeSnapshot({
      swarm: { ...snap500.swarm!, status: "done", updated_at: 9000 },
      workers: [worker620Done],
    });
    const runningDetail500: WorkerDetailPayload = {
      worker: worker500,
      turns: [runningTurn],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };
    const finalDoneDetail500: WorkerDetailPayload = {
      worker: worker620Done,
      turns: [doneTurn],
      latest_turn_events: Array.from({ length: 500 }, (_, i) => mkEv(i + 1)),
      diff: null,
    };

    let currentSnap = snap500;
    let turnEventsCalls = 0;
    let releaseFirstTurnEvents: (() => void) | null = null;

    await withInlineTestHarness(
      "?swarm_id=sw-upg-err&mode=recap",
      async (url) => {
        if (url.startsWith("/api/dashboard")) {
          return { ok: true, body: currentSnap };
        }
        if (url.startsWith("/api/worker")) {
          return {
            ok: true,
            body: currentSnap === doneSnap620 ? finalDoneDetail500 : runningDetail500,
          };
        }
        if (url.startsWith("/api/turn-events")) {
          turnEventsCalls += 1;
          if (turnEventsCalls === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstTurnEvents = resolve;
            });
            return { ok: false, status: 503, body: "upgraded stream failed once" };
          }
          assert.equal(new URL(url, "http://127.0.0.1").searchParams.get("after_event_id"), "500");
          return {
            ok: true,
            body: { turn: doneTurn, events: Array.from({ length: 120 }, (_, i) => mkEv(501 + i)) },
          };
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      async ({ clickAction, timers, fireNextTimer, flushMicrotasks, getMarkup }) => {
        clickAction("collapse");
        await flushMicrotasks();
        clickAction("worker", "auditor-1");
        await flushMicrotasks();

        clickAction("collapse");
        await flushMicrotasks();
        currentSnap = snap560;
        await fireNextTimer();

        clickAction("collapse");
        await flushMicrotasks();
        assert.equal(turnEventsCalls, 1);

        // Poll updates terminal detail -> upgrades in-flight #1 stream to target=620.
        currentSnap = doneSnap620;
        const pollPromise = fireNextTimer();
        await flushMicrotasks();
        assert.equal(turnEventsCalls, 1);

        // Reject upgraded #1 stream -> must NOT throw unhandled rejection, must record bounded retry & arm timer.
        assert.ok(releaseFirstTurnEvents);
        releaseFirstTurnEvents();
        await pollPromise;
        await flushMicrotasks();

        let st = getInlineUiTestState();
        assert.equal(st.detail?.worker.state, "waiting");
        assert.deepEqual(st.pendingCatchUp, {
          turnId: "turn-upg-err",
          afterEventId: 500,
          targetEventId: 620,
          retries: 1,
        });
        assert.equal(st.hasTimer, true);
        assert.equal(timers.size, 1);

        // Next 2.5s retry succeeds with 501..620 and clears catch-up + timer cleanly.
        await fireNextTimer();
        st = getInlineUiTestState();
        assert.equal(turnEventsCalls, 2);
        assert.equal(st.turnEvents.at(-1)?.id, 620);
        assert.equal(st.pendingCatchUp, null);
        assert.equal(st.hasTimer, false);
        assert.ok(getMarkup().includes("evt-620"));
      },
    );
  });

  it("enforces Stage 1 inline anti-cross-wave guards for schedule inputs, static receipts, and MCP connect", () => {
    // 1. ontoolinput with schedule never binds swarm_id or schedules polling prematurely.
    const schedInput = classifyInlineToolInput({
      swarm_id: "sw-unrelated",
      focus_worker: "dev-1",
      collapsed: true,
      schedule: { task: "write", brief: "Fix bug", preview: true },
    });
    assert.deepEqual(schedInput, {
      isScheduleInput: true,
      bindSwarmId: null,
      focusWorker: null,
      collapsed: null,
      allowSchedulePoll: false,
    });

    // Ordinary dispatch/recap input keeps existing binding behavior.
    const normalInput = classifyInlineToolInput({
      swarm_id: "sw-dispatch",
      focus_worker: "coder",
      collapsed: false,
    });
    assert.deepEqual(normalInput, {
      isScheduleInput: false,
      bindSwarmId: "sw-dispatch",
      focusWorker: "coder",
      collapsed: false,
      allowSchedulePoll: true,
    });

    // 2. MCP connect without explicit swarmId does not auto-hydrate; URL direct mode still hydrates.
    assert.equal(shouldAutoHydrateOnConnect({ isMcp: true, swarmId: null, hydrationBlocked: false }), false);
    assert.equal(shouldAutoHydrateOnConnect({ isMcp: true, swarmId: "sw-1", hydrationBlocked: false }), true);
    assert.equal(shouldAutoHydrateOnConnect({ isMcp: true, swarmId: "sw-1", hydrationBlocked: true }), false);
    assert.equal(shouldAutoHydrateOnConnect({ isMcp: false, swarmId: null, hydrationBlocked: false }), true);

    // 3. Static receipts (preview / preparing / failed / isError) never hydrate.
    const previewRes = classifyInlineToolResult({
      content: [{ type: "text", text: "Preview: Writer -> Reviewer." }],
      structuredContent: {
        inline_mode: "schedule",
        no_hydrate: true,
        status: "preview",
        plan: { primary: { name: "Writer" } },
      },
    });
    assert.equal(previewRes.kind, "static_receipt");
    if (previewRes.kind === "static_receipt") {
      assert.equal(previewRes.receipt.status, "preview");
      assert.equal(previewRes.receipt.isError, false);
    }

    const prepRes = classifyInlineToolResult({
      content: [{ type: "text", text: "Already reserved" }],
      structuredContent: {
        inline_mode: "schedule",
        no_hydrate: true,
        status: "preparing",
        workers: [],
      },
    });
    assert.equal(prepRes.kind, "static_receipt");
    if (prepRes.kind === "static_receipt") {
      assert.equal(prepRes.receipt.status, "preparing");
    }

    const errRes = classifyInlineToolResult({
      isError: true,
      content: [{ type: "text", text: "Validation failed" }],
      structuredContent: {
        inline_mode: "schedule",
        no_hydrate: true,
        status: "failed",
        error: "Blocked",
      },
    });
    assert.equal(errRes.kind, "static_receipt");
    if (errRes.kind === "static_receipt") {
      assert.equal(errRes.receipt.isError, true);
      assert.equal(errRes.receipt.message, "Blocked");
    }

    // 4. Dispatched schedule receipt validates snapshot.swarm.id === receipt.swarm_id & object workers.
    const validSnap = makeSnapshot({
      swarm: {
        id: "sw-sched-1",
        title: "Scheduled Task",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "active",
        plan_json: null,
        created_at: 1000,
        updated_at: 2000,
      },
      workers: [makeWorker({ name: "auto-1", swarm_id: "sw-sched-1" })],
      projected: true,
    });
    const dispatchedRes = classifyInlineToolResult({
      structuredContent: {
        inline_mode: "schedule",
        no_hydrate: false,
        status: "dispatched",
        swarm_id: "sw-sched-1",
        workers: ["auto-1", "review-1"],
        workbench_url: "http://127.0.0.1:4100/codex?swarm_id=sw-sched-1",
        snapshot: validSnap,
      },
    });
    assert.equal(dispatchedRes.kind, "snapshot");
    if (dispatchedRes.kind === "snapshot") {
      assert.equal(dispatchedRes.snapshot.swarm?.id, "sw-sched-1");
      assert.equal(dispatchedRes.snapshot.workbench_url, "http://127.0.0.1:4100/codex?swarm_id=sw-sched-1");
      assert.equal(dispatchedRes.shouldReloadImmediately, true);
    }

    // Mismatched snapshot swarm.id or string workers must be rejected.
    const mismatchedRes = classifyInlineToolResult({
      structuredContent: {
        inline_mode: "schedule",
        no_hydrate: false,
        status: "dispatched",
        swarm_id: "sw-sched-1",
        workers: ["auto-1"],
        snapshot: { ...validSnap, swarm: { ...validSnap.swarm!, id: "sw-other" } },
      },
    });
    assert.equal(mismatchedRes.kind, "static_receipt");

    // When snapshot is omitted on dispatched (e.g. snapshot fetch transient error), render static dispatched receipt first and verify via targeted fetch.
    const verifyRes = classifyInlineToolResult({
      content: [{ type: "text", text: "Scheduled Writer (sw-sched-1)" }],
      structuredContent: {
        inline_mode: "schedule",
        no_hydrate: false,
        status: "dispatched",
        swarm_id: "sw-sched-1",
        workers: ["auto-1"],
      },
    });
    assert.deepEqual(verifyRes, {
      kind: "verify_dispatched",
      swarmId: "sw-sched-1",
      receipt: {
        status: "dispatched",
        message: "Scheduled Writer (sw-sched-1)",
        isError: false,
      },
    });

    // Ordinary recap keeps existing behavior.
    const recapRes = classifyInlineToolResult({
      structuredContent: {
        ...validSnap,
        inline_mode: "recap",
        default_collapsed: true,
      },
    });
    assert.equal(recapRes.kind, "snapshot");
    if (recapRes.kind === "snapshot") {
      assert.equal(recapRes.inlineMode, "recap");
      assert.equal(recapRes.defaultCollapsed, true);
    }
  });

  it("renders static dispatched receipt before targeted verification and blocks polling if verification returns wrong swarm", async () => {
    const validSnap = makeSnapshot({
      swarm: {
        id: "sw-sched-1",
        title: "Verified Wave",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "active",
        plan_json: null,
        created_at: 1000,
        updated_at: 2000,
      },
      workers: [makeWorker({ name: "auto-1", swarm_id: "sw-sched-1" })],
      projected: true,
      team_task: {
        ...reviewedTask, acceptance: ["Verify <b>result</b>"],
        evidence: { ...reviewedTask.evidence, worker_name: '<img src="bad">' },
      },
    });
    const wrongSnap = makeSnapshot({
      ...validSnap,
      swarm: { ...validSnap.swarm!, id: "sw-wrong" },
      workers: [makeWorker({ name: "other-worker", swarm_id: "sw-wrong" })],
    });

    const runWithMockApp = async (returnedSnap: DashboardSnapshot, expectedVerified: boolean) => {
      let releaseDashboard!: () => void;
      const dashboardGate = new Promise<void>((resolve) => {
        releaseDashboard = resolve;
      });
      let dashboardCalls = 0;
      const g = globalThis as Record<string, unknown>;
      const saved = {
        defer: g.__POLY_SWARM_DEFER_INLINE_BOOT__,
        embedWorkbench: g.__POLY_SWARM_EMBED_WORKBENCH__,
        window: g.window,
        document: g.document,
        fetch: g.fetch,
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
        HTMLButtonElement: g.HTMLButtonElement,
        HTMLInputElement: g.HTMLInputElement,
      };
      const timers = new Map<number, { delay: number; fn: () => void }>();
      let nextTimerId = 1;
      let markup = "";
      const root = {
        get innerHTML() {
          return markup;
        },
        set innerHTML(val: string) {
          markup = val;
        },
        addEventListener: () => {},
        querySelectorAll: () => [],
        contains: () => false,
      };
      const mockParent = {};
      const mockWindow: Record<string, unknown> = {
        location: { origin: "http://127.0.0.1:4100", search: "" },
        frameElement: null,
        parent: mockParent,
        setInterval: () => 1,
        clearInterval: () => {},
        matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      };
      const mockDocument = {
        visibilityState: "visible",
        activeElement: null,
        documentElement: {
          dataset: {} as Record<string, string>,
          lang: "",
          classList: { toggle: () => {} },
          toggleAttribute: () => {},
        },
        getElementById: (id: string) => (id === "root" ? root : null),
        querySelectorAll: () => [],
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      const mockApp: {
        ontoolinput?: (params: { arguments?: Record<string, unknown> }) => void;
        ontoolresult?: (result: {
          isError?: boolean;
          content?: Array<{ type?: string; text?: string }>;
          structuredContent?: Record<string, unknown>;
        }) => void;
        ontoolcancelled?: () => void;
        onhostcontextchanged?: (ctx: Record<string, unknown>) => void;
        onteardown?: () => Promise<Record<string, unknown>>;
        connect: () => Promise<void>;
        getHostContext: () => Record<string, unknown>;
        getHostCapabilities: () => Record<string, unknown>;
        callServerTool: (req: { name: string; arguments?: Record<string, unknown> }) => Promise<{ structuredContent: unknown }>;
      } = {
        connect: async () => {},
        getHostContext: () => ({}),
        getHostCapabilities: () => ({}),
        callServerTool: async (req) => {
          assert.equal(req.name, "app_get_dashboard");
          assert.equal(req.arguments?.swarm_id, "sw-sched-1");
          dashboardCalls += 1;
          await dashboardGate;
          return { structuredContent: returnedSnap };
        },
      };

      try {
        g.__POLY_SWARM_DEFER_INLINE_BOOT__ = true;
        g.__POLY_SWARM_EMBED_WORKBENCH__ = false;
        g.HTMLButtonElement = class {};
        g.HTMLInputElement = class {};
        g.window = mockWindow;
        g.document = mockDocument;
        g.fetch = async () => {
          throw new Error("unexpected fetch in MCP mode");
        };
        g.setTimeout = ((fn: () => void, ms = 0) => {
          const id = nextTimerId++;
          timers.set(id, { delay: ms, fn });
          return id as unknown as ReturnType<typeof setTimeout>;
        }) as typeof setTimeout;
        g.clearTimeout = ((id: unknown) => {
          timers.delete(Number(id));
        }) as typeof clearTimeout;

        await bootInlineUiForTest(mockApp as unknown as Parameters<typeof bootInlineUiForTest>[0]);
        assert.equal(dashboardCalls, 0);

        for (const status of ["preview", "preparing", "failed"] as const) {
          mockApp.ontoolinput?.({ arguments: {
            title: "<script>task</script>", swarm_id: "sw-other",
            schedule: { task: "write", brief: "Test review", acceptance: ["Verify <b>result</b>"] },
          } });
          mockApp.ontoolresult?.({
            isError: status === "failed",
            structuredContent: { inline_mode: "schedule", no_hydrate: true, status, swarm_id: "sw-other" },
          });
          assert.match(markup, new RegExp(`data-status="${status}"`));
          assert.ok(markup.includes("&lt;script&gt;task&lt;/script&gt;"));
          assert.ok(markup.includes("Verify &lt;b&gt;result&lt;/b&gt;"));
          assert.doesNotMatch(markup, /<script>|<b>result/);
          assert.equal(getInlineUiTestState().hydrationBlocked, true);
          assert.equal(getInlineUiTestState().hasTimer, false);
          assert.equal(getInlineUiTestState().swarmId, null);
          assert.equal(dashboardCalls, 0);
        }

        mockApp.ontoolinput?.({ arguments: { swarm_id: "sw-other", schedule: { task: "write", brief: "Go" } } });
        mockApp.ontoolresult?.({
          content: [{ type: "text", text: "Scheduled auto-1 on sw-sched-1" }],
          structuredContent: {
            inline_mode: "schedule",
            no_hydrate: false,
            status: "dispatched",
            swarm_id: "sw-sched-1",
            workers: ["auto-1"],
          },
        });

        let st = getInlineUiTestState();
        assert.equal(st.hydrationBlocked, true);
        assert.equal(st.staticReceipt?.status, "dispatched");
        assert.equal(st.swarmId, null);
        assert.equal(st.hasTimer, false);
        assert.ok(markup.includes("Scheduled auto-1 on sw-sched-1"));

        releaseDashboard();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();

        st = getInlineUiTestState();
        assert.equal(dashboardCalls, 1);
        if (expectedVerified) {
          assert.equal(st.hydrationBlocked, false);
          assert.equal(st.staticReceipt, null);
          assert.equal(st.swarmId, "sw-sched-1");
          assert.equal(st.hasTimer, true);
          assert.ok(markup.includes("Verified Wave"));
          assert.match(markup, /class="task-card"[\s\S]*<h2>Verified Wave<\/h2>[\s\S]*审校通过[\s\S]*下一步[\s\S]*验收清单[\s\S]*Verify &lt;b&gt;result&lt;\/b&gt;[\s\S]*交付证据[\s\S]*#17[\s\S]*abababab/);
          assert.match(markup, /<details class="task-members" data-wave="sw-sched-1">/);
          assert.doesNotMatch(markup, /<img src="bad">/);
          assert.ok(markup.includes("&lt;img src=&quot;bad&quot;&gt;"));

          mockApp.ontoolresult?.({ structuredContent: {
            ...returnedSnap, projected: false, inline_mode: "recap", default_collapsed: true,
          } });
          assert.match(markup, /team-pill-bar is-recap/);
          assert.match(markup, /class="task-card"[\s\S]*Verified Wave/);
          mockApp.ontoolresult?.({ structuredContent: {
            ...returnedSnap, team_task: null, projected: false, inline_mode: "recap", default_collapsed: true,
          } });
          assert.match(markup, /team-pill-bar is-recap/);
          assert.match(markup, /class="task-card"[\s\S]*Verified Wave[\s\S]*尚未指派/);
          assert.doesNotMatch(markup, /验收清单|交付证据|审校通过/);
        } else {
          assert.equal(st.hydrationBlocked, true);
          assert.equal(st.staticReceipt?.status, "dispatched");
          assert.equal(st.swarmId, null);
          assert.equal(st.hasTimer, false);
          assert.equal(markup.includes("sw-wrong"), false);
        }
      } finally {
        disposeInlineUiForTest();
        g.__POLY_SWARM_DEFER_INLINE_BOOT__ = saved.defer;
        g.__POLY_SWARM_EMBED_WORKBENCH__ = saved.embedWorkbench;
        g.window = saved.window;
        g.document = saved.document;
        g.fetch = saved.fetch;
        globalThis.setTimeout = saved.setTimeout;
        globalThis.clearTimeout = saved.clearTimeout;
        g.HTMLButtonElement = saved.HTMLButtonElement;
        g.HTMLInputElement = saved.HTMLInputElement;
      }
    };

    await runWithMockApp(validSnap, true);
    await runWithMockApp(wrongSnap, false);
  });

  it("projects and renders three-state dirty: null with dirty_verified: false for unverified unmerged and merged deliverables", () => {
    const baseSnap = makeSnapshot({
      swarm: {
        id: "sw-tri-dirty",
        title: "Three-state dirty",
        repo_root: "/tmp/repo",
        base_branch: "main",
        status: "active",
        plan_json: null,
        created_at: 1000,
        updated_at: 2000,
      },
      workers: [
        makeWorker({ name: "author-unmerged", swarm_id: "sw-tri-dirty", worktree_branch: "poly-swarm/sw-tri-dirty/author-unmerged" }),
        makeWorker({ name: "author-merged", swarm_id: "sw-tri-dirty", worktree_branch: "poly-swarm/sw-tri-dirty/author-merged" }),
      ],
      deliverables: {
        "author-unmerged": {
          worker_name: "author-unmerged",
          branch: "poly-swarm/sw-tri-dirty/author-unmerged",
          target_branch: "main",
          head_sha: null,
          head_oid: null,
          git_unverified: true,
          dirty: null,
          dirty_verified: false,
          dirty_files: [],
          latest_review: {
            seq: 5,
            swarm_id: "sw-tri-dirty",
            sender: "rev-1",
            channel: "main",
            tag: "review_pass",
            text: "[review_pass] ok",
            mentions_json: "[]",
            refs_json: "[]",
            turn_id: null,
            created_at: 1000,
          },
          reviewed_sha: null,
          needs_independent_reviewer: false,
          sha_matches: true,
          stale: false,
          lifecycle_state: "approved",
          merged_count: 0,
        },
        "author-merged": {
          worker_name: "author-merged",
          branch: "poly-swarm/sw-tri-dirty/author-merged",
          target_branch: "main",
          head_sha: null,
          head_oid: null,
          git_unverified: true,
          dirty: null,
          dirty_verified: false,
          dirty_files: [],
          latest_review: null,
          reviewed_sha: null,
          needs_independent_reviewer: false,
          sha_matches: false,
          stale: false,
          lifecycle_state: "merged",
          merged_count: 1,
        },
      },
    });
    const projected = projectDeliverables(baseSnap);
    const unmergedRow = projected.find((r) => r.workerName === "author-unmerged")!;
    const mergedRow = projected.find((r) => r.workerName === "author-merged")!;
    assert.equal(unmergedRow.dirty, null);
    assert.equal(unmergedRow.canMerge, false);
    assert.notEqual(unmergedRow.status, "accepted");
    assert.equal(mergedRow.dirty, null);
    assert.equal(mergedRow.merged, true);
    assert.equal(mergedRow.mergedCount, 1);

    const html = renderDeliverablesPanel(baseSnap, false);
    assert.ok(html.includes("未核实") || html.includes("Unverified"));
    assert.equal(html.includes("工作区干净"), false);
    assert.equal(html.includes("Clean worktree"), false);
    assert.ok(html.includes("已合入") || html.includes("Merged"));
  });

  it("shows a safe, current-turn blocked draft receipt without offering a retry", () => {
    const turn = {
      id: "turn-current",
      swarm_id: "sw-test",
      worker_name: "analyst",
      backend: "codex",
      model: null,
      mode: "write",
      trigger_seq: 12,
      prompt_preview: "",
      status: "completed",
      error_kind: "permission_denied",
      error_message: "EPERM: operation not permitted, open '/Users/private/project/.git/index.lock'",
      output_text: null,
      structured_json: null,
      session_id_used: null,
      session_id_returned: null,
      duration_ms: 10,
      tool_calls_count: 2,
      started_at: 1_700_000_000_000,
      ended_at: 1_700_000_000_010,
    } satisfies TurnRecord;
    const worker = makeWorker({ name: "analyst", state: "error", latest_turn: turn, last_error: turn.error_message });
    const blocked = { ...boardMessage(13, "blocked", worker.name), turn_id: turn.id, text: "[blocked] commit failed at /Users/private/project/.git/index.lock token=secret-123" };
    const oldReview = { ...boardMessage(8, "review_fail", "reviewer"), text: "[review_fail] old revision finding" };
    const oldReviewer = makeWorker({
      name: "reviewer",
      role: "verifier",
      review_of: worker.name,
      state: "waiting",
      latest_turn: { ...turn, id: "turn-old-review", worker_name: "reviewer", trigger_seq: 7, error_kind: "none", error_message: null, started_at: 1_000, ended_at: 1_005 },
    });
    const snap = makeSnapshot({
      workers: [worker, oldReviewer],
      board_tail: [oldReview, blocked],
      deliverables: {
        analyst: {
          worker_name: worker.name,
          branch: "poly-swarm/sw-test/analyst",
          target_branch: "main",
          head_sha: "a".repeat(40),
          head_oid: "a".repeat(40),
          dirty: true,
          dirty_verified: true,
          dirty_files: ["src/fix.ts", "/Users/private/project/.git/index.lock", "../outside.txt"],
          latest_review: oldReview,
          reviewed_sha: "b".repeat(40),
          needs_independent_reviewer: true,
          sha_matches: false,
          stale: false,
          deliverable_id: "draft-1",
          lifecycle_state: "draft",
        },
      },
    });

    const html = renderDeliverablesPanel(snap, false);
    assert.match(html, /交付仍是草稿/);
    assert.match(html, /src\/fix\.ts/);
    assert.match(html, /报告显示 Git 无法写入 index\.lock/);
    assert.match(html, /这份草稿未生成提交 SHA，因此尚未触发正式审校/);
    assert.match(html, /下一步负责人：协调者.*export-draft\.mjs.*新 SHA/);
    assert.match(html, /不会因这次拒绝自动重试/);
    assert.doesNotMatch(html, /old revision finding|审校未通过 FAIL|review_fail/);
    assert.doesNotMatch(html, /待独立只读审校 PENDING|Strict readonly review PENDING|交付提交 SHA[^<]*a{7}/);
    assert.doesNotMatch(html, /Users\/private|outside\.txt|secret-123|data-action="review-candidates"/);

    const historicalInFlightReviewer = makeWorker({
      ...oldReviewer,
      state: "working",
      latest_turn: { ...oldReviewer.latest_turn!, id: "turn-review-old-running", status: "running", ended_at: null },
    });
    const historicalReviewHtml = renderDeliverablesPanel({ ...snap, workers: [worker, historicalInFlightReviewer] }, false);
    assert.match(historicalReviewHtml, /这份草稿未生成提交 SHA，因此尚未触发正式审校/);

    const currentInFlightReviewer = makeWorker({
      ...oldReviewer,
      state: "working",
      latest_turn: {
        ...oldReviewer.latest_turn!,
        id: "turn-review-current",
        trigger_seq: blocked.seq + 1,
        status: "running",
        started_at: blocked.created_at + 1,
        ended_at: null,
      },
    });
    const reviewInFlightHtml = renderDeliverablesPanel({ ...snap, workers: [worker, currentInFlightReviewer] }, false);
    assert.doesNotMatch(reviewInFlightHtml, /这份草稿未生成提交 SHA，因此尚未触发正式审校/);

    const historicalPendingReviewer = makeWorker({ ...oldReviewer, pending_dispatch_seq: blocked.seq - 1 });
    const historicalPendingHtml = renderDeliverablesPanel({ ...snap, workers: [worker, historicalPendingReviewer] }, false);
    assert.match(historicalPendingHtml, /这份草稿未生成提交 SHA，因此尚未触发正式审校/);

    const currentPendingReviewer = makeWorker({ ...oldReviewer, pending_dispatch_seq: blocked.seq + 1 });
    const currentPendingHtml = renderDeliverablesPanel({ ...snap, workers: [worker, currentPendingReviewer] }, false);
    assert.doesNotMatch(currentPendingHtml, /这份草稿未生成提交 SHA，因此尚未触发正式审校/);
  });

  it("does not project an old blocked message onto a newer author turn", () => {
    const turn = {
      id: "turn-new",
      swarm_id: "sw-test",
      worker_name: "analyst",
      backend: "codex",
      model: null,
      mode: "write",
      trigger_seq: 20,
      prompt_preview: "",
      status: "completed",
      error_kind: "none",
      error_message: null,
      output_text: null,
      structured_json: null,
      session_id_used: null,
      session_id_returned: null,
      duration_ms: 10,
      tool_calls_count: 1,
      started_at: 1_700_000_000_000,
      ended_at: 1_700_000_000_010,
    } satisfies TurnRecord;
    const worker = makeWorker({ name: "analyst", state: "waiting", latest_turn: turn });
    const oldBlock = { ...boardMessage(10, "blocked", worker.name), turn_id: "turn-old", text: "[blocked] old failure" };
    const snap = makeSnapshot({ workers: [worker], board_tail: [oldBlock] });

    const html = renderDeliverablesPanel(snap, false);
    assert.doesNotMatch(html, /交付仍是草稿|old failure|该席位报告阻塞/);
  });

  it("renders v0.6 3-station Team Flow canvas, 2-pill campus dock, host-aware council badges, and advanced rules modal", () => {
    const prior = getPreferences();
    try {
      hydratePreferences({ ...prior, language: "zh-CN" });
      const dockHtml = renderCampusLensDock("staff");
      assert.ok(dockHtml.includes('data-hr-section="companies"'));
      assert.ok(dockHtml.includes('data-hr-section="staff"'));
      assert.equal(dockHtml.includes('data-hr-section="rules"'), false);

      const roster: StaffRosterMember[] = [
        { id: "st-agy", name: "ArchAGY", title: "架构", avatar: "aria", backend: "agy", model: "gemini-4-pro", role: "verifier", capability: "architect", enabled: true, created_at: 1, updated_at: 1 },
        { id: "st-codex", name: "DevCodex", title: "主力开发", avatar: "leo", backend: "codex", model: "gpt-6.2-sol", role: "author", capability: "author", enabled: true, created_at: 1, updated_at: 1 },
        { id: "st-claude", name: "RevClaude", title: "独立审校", avatar: "theo", backend: "claude-code", model: "claude-opus-4-6", role: "verifier", capability: "verifier", enabled: true, created_at: 1, updated_at: 1 },
      ];
      const makeHealth = (
        backend: "agy" | "codex" | "claude-code",
        supports_strict_readonly: 0 | 1,
      ): DashboardSnapshot["backends"][number] => ({
        backend,
        installed: 1,
        binary_path: `/usr/local/bin/${backend}`,
        version: "1.0.0",
        supports_acp: 1,
        supports_headless: 1,
        supports_resume: 1,
        supports_exact_usage: 1,
        supports_strict_readonly,
        cooldown_until: null,
        cooldown_reason: null,
        last_checked_at: 1,
      });
      const snap = makeSnapshot({
        staff_roster: roster,
        backends: [
          makeHealth("agy", 1),
          makeHealth("codex", 1),
          makeHealth("claude-code", 1),
        ],
      });
      const flowOpts = {
        hostContext: { host: "antigravity" as const, vendor_family: "google", client_name: "Antigravity" },
        teamFlow: {
          version: 1 as const,
          revision: 2,
          enabled: true,
          active_mode: "balanced" as const,
          updated_at: 1000,
          modes: {
            economy: { council_enabled: false, council_mode: "host_plus_one" as const, council_pool: [], execute_slots: [], review_slots: [] },
            balanced: {
              council_enabled: true,
              council_mode: "host_plus_one" as const,
              council_pool: [
                { staff_id: "st-agy", backend: "agy" as const, company_id: null, model: "gemini-4-pro", effort: null },
                { staff_id: "st-codex", backend: "codex" as const, company_id: null, model: "gpt-6.2-sol", effort: null },
              ],
              execute_slots: [{ staff_id: "st-codex", backend: "codex" as const, company_id: null, model: "gpt-6.2-sol", effort: null }],
              review_slots: [{ staff_id: "st-claude", backend: "claude-code" as const, company_id: null, model: "claude-opus-4-6", effort: null }],
            },
            rigorous: { council_enabled: true, council_mode: "dual_external" as const, council_pool: [], execute_slots: [], review_slots: [] },
          },
        },
      };
      const html = renderGlobalStaff(snap, {}, "all", "", false, flowOpts);
      assert.ok(html.includes('data-flow-station="council"'));
      assert.ok(html.includes('data-flow-station="execute"'));
      assert.ok(html.includes('data-flow-station="review"'));
      assert.ok(html.includes("当前主会话（本窗口）"));
      assert.ok(html.includes("同当前宿主 · 自动顺延"));
      assert.ok(html.includes("✓ 异厂商门禁"));
      assert.ok(html.includes("老板确认合入"));
      assert.ok(html.includes('data-action="open-advanced-rules"'));
      assert.ok(html.includes('draggable="true" data-staff-id="st-codex"'));

      const warnHtml = renderGlobalStaff(
        {
          ...snap,
          backends: [
            makeHealth("agy", 1),
            makeHealth("codex", 1),
            makeHealth("claude-code", 0),
          ],
        },
        {},
        "all",
        "",
        false,
        flowOpts,
      );
      assert.ok(warnHtml.includes("⚠ 同厂商 / 非只读拦截"));

      // Researcher must not pass formal review gate or show "✓ 可正式审校", while remaining searchable under readonly filter & eligible for Council.
      const researcherRoster: StaffRosterMember[] = [
        { id: "st-codex", name: "DevCodex", title: "主力开发", avatar: "leo", backend: "codex", model: "gpt-6.2-sol", effort: "high", role: "author", capability: "author", enabled: true, created_at: 1, updated_at: 1 },
        { id: "st-grok-res", name: "TheoRes", title: "深度调研", avatar: "theo", backend: "grok", model: "grok-4.7", effort: "xhigh", role: "researcher", capability: "research", enabled: true, created_at: 1, updated_at: 1 },
        { id: "st-agy-ver", name: "AriaVer", title: "独立审校", avatar: "aria", backend: "agy", model: "gemini-4-pro", effort: null, role: "verifier", capability: "verifier", enabled: true, created_at: 1, updated_at: 1 },
      ];
      const makeBackends = (): DashboardSnapshot["backends"] => [
        makeHealth("agy", 1),
        makeHealth("codex", 1),
        { ...makeHealth("agy", 1), backend: "grok" },
      ];
      const resSnap = makeSnapshot({
        staff_roster: researcherRoster,
        backends: makeBackends(),
      });
      const resInReviewFlowOpts = {
        hostContext: { host: "antigravity" as const, vendor_family: "google", client_name: "Antigravity" },
        teamFlow: {
          version: 1 as const,
          revision: 3,
          enabled: true,
          active_mode: "balanced" as const,
          updated_at: 1000,
          modes: {
            economy: { council_enabled: false, council_mode: "host_plus_one" as const, council_pool: [], execute_slots: [], review_slots: [] },
            balanced: {
              council_enabled: true,
              council_mode: "host_plus_one" as const,
              council_pool: [{ staff_id: "st-grok-res", backend: "grok" as const, company_id: null, model: "grok-4.7", effort: "xhigh" }],
              execute_slots: [{ staff_id: "st-codex", backend: "codex" as const, company_id: null, model: "gpt-6.2-sol", effort: "high" }],
              review_slots: [{ staff_id: "st-grok-res", backend: "grok" as const, company_id: null, model: "grok-4.7", effort: "xhigh" }],
            },
            rigorous: { council_enabled: true, council_mode: "dual_external" as const, council_pool: [], execute_slots: [], review_slots: [] },
          },
        },
      };
      const researcherWarnHtml = renderGlobalStaff(resSnap, {}, "all", "", false, resInReviewFlowOpts);
      assert.ok(researcherWarnHtml.includes("⚠ 同厂商 / 非只读拦截"));
      assert.equal(researcherWarnHtml.includes("✓ 异厂商门禁"), false);
      assert.ok(researcherWarnHtml.includes("⚠ 非正式审校席"));
      assert.ok(researcherWarnHtml.includes("只读 · 调研席"));
      assert.ok(/data-action="flow-assign-staff"[^>]*data-station="review"[^>]*data-staff-id="st-grok-res"[^>]*\sdisabled\b/.test(researcherWarnHtml));
      assert.equal(/data-action="flow-assign-staff"[^>]*data-station="council"[^>]*data-staff-id="st-grok-res"[^>]*\sdisabled\b/.test(researcherWarnHtml), false);

      // Ordinary readonly filter still discovers researcher (and verifier) without marking researcher as formal review ready.
      const readonlyFilteredHtml = renderGlobalStaff(resSnap, {}, "readonly", "", false, resInReviewFlowOpts);
      assert.ok(readonlyFilteredHtml.includes('draggable="true" data-staff-id="st-grok-res"'));
      assert.ok(readonlyFilteredHtml.includes('draggable="true" data-staff-id="st-agy-ver"'));
      assert.equal(readonlyFilteredHtml.includes('draggable="true" data-staff-id="st-codex"'), false);

      // Default team flow fallback selects legitimate verifier (not high-effort researcher) and passes cross-vendor gate.
      const defaultCanvasHtml = renderGlobalStaff(resSnap, {}, "all", "", false, {
        hostContext: { host: "antigravity" as const, vendor_family: "google", client_name: "Antigravity" },
      });
      assert.ok(defaultCanvasHtml.includes("✓ 异厂商门禁"));
      assert.ok(defaultCanvasHtml.includes("✓ 可正式审校"));
      assert.equal(/data-action="flow-assign-staff"[^>]*data-station="review"[^>]*data-staff-id="st-agy-ver"[^>]*\sdisabled\b/.test(defaultCanvasHtml), false);

      // Missing health records (backends: []) use the same strict-readonly adapter fallback as engine preview.
      const noHealthRoster: StaffRosterMember[] = [
        { id: "st-codex", name: "DevCodex", title: "主力开发", avatar: "leo", backend: "codex", model: "gpt-6.2-sol", effort: "high", role: "author", capability: "author", enabled: true, created_at: 1, updated_at: 1 },
        { id: "st-grok-ver", name: "GrokVer", title: "只读审校", avatar: "theo", backend: "grok", model: "grok-4.7", effort: null, role: "verifier", capability: "verifier", enabled: true, created_at: 1, updated_at: 1 },
        { id: "st-claude-ver", name: "ClaudeVer", title: "非严格只读", avatar: "aria", backend: "claude-code", model: "claude-opus-4-6", effort: null, role: "verifier", capability: "verifier", enabled: true, created_at: 1, updated_at: 1 },
        { id: "st-custom-ro", name: "CustomRo", title: "自定义只读", avatar: "jules", backend: "custom:ro-agent", model: "deepseek-r2", effort: null, role: "verifier", capability: "verifier", enabled: true, created_at: 1, updated_at: 1 },
        { id: "st-custom-rw", name: "CustomRw", title: "自定义仅写", avatar: "mia", backend: "custom:rw-agent", model: "deepseek-v3", effort: null, role: "verifier", capability: "verifier", enabled: true, created_at: 1, updated_at: 1 },
      ];
      const noHealthSnap = makeSnapshot({
        staff_roster: noHealthRoster,
        backends: [],
        custom_agents: [
          {
            id: "custom:ro-agent",
            label: "RO Agent",
            protocol: "acp_stdio",
            command_basename: "ro-cli",
            args_count: 0,
            env_keys: [],
            default_model: null,
            default_effort: null,
            vendor_family: "deepseek",
            supports_strict_readonly: true,
            enabled: true,
            created_at: 1,
            updated_at: 1,
          },
          {
            id: "custom:rw-agent",
            label: "RW Agent",
            protocol: "acp_stdio",
            command_basename: "rw-cli",
            args_count: 0,
            env_keys: [],
            default_model: null,
            default_effort: null,
            vendor_family: "deepseek",
            supports_strict_readonly: false,
            enabled: true,
            created_at: 1,
            updated_at: 1,
          },
        ],
      });
      const noHealthGrokHtml = renderGlobalStaff(noHealthSnap, {}, "all", "", false, {
        hostContext: { host: "antigravity" as const, vendor_family: "google", client_name: "Antigravity" },
        teamFlow: {
          version: 1,
          revision: 1,
          enabled: true,
          active_mode: "balanced",
          updated_at: 1,
          modes: {
            economy: { council_enabled: false, council_mode: "host_plus_one", council_pool: [], execute_slots: [], review_slots: [] },
            balanced: {
              council_enabled: false,
              council_mode: "host_plus_one",
              council_pool: [],
              execute_slots: [{ staff_id: "st-codex", backend: "codex", company_id: null, model: "gpt-6.2-sol", effort: "high" }],
              review_slots: [{ staff_id: "st-grok-ver", backend: "grok", company_id: null, model: "grok-4.7", effort: null }],
            },
            rigorous: { council_enabled: false, council_mode: "host_plus_one", council_pool: [], execute_slots: [], review_slots: [] },
          },
        },
      });
      assert.ok(noHealthGrokHtml.includes("✓ 异厂商门禁"));
      assert.ok(noHealthGrokHtml.includes("✓ 可正式审校"));
      assert.ok(noHealthGrokHtml.includes("⚠ 无只读锁"));

      const noHealthClaudeHtml = renderGlobalStaff(noHealthSnap, {}, "all", "", false, {
        hostContext: { host: "antigravity" as const, vendor_family: "google", client_name: "Antigravity" },
        teamFlow: {
          version: 1,
          revision: 1,
          enabled: true,
          active_mode: "balanced",
          updated_at: 1,
          modes: {
            economy: { council_enabled: false, council_mode: "host_plus_one", council_pool: [], execute_slots: [], review_slots: [] },
            balanced: {
              council_enabled: false,
              council_mode: "host_plus_one",
              council_pool: [],
              execute_slots: [{ staff_id: "st-codex", backend: "codex", company_id: null, model: "gpt-6.2-sol", effort: "high" }],
              review_slots: [{ staff_id: "st-claude-ver", backend: "claude-code", company_id: null, model: "claude-opus-4-6", effort: null }],
            },
            rigorous: { council_enabled: false, council_mode: "host_plus_one", council_pool: [], execute_slots: [], review_slots: [] },
          },
        },
      });
      assert.ok(noHealthClaudeHtml.includes("⚠ 同厂商 / 非只读拦截"));
      assert.equal(noHealthClaudeHtml.includes("✓ 异厂商门禁"), false);

      const noHealthCustomRoHtml = renderGlobalStaff(noHealthSnap, {}, "all", "", false, {
        hostContext: { host: "antigravity" as const, vendor_family: "google", client_name: "Antigravity" },
        teamFlow: {
          version: 1,
          revision: 1,
          enabled: true,
          active_mode: "balanced",
          updated_at: 1,
          modes: {
            economy: { council_enabled: false, council_mode: "host_plus_one", council_pool: [], execute_slots: [], review_slots: [] },
            balanced: {
              council_enabled: false,
              council_mode: "host_plus_one",
              council_pool: [],
              execute_slots: [{ staff_id: "st-codex", backend: "codex", company_id: null, model: "gpt-6.2-sol", effort: "high" }],
              review_slots: [{ staff_id: "st-custom-ro", backend: "custom:ro-agent", company_id: null, model: "deepseek-r2", effort: null }],
            },
            rigorous: { council_enabled: false, council_mode: "host_plus_one", council_pool: [], execute_slots: [], review_slots: [] },
          },
        },
      });
      assert.ok(noHealthCustomRoHtml.includes("✓ 异厂商门禁"));

      const noHealthCustomRwHtml = renderGlobalStaff(noHealthSnap, {}, "all", "", false, {
        hostContext: { host: "antigravity" as const, vendor_family: "google", client_name: "Antigravity" },
        teamFlow: {
          version: 1,
          revision: 1,
          enabled: true,
          active_mode: "balanced",
          updated_at: 1,
          modes: {
            economy: { council_enabled: false, council_mode: "host_plus_one", council_pool: [], execute_slots: [], review_slots: [] },
            balanced: {
              council_enabled: false,
              council_mode: "host_plus_one",
              council_pool: [],
              execute_slots: [{ staff_id: "st-codex", backend: "codex", company_id: null, model: "gpt-6.2-sol", effort: "high" }],
              review_slots: [{ staff_id: "st-custom-rw", backend: "custom:rw-agent", company_id: null, model: "deepseek-v3", effort: null }],
            },
            rigorous: { council_enabled: false, council_mode: "host_plus_one", council_pool: [], execute_slots: [], review_slots: [] },
          },
        },
      });
      assert.ok(noHealthCustomRwHtml.includes("⚠ 同厂商 / 非只读拦截"));
      assert.equal(noHealthCustomRwHtml.includes("✓ 异厂商门禁"), false);

      // Scoped policy override on worker + identity_id="verifier": researcher override blocks formal review, verifier passes.
      const scopedRoster: StaffRosterMember[] = [
        { id: "st-codex", name: "DevCodex", title: "主力开发", avatar: "leo", backend: "codex", model: "gpt-6.2-sol", effort: "high", role: "author", capability: "author", enabled: true, created_at: 1, updated_at: 1 },
        { id: "st-scoped", name: "ScopedSeat", title: "策略覆写席", avatar: "theo", backend: "grok", model: "grok-4.7", effort: "xhigh", role: "worker", identity_id: "verifier", capability: "verifier", enabled: true, created_at: 1, updated_at: 1 },
      ];
      const makeScopedSnap = (baseRole: "researcher" | "verifier"): DashboardSnapshot =>
        makeSnapshot({
          swarm: null,
          staff_roster: scopedRoster,
          backends: makeBackends(),
          dispatch_policy: {
            layers: [
              { layer: "builtin", weight: 100, label: "内置", active: true, path: null, override_count: 1 },
              { layer: "global_ui", weight: 200, label: "主配置", active: false, path: "/tmp/backends.json", override_count: 0 },
              { layer: "project", weight: 300, label: "项目级", active: true, path: "/tmp/repo/.poly-swarm/policy.json", override_count: 1 },
              { layer: "session", weight: 400, label: "会话级", active: false, path: null, override_count: 0 },
            ],
            routes: { architect: ["agy"], author: ["codex"], verifier: ["grok"], research: ["grok"], enterprise: ["codex"], fanout: ["codex"] },
            route_sources: {
              architect: { layer: "builtin", weight: 100 },
              author: { layer: "builtin", weight: 100 },
              verifier: { layer: "builtin", weight: 100 },
              research: { layer: "builtin", weight: 100 },
              enterprise: { layer: "builtin", weight: 100 },
              fanout: { layer: "builtin", weight: 100 },
            },
            project_config_path: "/tmp/repo/.poly-swarm/policy.json",
            swarm_id: null,
            backends: {},
            identities: {
              verifier: {
                id: "verifier",
                label: "独立审校",
                base_role: baseRole,
                capability: "verifier",
                workspace_mode: "inherit",
                auto_fallback: false,
                preferred_backends: ["grok"],
                skill_paths: [],
                require_cross_vendor: true,
                builtin: true,
                enabled: true,
                source: "project",
                weight: 300,
                field_sources: {},
              },
            },
            topology: [],
            warnings: [],
          },
        });
      const scopedFlowOpts = {
        hostContext: { host: "antigravity" as const, vendor_family: "google", client_name: "Antigravity" },
        teamFlow: {
          version: 1 as const,
          revision: 1,
          enabled: true,
          active_mode: "balanced" as const,
          updated_at: 1000,
          modes: {
            economy: { council_enabled: false, council_mode: "host_plus_one" as const, council_pool: [], execute_slots: [], review_slots: [] },
            balanced: {
              council_enabled: false,
              council_mode: "host_plus_one" as const,
              council_pool: [],
              execute_slots: [{ staff_id: "st-codex", backend: "codex" as const, company_id: null, model: "gpt-6.2-sol", effort: "high" }],
              review_slots: [{ staff_id: "st-scoped", backend: "grok" as const, company_id: null, model: "grok-4.7", effort: "xhigh" }],
            },
            rigorous: { council_enabled: false, council_mode: "host_plus_one" as const, council_pool: [], execute_slots: [], review_slots: [] },
          },
        },
      };
      const scopedBlockedHtml = renderGlobalStaff(makeScopedSnap("researcher"), {}, "all", "", false, scopedFlowOpts);
      assert.ok(scopedBlockedHtml.includes("⚠ 同厂商 / 非只读拦截"));
      assert.ok(scopedBlockedHtml.includes("⚠ 非正式审校席"));
      assert.ok(scopedBlockedHtml.includes("只读 · 调研席"));
      assert.ok(/data-action="flow-assign-staff"[^>]*data-station="review"[^>]*data-staff-id="st-scoped"[^>]*\sdisabled\b/.test(scopedBlockedHtml));

      const scopedAllowedHtml = renderGlobalStaff(makeScopedSnap("verifier"), {}, "all", "", false, scopedFlowOpts);
      assert.ok(scopedAllowedHtml.includes("✓ 异厂商门禁"));
      assert.ok(scopedAllowedHtml.includes("✓ 可正式审校"));
      assert.equal(/data-action="flow-assign-staff"[^>]*data-station="review"[^>]*data-staff-id="st-scoped"[^>]*\sdisabled\b/.test(scopedAllowedHtml), false);

      const openProjectRules = renderAdvancedRulesModal(makeScopedSnap("verifier"), {
        policyEditScope: "project",
        historyBrowsingMode: false,
        savingPolicy: false,
        newIdentityOpen: false,
        expandedIdentityId: null,
        savingBackends: new Set(),
        savingAllConfigs: false,
        backendModels: {},
        modelsLoading: false,
        modelsLoaded: true,
        draft: () => ({ enabled: true, defaultModel: "", defaultEffort: "", customMode: false }),
        saved: () => ({ enabled: true }),
        isDirty: () => false,
      }, true);
      assert.ok(openProjectRules.includes('data-action="set-policy-scope" data-policy-scope="project"'));

      const closedRules = renderAdvancedRulesModal(snap, {
        policyEditScope: "global_ui",
        historyBrowsingMode: false,
        savingPolicy: false,
        newIdentityOpen: false,
        expandedIdentityId: null,
        savingBackends: new Set(),
        savingAllConfigs: false,
        backendModels: {},
        modelsLoading: false,
        modelsLoaded: true,
        draft: () => ({ enabled: true, defaultModel: "", defaultEffort: "", customMode: false }),
        saved: () => ({ enabled: true }),
        isDirty: () => false,
      }, false);
      assert.equal(closedRules, "");
    } finally {
      hydratePreferences(prior);
    }
  });

  it("renders repeat-repair gate status and single-wake recovery form in deliverables and worker detail without leaking HTML", () => {
    const prior = getPreferences();
    try {
      hydratePreferences({ ...prior, language: "zh-CN" });
      const sha = "a".repeat(40);
      const prevSha = "b".repeat(40);
      const pausedWorker = makeWorker({
        id: "w-dev",
        name: "dev",
        role: "author",
        capability: "author",
        backend: "codex",
        model: "gpt-6.2-sol",
        state: "waiting",
        seat_state: "active",
        repeat_repair_gate: {
          status: "paused",
          source_oid: sha,
          verdict_seq: 42,
          finding_ids: ["RULE-<XSS>-01"],
          previous_oid: prevSha,
          previous_seq: 21,
          stall_seq: 43,
          scheduled_seq: null,
        },
      });
      const pausedSnap = makeSnapshot({
        workers: [pausedWorker],
        deliverables: {
          dev: {
            worker_name: "dev",
            revision_no: 2,
            head_sha: sha,
            dirty: false,
            dirty_files: [],
            reviewed_sha: sha,
            needs_independent_reviewer: false,
            sha_matches: true,
            stale: false,
            branch: "poly-swarm/sw/dev",
            target_branch: "main",
            worktree_exists: true,
            latest_review: {
              swarm_id: "sw-1",
              seq: 42,
              sender: "rev",
              channel: "main",
              tag: "review_fail",
              text: "Finding-ID: RULE-<XSS>-01",
              mentions_json: "[]",
              refs_json: "[]",
              turn_id: null,
              suppress_wake: 0,
              created_at: 1000,
            },
            merged_count: 0,
            lifecycle_state: "changes_requested",
          },
        },
      });
      const delivHtml = renderDeliverablesPanel(pausedSnap, false);
      assert.ok(delivHtml.includes('data-repair-form'));
      assert.ok(delivHtml.includes(`data-target-sha="${sha}"`));
      assert.ok(delivHtml.includes('data-verdict-seq="42"'));
      assert.ok(delivHtml.includes('data-action="submit-repair-recovery"'));
      assert.ok(delivHtml.includes('data-action="open-switch"'));
      assert.equal(delivHtml.includes("<XSS>"), false);
      assert.ok(delivHtml.includes("RULE-&lt;XSS&gt;-01"));

      const readOnlyDelivHtml = renderDeliverablesPanel(pausedSnap, true);
      assert.equal(readOnlyDelivHtml.includes('data-action="submit-repair-recovery"'), false);

      const detailHtml = renderEmployeeDetail(makeDetailState(), pausedWorker, pausedSnap);
      assert.ok(detailHtml.includes('data-repair-form'));
      assert.ok(detailHtml.includes('data-action="submit-repair-recovery"'));

      const scheduledWorker: WorkerSummary = {
        ...pausedWorker,
        repeat_repair_gate: {
          ...pausedWorker.repeat_repair_gate!,
          status: "scheduled",
          scheduled_seq: 55,
        },
      };
      const scheduledHtml = renderDeliverablesPanel(makeSnapshot({
        ...pausedSnap,
        workers: [scheduledWorker],
      }), false);
      assert.ok(scheduledHtml.includes("is-scheduled"));
      assert.ok(scheduledHtml.includes("#55"));
      assert.equal(scheduledHtml.includes('data-action="submit-repair-recovery"'), false);
    } finally {
      hydratePreferences(prior);
    }
  });
});
