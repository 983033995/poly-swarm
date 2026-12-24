import { isNativeMember } from "../shared/native.js";

/** Extract only host-supplied session hints; a matched team's repo is not a window hint. */
export function readSessionHints(input: unknown): { conversationId?: string; repoRoot?: string } {
  if (!input || typeof input !== "object") return {};
  const context = input as Record<string, unknown>;
  const first = (keys: string[]) => {
    for (const key of keys) {
      const direct = context[key];
      if (typeof direct === "string" && direct.trim().length > 0) return direct.trim();
    }
    for (const [k, val] of Object.entries(context)) {
      if (keys.some((key) => k.endsWith(`/${key}`)) && typeof val === "string" && val.trim().length > 0) {
        return val.trim();
      }
      if (val && typeof val === "object" && !Array.isArray(val)) {
        const nestedObj = val as Record<string, unknown>;
        for (const key of keys) {
          const nested = nestedObj[key];
          if (typeof nested === "string" && nested.trim().length > 0) return nested.trim();
        }
      }
    }
    return undefined;
  };
  const conversationId = first(["conversation_id", "conversationId", "chatId", "threadId"]);
  let repoRoot = first(["repo_root", "repoRoot", "workspacePath", "workspace_path"]);
  if (repoRoot?.startsWith("file:")) {
    try {
      const url = new URL(repoRoot);
      repoRoot = url.hostname && url.hostname !== "localhost" ? undefined : decodeURIComponent(url.pathname);
    } catch {
      repoRoot = undefined;
    }
  }
  if (!repoRoot?.startsWith("/") && !/^[a-z]:[\\/]/i.test(repoRoot ?? "")) repoRoot = undefined;
  return { ...(conversationId ? { conversationId } : {}), ...(repoRoot ? { repoRoot } : {}) };
}

export function dashboardTarget(input: {
  surface: "global" | "workbench";
  swarmId: string | null;
  teamId: string | null;
  conversationId: string | null;
  repoRoot: string | null;
  historySwarmId?: string | null;
}): { args: Record<string, string | boolean>; query: string } {
  const history = Boolean(input.historySwarmId);
  const workbench = input.surface === "workbench" && !history;
  const args = {
    surface: workbench ? "workbench" : "global",
    auto_select: workbench && !input.swarmId && !input.teamId && !input.conversationId,
    ...(history ? { swarm_id: input.historySwarmId! } : workbench ? {
      ...(input.swarmId ? { swarm_id: input.swarmId } : {}),
      ...(input.teamId ? { team_id: input.teamId } : {}),
    } : {}),
    ...(!history && input.conversationId ? { conversation_id: input.conversationId } : {}),
    ...(!history && input.repoRoot ? { repo_root: input.repoRoot } : {}),
  };
  return { args, query: new URLSearchParams(Object.entries(args).map(([key, value]) =>
    [key, typeof value === "boolean" ? (value ? "1" : "0") : value])).toString() };
}

import type {
  ActiveRiskItem,
  BackendConfigEntry,
  BoardMessage,
  ConversationArchiveSummary,
  DashboardSnapshot,
  FinishBlockItem,
  FinishSwarmOptions,
  GraphEdgeKind,
  PolicyLayer,
  RealBackendId,
  SessionMatchReason,
  StaffAvatarId,
  StaffRosterMember,
  SwarmPlan,
  SwarmRecord,
  TeamTaskProjection,
  WorkerDeliverableSummary,
  WorkerSummary,
  WorkbenchTab,
} from "../shared/types.js";
import { getLanguage, t } from "./i18n.js";
import { isMissingReadFileResult, summarizeToolStep } from "./trace_model.js";

export function projectTeamTaskCard(snap: Pick<DashboardSnapshot, "team_task" | "plan" | "workers" | "deliverables" | "staff_roster" | "native"> & {
  swarm: (NonNullable<DashboardSnapshot["swarm"]> & { goal?: string | null }) | null;
}) {
  if (!snap.swarm) return null;
  const goal = snap.swarm.goal?.trim() || snap.plan?.goal.line?.trim() || snap.swarm.title;
  const task = snap.team_task;
  function formatEvidence(evidence?: TeamTaskProjection["evidence"]) {
    return evidence && (evidence.worker_name || evidence.seq != null || evidence.sha) ? {
      ...evidence, seqLabel: evidence.seq != null ? `#${evidence.seq}` : undefined, shortSha: evidence.sha?.slice(0, 8),
    } : undefined;
  }
  if (task) return {
    ...task, goal, needsAttention: task.stage === "needs_attention", reasonKey: "task." + task.reason,
    nextText: t("task." + (task.next_actor ?? "none")), evidence: formatEvidence(task.evidence),
  };

  const seats = snap.workers.filter(w => !w.seat_state || w.seat_state === "active");
  const running = seats.filter(w => w.state === "working");
  const native = snap.native?.executions.filter(isNativeMember) ?? [];
  const nativeRunning = native.filter((x) => x.state === "running");
  const queued = seats.filter(w => w.pending_dispatch_seq != null);
  const closed = snap.swarm.status !== "active";
  const approval = seats.some(w => (w.pending_approval_count ?? 0) > 0);
  const stage = closed ? "ended" : approval ? "approval" : running.length || nativeRunning.length ? "running" :
    queued.length ? "queued" : seats.some(w => w.state === "error") || native.some(x => x.state === "failed" || x.state === "disconnected" || x.state === "unconfirmed") ? "needs_attention" : "standby";
  const owners = stage === "running" ? running : stage === "queued" ? queued : [];
  const duplicateNames = duplicateWorkerDisplayNames(seats, snap.staff_roster);
  const names = owners.map(w => workerHeadingLabel(w, snap.staff_roster, duplicateNames));
  if (stage === "running") names.push(...nativeRunning.map(x => x.name));
  const nextText = names.length
    ? t(stage === "running" ? "task.awaitResult" : "task.awaitStart") + names.join(", ")
    : t(closed ? "task.none" : approval ? "task.handleApproval" : stage === "needs_attention" ? "task.checkError" : "task.unassigned");
  const review = Object.values(snap.deliverables ?? {}).filter(d => d.latest_review?.tag === "review_pass" || d.latest_review?.tag === "review_fail")
    .sort((a, b) => b.latest_review!.seq - a.latest_review!.seq)[0];
  return {
    template: null, goal, stage, nextText, needsAttention: stage === "needs_attention" || approval && !closed,
    reasonKey: null, acceptance: [], evidence: formatEvidence(review?.latest_review ? {
      worker_name: review.latest_review.sender, seq: review.latest_review.seq, sha: review.reviewed_sha ?? undefined,
    } : undefined),
  };
}

export function teamTaskRenderDigest(task: TeamTaskProjection | null | undefined): string {
  if (!task) return "";
  const { evidence } = task;
  return JSON.stringify([task.template, task.stage, task.next_actor, task.reason, task.acceptance,
    evidence?.worker_name, evidence?.seq, evidence?.sha]);
}

export type PrimaryTab = "detail" | "graph" | "board" | "usage";
export type GlobalPrimaryTab = "hr" | "history" | "settings";
export type UiSurface = "workbench" | "global";

export interface LiveWorkbenchTarget {
  swarmId: string;
  teamId: string | null;
  title: string | null;
  source: "active_swarm" | "focused_swarm";
}

export interface SurfaceSwitchState {
  surfaceMode: UiSurface; globalOverride: boolean; historyBrowsingMode: boolean; historyDrawerOpen: boolean;
  historyFromGlobal: boolean; historySwarmId: string | null; historyTeamId: string | null;
  selectedSwarmId: string | null; selectedTeamId: string | null; activeTab: PrimaryTab;
  matchReason: SessionMatchReason; teamDockOpen: boolean; advancedRulesOpen: boolean;
}

type SwarmSnap = Pick<DashboardSnapshot, "swarm" | "swarms" | "teams" | "conversation_archives" | "ui_focus">;

function indexSnapshotSwarms(snap: SwarmSnap | null | undefined) {
  const byId = new Map<string, { swarm: SwarmRecord; teamId: string | null; wf: boolean }>();
  const ordered: Array<{ swarm: SwarmRecord; teamId: string | null; wf: boolean }> = [];
  if (!snap) return { byId, ordered };
  const add = (swarm: SwarmRecord | null | undefined, teamId?: string | null, wf?: boolean) => {
    if (!swarm?.id) return;
    const tid = teamId ?? swarm.team_id ?? null;
    const prev = byId.get(swarm.id);
    if (!prev) {
      const e = { swarm, teamId: tid, wf: Boolean(wf ?? swarm.auto_created_by_workflow === 1) };
      byId.set(swarm.id, e);
      ordered.push(e);
    } else if (!prev.teamId && tid) prev.teamId = tid;
  };
  add(snap.swarm);
  for (const s of snap.swarms ?? []) add(s);
  for (const t of snap.teams ?? []) {
    if (t.team.active_swarm_id) add(t.waves.find((w) => w.id === t.team.active_swarm_id), t.team.id);
    for (const w of t.waves ?? []) add(w, t.team.id);
  }
  const sessions = [...(snap.conversation_archives?.sessions ?? [])].sort(
    (a, b) => Number(b.is_current) - Number(a.is_current) || b.last_activity_at - a.last_activity_at,
  );
  for (const s of sessions) {
    if (s.bound_swarm_id) {
      const b = s.waves.find((w) => w.swarm.id === s.bound_swarm_id);
      if (b) add(b.swarm, b.team_id, b.is_workflow);
    }
    for (const w of s.waves ?? []) add(w.swarm, w.team_id, w.is_workflow);
  }
  for (const w of snap.conversation_archives?.unassigned_waves ?? []) add(w.swarm, w.team_id, w.is_workflow);
  return { byId, ordered };
}

export const resolveSwarmTeamId = (snap: SwarmSnap | null | undefined, swarmId: string | null | undefined): string | null =>
  swarmId?.trim() && snap ? indexSnapshotSwarms(snap).byId.get(swarmId.trim())?.teamId ?? null : null;

export function resolveLiveWorkbenchSwarm(
  snap: SwarmSnap | null | undefined,
  opts: { selectedSwarmId?: string | null; historySwarmId?: string | null } = {},
): LiveWorkbenchTarget | null {
  if (!snap) return null;
  const { byId, ordered } = indexSnapshotSwarms(snap);
  const pick = (swarmId: string, source: LiveWorkbenchTarget["source"]): LiveWorkbenchTarget => {
    const e = byId.get(swarmId);
    return { swarmId, teamId: e?.teamId ?? null, title: e?.swarm.title ?? null, source };
  };
  const focusId = snap.ui_focus?.swarm_id?.trim() || null;
  if (focusId && byId.get(focusId)?.swarm.status === "active") return pick(focusId, "focused_swarm");
  const active = ordered.find((e) => e.swarm.status === "active" && !e.wf) ?? ordered.find((e) => e.swarm.status === "active");
  if (active) return pick(active.swarm.id, "active_swarm");
  for (const fid of [focusId, opts.selectedSwarmId?.trim(), opts.historySwarmId?.trim()]) {
    if (fid && byId.has(fid)) return pick(fid, "focused_swarm");
  }
  return null;
}

export function buildWorkbenchSyncUrl(
  swarmId: string,
  loc?: { pathname?: string | null; hash?: string | null; href?: string | null } | null,
): string {
  const cleanId = swarmId.trim();
  let pathname = loc?.pathname === "/codex" ? "/codex" : "/";
  let hash = "";
  if (loc?.href) {
    try {
      const parsed = new URL(loc.href);
      if (parsed.pathname === "/codex") pathname = "/codex";
      hash = parsed.hash || "";
    } catch { /* ignore invalid synthetic href */ }
  }
  if (typeof loc?.hash === "string") hash = loc.hash;
  if (hash && !hash.startsWith("#")) hash = `#${hash}`;
  return cleanId ? `${pathname}?${new URLSearchParams({ swarm_id: cleanId })}${hash}` : `${pathname}?surface=global${hash}`;
}

export const effectiveSurface = (s: Pick<SurfaceSwitchState, "historyBrowsingMode" | "surfaceMode" | "globalOverride">): UiSurface =>
  s.historyBrowsingMode ? "workbench" : s.surfaceMode === "global" || s.globalOverride ? "global" : "workbench";

export const canReturnToSessionFromGlobal = (s: Pick<SurfaceSwitchState, "surfaceMode" | "globalOverride">): boolean =>
  s.surfaceMode !== "global" && s.globalOverride;

export const switchStateToWorkbench = (s: SurfaceSwitchState, t: { swarmId: string; teamId?: string | null }): SurfaceSwitchState => ({
  ...s, surfaceMode: "workbench", globalOverride: false, historyBrowsingMode: false, historyDrawerOpen: false,
  historyFromGlobal: false, historySwarmId: null, historyTeamId: null, selectedSwarmId: t.swarmId,
  selectedTeamId: t.teamId ?? null, activeTab: "detail", matchReason: "explicit_swarm", teamDockOpen: false, advancedRulesOpen: false,
});

export const switchStateToGlobal = (s: SurfaceSwitchState): SurfaceSwitchState => ({
  ...s, globalOverride: true, historyBrowsingMode: false, historyDrawerOpen: false,
  historyFromGlobal: false, historySwarmId: null, historyTeamId: null, teamDockOpen: false,
});
export type WorkbenchStatusFilter = "all" | "running" | "todo" | "risk" | "idle";
/** Review tabs shown when a finished swarm is opened read-only. */
export type ReviewTab = "all" | "deliverables" | "reviews" | "retired";

const WORKBENCH_FILTERS: readonly WorkbenchStatusFilter[] = ["all", "running", "todo", "risk", "idle"];

/** Legacy `"acceptance"` persisted filters are normalized to the user-facing `"todo"` view. */
export function normalizeWorkbenchFilter(value: string | null | undefined): WorkbenchStatusFilter {
  if (value === "acceptance") return "todo";
  if (value && (WORKBENCH_FILTERS as readonly string[]).includes(value)) {
    return value as WorkbenchStatusFilter;
  }
  return "all";
}

export function normalizeReviewTab(value: string | null | undefined): ReviewTab {
  if (value === "deliverables" || value === "reviews" || value === "retired") return value;
  return "all";
}

export interface DerivedSwarmPlan {
  goal: {
    title: string;
    line: string;
  };
  tasks: Record<string, string>;
  threads: Array<{
    id: string;
    title: string;
    goal: string;
    tasks: string[];
  }>;
  isSynthetic: boolean;
}

export interface BackendDraftState {
  enabled: boolean;
  defaultModel: string;
  defaultEffort: string;
  customMode: boolean;
}

export interface BackendConfigPatch {
  backend: RealBackendId;
  enabled?: boolean;
  defaultModel?: string | null;
  defaultEffort?: string | null;
}

/**
 * Maps backend/legacy tabs onto the active surface. The session has four tabs;
 * global settings live only in the global entry and never leak into a session.
 */
export function normalizeTab(
  tab?: WorkbenchTab | GlobalPrimaryTab | null,
  surface?: "workbench",
): PrimaryTab;
export function normalizeTab(
  tab: WorkbenchTab | GlobalPrimaryTab | null | undefined,
  surface: "global",
): GlobalPrimaryTab;
export function normalizeTab(
  tab?: WorkbenchTab | GlobalPrimaryTab | null,
  surface: UiSurface = "workbench",
): PrimaryTab | GlobalPrimaryTab {
  if (surface === "global") {
    if (tab === "settings") return "settings";
    if (tab === "history") return "history";
    return "hr";
  }
  if (tab === "graph" || tab === "board" || tab === "usage") return tab;
  // Overview and members both open the workbench; applyTab handles legacy settings.
  return "detail";
}

export function normalizeGlobalTab(
  tab?: WorkbenchTab | GlobalPrimaryTab | null,
): GlobalPrimaryTab {
  return normalizeTab(tab, "global");
}

export function policyLayerLabel(layer?: PolicyLayer | null): string {
  switch (layer) {
    case "global_ui":
      return "主配置 (200)";
    case "project":
      return "项目级 (300)";
    case "session":
      return "会话级 (400)";
    case "worker_explicit":
      return "显式指定 (500)";
    default:
      return "内置默认 (100)";
  }
}

export function policyLayerShortLabel(layer?: PolicyLayer | null): string {
  switch (layer) {
    case "global_ui":
      return "主配置";
    case "project":
      return "项目";
    case "session":
      return "会话";
    case "worker_explicit":
      return "显式";
    default:
      return "内置";
  }
}

export function policyLayerBadgeClass(layer?: PolicyLayer | null): string {
  switch (layer) {
    case "global_ui":
      return "layer-pill-global";
    case "project":
      return "layer-pill-project";
    case "session":
      return "layer-pill-session";
    case "worker_explicit":
      return "layer-pill-explicit";
    default:
      return "layer-pill-builtin";
  }
}

export function graphEdgeKindLabel(kind: GraphEdgeKind): string {
  switch (kind) {
    case "dispatch":
      return "派发";
    case "mention":
      return "提及";
    case "handoff":
      return "交接";
    case "review":
      return "审校";
    case "review_pass":
      return "审校通过";
    case "review_fail":
      return "审校打回";
    case "fallback":
      return "容灾切换";
    case "merge":
      return "合并";
    case "reports_to":
      return "汇报";
    case "depends_on":
      return "依赖";
  }
}

/**
 * Extracts unique lowercase @mention targets from a board message.
 */
export function parseMentions(msg: BoardMessage): string[] {
  const result = new Set<string>();
  try {
    const parsed = JSON.parse(msg.mentions_json) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === "string") {
          const clean = item.trim().toLowerCase();
          if (clean) result.add(clean);
        }
      }
      if (result.size > 0) return [...result];
    }
  } catch {
    // fallback to scanning text
  }

  const regex = /(?:^|[^a-zA-Z0-9._-])@([a-z0-9][a-z0-9_-]{0,31})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(msg.text)) !== null) {
    if (m[1]) result.add(m[1].toLowerCase());
  }
  return [...result];
}

/**
 * Returns whether a worker has finished its assigned task based on live state and board posts.
 */
function latestTaskSignal(w: WorkerSummary, board: BoardMessage[]): BoardMessage | undefined {
  return [...board].reverse().find((m) =>
    (m.sender === w.name && ["done", "review_pass", "review_fail", "blocked", "stall"].includes(m.tag)) ||
    (m.sender === "coordinator" && m.text.startsWith(`[merged] @${w.name} `)) ||
    (m.tag === "brief" && parseMentions(m).includes(w.name))
  );
}

export function isWorkerTaskDone(w: WorkerSummary, board: BoardMessage[]): boolean {
  if (w.state !== "waiting" && w.state !== "killed") return false;
  const evidence = latestTaskSignal(w, board);
  return evidence?.tag === "done" || evidence?.tag === "review_pass";
}

function compactText(text: string, maxLen = 88): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 3)}...`;
}

/**
 * Produces a compact one-line activity status for worker progress strips.
 */
export function formatWorkerActivity(w: WorkerSummary): string {
  if (w.state === "error" && w.last_error) {
    const first = w.last_error.split(/\r?\n/).find((l) => l.trim()) || w.last_error;
    return compactText(first, 88);
  }

  const ev = w.latest_event;
  if (w.state === "waiting") {
    if (w.latest_turn?.output_text) {
      return compactText(w.latest_turn.output_text, 88);
    }
    if (ev && ev.kind !== "usage" && ev.kind !== "raw" && ev.content) {
      return compactText(ev.content, 88);
    }
    return "等待唤醒";
  }

  if (ev) {
    if (ev.kind === "tool_call") {
      const step = summarizeToolStep(ev.title || "tool", ev.content);
      return compactText(
        step.targetSummary ? `${step.actionLabel} ${step.targetSummary}` : step.actionLabel,
        88,
      );
    }
    if (isMissingReadFileResult(ev)) return "工具未找到文件";
    if (ev.kind === "tool_result") {
      return compactText(`完成 ${ev.title || "tool"}`, 88);
    }
    if (ev.kind === "thought") {
      return compactText(`思考中: ${ev.content}`, 88);
    }
    if (ev.kind === "error") {
      return compactText(ev.content, 88);
    }
    if (ev.kind === "system" && ev.title === "model_queue_status") {
      return "模型队列排队中...";
    }
    if (ev.kind !== "usage" && ev.kind !== "raw" && ev.content) {
      return compactText(ev.content, 88);
    }
  }

  if (w.state === "working") return "正在启动...";
  if (w.state === "stopped") return "已中断";
  if (w.state === "killed") return "已终止";
  return "等待唤醒";
}

function inferTaskTitleForWorker(w: WorkerSummary, board: BoardMessage[]): string {
  const briefMsg = board.find((m) => {
    if (m.tag !== "brief" && m.sender !== "coordinator") return false;
    return parseMentions(m).includes(w.name.toLowerCase());
  });
  if (briefMsg) {
    const cleaned = briefMsg.text
      .split(/\r?\n/)
      .map((l) =>
        l
          .replace(/^#+\s*/, "")
          .replace(/^[-*]\s*/, "")
          .replace(/@[a-z0-9_-]+/gi, "")
          .replace(/^[：:,\s]+/, "")
          .trim(),
      )
      .find((l) => l.length >= 3);
    if (cleaned) {
      return compactText(cleaned, 68);
    }
  }
  const roleMap: Record<string, string> = {
    author: "功能编写与代码变更",
    verifier: "只读交叉审查与边界验证",
    researcher: "代码库调研与方案分析",
    worker: "协同任务执行",
  };
  return `${roleMap[w.role] || w.role} (${w.backend})`;
}

/**
 * Returns the explicit `SwarmPlan` (backfilling any workers absent from `threads`) or synthesizes a clean structure.
 */
export function deriveSwarmPlan(snap: DashboardSnapshot): DerivedSwarmPlan {
  if (!snap.swarm) {
    return {
      goal: { title: "Poly Swarm", line: "当前会话暂无 Swarm" },
      tasks: {},
      threads: [],
      isSynthetic: true,
    };
  }

  const tasks: Record<string, string> = {};
  for (const w of snap.workers) {
    tasks[w.name] = inferTaskTitleForWorker(w, snap.board_tail);
  }

  if (snap.plan) {
    const plan: SwarmPlan = snap.plan;
    for (const [k, v] of Object.entries(plan.tasks || {})) {
      if (typeof v === "string" && v.trim()) {
        tasks[k] = v.trim();
      }
    }

    const covered = new Set<string>();
    const threads = (plan.threads || []).map((t) => {
      const list = Array.isArray(t.tasks) ? [...t.tasks] : [];
      for (const n of list) covered.add(n);
      return {
        id: t.id,
        title: t.title,
        goal: t.goal,
        tasks: list,
      };
    });

    const missing = snap.workers.map((w) => w.name).filter((n) => !covered.has(n));
    if (missing.length > 0) {
      threads.push({
        id: "t-other-workers",
        title: threads.length === 0 ? "协同任务分组" : "其他成员",
        goal: "未归类到特定工作流分组的运行成员",
        tasks: missing,
      });
    }

    return {
      goal: {
        title: plan.goal?.title || snap.swarm.title,
        line: plan.goal?.line || "",
      },
      tasks,
      threads,
      isSynthetic: false,
    };
  }

  const repoName =
    snap.swarm.repo_root.split(/[/\\]+/).filter(Boolean).pop() || snap.swarm.repo_root;
  const statusHint = snap.swarm.status === "done" ? "已完成" : "进行中";
  const goal = {
    title: snap.swarm.title,
    line: `${repoName} · ${snap.workers.length + (snap.native?.executions.filter(isNativeMember).length ?? 0)} 位成员 · ${statusHint}`,
  };

  const channelGroups = new Map<string, string[]>();
  const unchannelled: WorkerSummary[] = [];
  for (const w of snap.workers) {
    const nonMain = w.channels.find((c) => c !== "main");
    if (nonMain) {
      const arr = channelGroups.get(nonMain) ?? [];
      arr.push(w.name);
      channelGroups.set(nonMain, arr);
    } else {
      unchannelled.push(w);
    }
  }

  const threads: DerivedSwarmPlan["threads"] = [];
  const channelTopicMap = new Map(snap.channels.map((c) => [c.name, c.topic]));
  for (const [ch, names] of channelGroups.entries()) {
    threads.push({
      id: `t-ch-${ch}`,
      title: `#${ch}`,
      goal: channelTopicMap.get(ch) || `频道 #${ch} 的协同任务成员`,
      tasks: names,
    });
  }

  const roleDefs: Array<{ role: string; id: string; title: string; goal: string }> = [
    { role: "author", id: "t-authors", title: "工程实现 (Authors)", goal: "独立工作区代码编写与实现" },
    { role: "verifier", id: "t-verifiers", title: "交叉审查 (Verifiers)", goal: "跨厂商只读复核与边界验证" },
    { role: "researcher", id: "t-researchers", title: "调研分析 (Researchers)", goal: "只读代码库与多源方案检索" },
    { role: "worker", id: "t-workers", title: "协同任务 (Workers)", goal: "并发协同子任务执行" },
  ];

  for (const def of roleDefs) {
    const group = unchannelled.filter((w) => w.role === def.role).map((w) => w.name);
    if (group.length > 0) {
      threads.push({
        id: def.id,
        title: def.title,
        goal: def.goal,
        tasks: group,
      });
    }
  }

  return {
    goal,
    tasks,
    threads,
    isSynthetic: true,
  };
}

/**
 * Reconciles unsaved UI configuration drafts after saving a partial patch (e.g. toggling `enabled`),
 * preserving unsaved `defaultModel` / `defaultEffort` / `customMode` edits instead of wiping them.
 */
export function reconcileDraftAfterSave(
  draft: BackendDraftState | undefined,
  saved: BackendConfigEntry,
  submittedPatch?: Omit<BackendConfigPatch, "backend">,
): BackendDraftState | null {
  if (!draft) return null;

  const next: BackendDraftState = {
    enabled:
      submittedPatch?.enabled !== undefined ? saved.enabled : draft.enabled,
    defaultModel:
      submittedPatch?.defaultModel !== undefined
        ? saved.defaultModel ?? ""
        : draft.defaultModel,
    defaultEffort:
      submittedPatch?.defaultEffort !== undefined
        ? saved.defaultEffort ?? ""
        : draft.defaultEffort,
    customMode:
      submittedPatch?.defaultModel !== undefined ? false : draft.customMode,
  };

  const matchesSaved =
    next.enabled === saved.enabled &&
    next.defaultModel.trim() === (saved.defaultModel ?? "") &&
    next.defaultEffort.trim() === (saved.defaultEffort ?? "") &&
    !next.customMode;

  return matchesSaved ? null : next;
}

export interface OkrTaskProjection {
  name: string;
  title: string;
  state: string;
  done: boolean;
  worker: WorkerSummary | null;
}

export interface OkrThreadProjection {
  id: string;
  title: string;
  goal: string;
  done: number;
  total: number;
  tasks: OkrTaskProjection[];
}

export interface OkrTreeProjection {
  title: string;
  line: string;
  done: number;
  total: number;
  threads: OkrThreadProjection[];
}

/** Projects a Swarm plan into an OKR tree without inventing completion evidence. */
export function deriveOkrTree(snap: DashboardSnapshot): OkrTreeProjection {
  const plan = deriveSwarmPlan(snap);
  const workers = new Map(snap.workers.map((worker) => [worker.name, worker]));
  const threads = plan.threads.map((thread) => {
    const tasks = thread.tasks.map((name) => {
      const worker = workers.get(name) ?? null;
      const done = worker ? isWorkerTaskDone(worker, snap.board_tail) : false;
      return {
        name,
        title: plan.tasks[name] ?? name,
        state: worker?.state ?? "planned",
        done,
        worker,
      };
    });
    return {
      id: thread.id,
      title: thread.title,
      goal: thread.goal,
      done: tasks.filter((task) => task.done).length,
      total: tasks.length,
      tasks,
    };
  });
  const done = threads.reduce((sum, thread) => sum + thread.done, 0);
  const total = threads.reduce((sum, thread) => sum + thread.total, 0);
  return {
    title: plan.goal.title,
    line: plan.goal.line,
    done,
    total,
    threads,
  };
}

export type BlackboardSection = "risks" | "results" | "briefs";

function blackboardSection(tag: BoardMessage["tag"]): BlackboardSection | null {
  if (tag === "blocked" || tag === "stall" || tag === "review_fail") return "risks";
  if (tag === "done" || tag === "review_pass") return "results";
  if (tag === "brief") return "briefs";
  return null;
}

/** Shared blackboard contains project milestones and risks, not ordinary chat. */
export function projectBlackboard(snap: DashboardSnapshot): BoardMessage[] {
  return (snap.blackboard_messages ?? snap.board_tail)
    .filter((message) => blackboardSection(message.tag) !== null)
    .sort((a, b) => b.seq - a.seq);
}

export function groupBlackboard(snap: DashboardSnapshot): Record<BlackboardSection, BoardMessage[]> {
  const groups: Record<BlackboardSection, BoardMessage[]> = { risks: [], results: [], briefs: [] };
  for (const message of projectBlackboard(snap)) {
    const section = blackboardSection(message.tag);
    if (section) groups[section].push(message);
  }
  return groups;
}

export type DeliverableStatus =
  | "accepted"
  | "merged"
  | "review_failed"
  | "review_required"
  | "stale"
  | "working"
  | "empty";

export interface DeliverableProjection {
  workerName: string;
  branch: string | null;
  targetBranch: string | null;
  headSha: string | null;
  reviewedSha: string | null;
  dirty: boolean | null;
  dirtyFiles: string[];
  status: DeliverableStatus;
  canMerge: boolean;
  merged: boolean;
  mergedCount: number;
  reviewSeq: number | null;
  reviewText: string;
  independentReviewNeeded: boolean;
  shaMatches: boolean;
}

/** Produces acceptance cards and a conservative SHA gate for every write seat. */
export function projectDeliverables(snap: DashboardSnapshot): DeliverableProjection[] {
  const workers = new Map(snap.workers.map((worker) => [worker.name, worker]));
  return Object.values(snap.deliverables ?? {}).map((item) => {
    const worker = workers.get(item.worker_name);
    const passed = item.latest_review?.tag === "review_pass";
    const independentlyReviewed = item.needs_independent_reviewer === false;
    const shaMatches = item.sha_matches === true;
    const stale = item.stale || Boolean(item.latest_review && !shaMatches);
    const accepted =
      passed &&
      independentlyReviewed &&
      shaMatches &&
      item.dirty === false &&
      item.dirty_verified !== false &&
      !item.git_unverified &&
      !stale;
    // Only the *current* deliverable lifecycle may mark it merged. Historical `merged_count`
    // must never hide a newer clean revision that still needs its own merge.
    const currentState = item.lifecycle_state ?? worker?.deliverable_state ?? null;
    const merged = currentState === "merged";
    const mergedCount = Math.max(item.merged_count ?? 0, worker?.merged_count ?? 0, merged ? 1 : 0);
    const status: DeliverableStatus = merged ? "merged" : accepted ? "accepted" : stale ? "stale"
      : item.latest_review?.tag === "review_fail" ? "review_failed"
      : worker?.state === "working" ? "working" : item.head_sha ? "review_required" : "empty";
    return {
      workerName: item.worker_name,
      branch: item.branch,
      targetBranch: item.target_branch,
      headSha: item.head_sha,
      reviewedSha: item.reviewed_sha,
      dirty: item.dirty,
      dirtyFiles: item.dirty_files,
      status,
      canMerge: Boolean(!merged && accepted && item.head_sha && shaMatches && item.target_branch &&
        item.branch && worker?.worktree_branch === item.branch && worker.state !== "working" && worker.state !== "killed" &&
        (item.seat_state ?? worker.seat_state ?? "active") === "active" && currentState !== "discarded" && currentState !== "superseded" &&
        snap.swarm?.status === "active" && !snap.read_only_reason),
      merged,
      mergedCount,
      reviewSeq: item.latest_review?.seq ?? null,
      reviewText: item.latest_review?.text ?? "",
      independentReviewNeeded: !independentlyReviewed && !merged && snap.swarm?.status === "active",
      shaMatches,
    };
  });
}

/** First-screen summary: shows current deliverables, not completed CLI turns or historic merge totals. */
export function summarizeDeliveryProgress(snap: DashboardSnapshot) {
  const workers = new Map(snap.workers.map((worker) => [worker.name, worker]));
  const summary = { ready: [] as DeliverableProjection[], blocked: 0, pending: 0, merged: 0 };
  for (const row of projectDeliverables(snap)) {
    if (row.merged) { summary.merged++; continue; }
    const worker = workers.get(row.workerName);
    const evidence = snap.deliverables?.[row.workerName];
    const seat = evidence?.seat_state ?? worker?.seat_state ?? "active";
    const state = evidence?.lifecycle_state ?? worker?.deliverable_state;
    if (!worker || seat !== "active" || worker.state === "killed" || state === "superseded" || state === "discarded") continue;
    if (row.canMerge) summary.ready.push(row);
    else if (row.dirty === true || row.status === "stale" || row.status === "review_failed" ||
        state === "changes_requested" || worker.state === "error" || worker.state === "stopped") summary.blocked++;
    else summary.pending++;
  }
  return summary;
}

export interface WorkerLifecycleBadge {
  key: string;
  count: number | null;
}

function workerDeliverable(w: WorkerSummary, snap: DashboardSnapshot): WorkerDeliverableSummary | undefined {
  return snap.deliverables?.[w.name];
}

function workerDeliverableState(w: WorkerSummary, snap: DashboardSnapshot) {
  // The current deliverable revision is authoritative; a worker aggregate can still carry an
  // older "merged" value from the previous wave, which must not hide the new revision.
  return workerDeliverable(w, snap)?.lifecycle_state ?? w.deliverable_state ?? null;
}

export function workerMergedCount(w: WorkerSummary, snap: DashboardSnapshot): number {
  const fromWorker = w.merged_count ?? 0;
  const fromDeliverable = workerDeliverable(w, snap)?.merged_count ?? 0;
  return Math.max(fromWorker, fromDeliverable);
}

function workerHasDirtyDraft(w: WorkerSummary, snap: DashboardSnapshot): boolean {
  const deliverable = workerDeliverable(w, snap);
  return deliverable?.dirty === true;
}

function workerIsWriteRole(w: WorkerSummary): boolean {
  return w.role === "author" || w.role === "worker";
}

function workerSeatIsLive(w: WorkerSummary): boolean {
  const seat = w.seat_state ?? "active";
  return seat === "active" && w.state !== "killed";
}

/**
 * A finished seat no longer needs reviewer/author attention: merged with no new work,
 * discarded, retired, superseded, or a completed verifier/researcher assignment.
 */
export function workerSeatFinished(w: WorkerSummary, snap: DashboardSnapshot): boolean {
  const seat = w.seat_state ?? "active";
  if (seat === "retired" || seat === "superseded") return true;
  if (w.state === "killed") return true;
  const state = workerDeliverableState(w, snap);
  if (workerIsWriteRole(w)) {
    if (state === "discarded" || state === "superseded") return true;
    if (state === "merged") return !workerHasDirtyDraft(w, snap) && w.state !== "working";
    // No aggregate `merged_count` shortcut here: history merges must not mark a newer
    // clean/submitted revision as finished or hide it from the active grid.
    return false;
  }
  if (w.role === "verifier" || w.role === "researcher") {
    return w.assignment_state === "completed";
  }
  return false;
}

function workerLiveRisk(w: WorkerSummary, snap: DashboardSnapshot): ActiveRiskItem | undefined {
  return (snap.active_risks ?? []).find((risk) =>
    risk.worker_name === w.name && (risk.kind === "worker_blocked" || risk.kind === "review_failed"));
}

/** True when a live seat still needs work from someone (execution, review or merge). */
export function isWorkerTodo(w: WorkerSummary, snap: DashboardSnapshot): boolean {
  if (!workerSeatIsLive(w) || workerSeatFinished(w, snap)) return false;
  if (w.state === "working" || (w.state as string) === "starting") return true;
  if (w.state === "error") return true;
  if ((w.pending_approval_count ?? 0) > 0) return true;
  if (workerLiveRisk(w, snap)) return true;
  const state = workerDeliverableState(w, snap);
  if (workerIsWriteRole(w)) {
    if (state === "submitted" || state === "changes_requested" || state === "approved") return true;
    if (state === "draft" || state === "merged") return workerHasDirtyDraft(w, snap);
  }
  if ((w.role === "verifier" || w.role === "researcher") && w.assignment_state === "active") return true;
  return false;
}

/** Conservative live-blocker detection; resolved/merged seats never resurrect old warnings. */
export function workerHasLiveBlocker(w: WorkerSummary, snap: DashboardSnapshot): boolean {
  if (!workerSeatIsLive(w)) return false;
  if (workerSeatFinished(w, snap)) return false;
  if (workerLiveRisk(w, snap)) return true;
  if (w.state === "error") return true;
  const state = workerDeliverableState(w, snap);
  if (workerIsWriteRole(w) && state === "changes_requested") return true;
  if ((w.role === "verifier" || w.role === "researcher") &&
      w.assignment_state === "active" && w.assignment_verdict === "fail") return true;
  return false;
}

/**
 * Role-aware seat badge: writers report merged/review/merge state, verifiers report their
 * verdict, researchers report engagement, and no seat ever receives a generic "待验收" badge.
 */
export function workerLifecycleBadge(w: WorkerSummary, snap: DashboardSnapshot): WorkerLifecycleBadge {
  const seat = w.seat_state ?? "active";
  const state = workerDeliverableState(w, snap);
  const mergedCount = workerMergedCount(w, snap);

  if (seat === "superseded") return { key: "superseded", count: null };
  if (seat === "retired") return { key: "retired", count: null };
  if (w.state === "killed") return { key: "killed", count: null };
  if (w.state === "error") return { key: "error", count: null };

  if (workerIsWriteRole(w)) {
    if (state === "discarded") return { key: "discarded", count: null };
    if (state === "changes_requested") return { key: "changes_requested", count: null };
    if (state === "approved") return { key: "approved", count: null };
    if (mergedCount > 0 && (workerHasDirtyDraft(w, snap) || state === "submitted")) {
      return { key: "merged_new", count: mergedCount };
    }
    if (state === "submitted") return { key: "submitted", count: null };
    if (state === "merged") return { key: "merged", count: mergedCount || 1 };
    if (mergedCount > 0 && state === null && w.state !== "working") return { key: "merged", count: mergedCount };
    if (w.state === "working") {
      return { key: "coding", count: null };
    }
    if (w.state === "waiting" && state === "draft" && workerHasDirtyDraft(w, snap)) {
      return { key: "unsubmitted_draft", count: null };
    }
    if (w.state === "stopped") return { key: "stopped", count: null };
    return { key: "idle", count: null };
  }

  if (w.role === "verifier") {
    if (w.assignment_state === "active" || w.state === "working") return { key: "verifying", count: null };
    if (w.assignment_verdict === "pass") return { key: "review_passed", count: null };
    if (w.assignment_verdict === "fail") return { key: "review_failed", count: null };
    if (w.assignment_state === "completed") return { key: "verifier_done", count: null };
    return { key: "idle", count: null };
  }

  if (w.role === "researcher") {
    if (w.assignment_state === "active" || w.state === "working") return { key: "researching", count: null };
    if (w.assignment_state === "completed") return { key: "research_done", count: null };
    return { key: "idle", count: null };
  }

  if (w.state === "working") return { key: "coding", count: null };
  if (w.state === "stopped") return { key: "stopped", count: null };
  return { key: "idle", count: null };
}

export function workerStatusGroup(worker: WorkerSummary, snap: DashboardSnapshot): Exclude<WorkbenchStatusFilter, "all"> {
  if (workerHasLiveBlocker(worker, snap)) return "risk";
  if (worker.state === "working" || (worker.state as string) === "starting") return "running";
  if (isWorkerTodo(worker, snap)) return "todo";
  return "idle";
}

export function workerMatchesFilter(
  worker: WorkerSummary,
  filter: Exclude<WorkbenchStatusFilter, "all">,
  snap: DashboardSnapshot,
): boolean {
  if (worker.state === "killed") return false;
  switch (filter) {
    case "running":
      return worker.state === "working" || (worker.state as string) === "starting";
    case "todo":
      return isWorkerTodo(worker, snap);
    case "risk":
      return workerHasLiveBlocker(worker, snap);
    case "idle":
      return worker.state !== "working" && !isWorkerTodo(worker, snap) && !workerHasLiveBlocker(worker, snap);
  }
  return false;
}

export function filterWorkersByStatus(
  workers: WorkerSummary[],
  filter: WorkbenchStatusFilter,
  snap: DashboardSnapshot,
): WorkerSummary[] {
  const visible = workers.filter((worker) => worker.state !== "killed");
  return filter === "all" ? visible : visible.filter((worker) => workerMatchesFilter(worker, filter, snap));
}

/**
 * Read-only review tabs for finished swarms. Unlike active filters these never drop `killed`
 * seats, so early-wave members remain inspectable.
 */
export function filterWorkersForReviewTab(
  workers: WorkerSummary[],
  tab: ReviewTab,
  _snap?: DashboardSnapshot,
): WorkerSummary[] {
  switch (tab) {
    case "deliverables":
      return workers.filter((worker) => worker.role === "author" || worker.role === "worker");
    case "reviews":
      return workers.filter((worker) => worker.role === "verifier" || worker.role === "researcher");
    case "retired":
      return workers.filter((worker) =>
        worker.seat_state === "retired" || worker.seat_state === "superseded" ||
        worker.state === "killed" || worker.state === "error" || worker.state === "stopped");
    default:
      return workers;
  }
}

export interface SwarmRiskSummary {
  items: ActiveRiskItem[];
  /** True when the server supplied an explicit risk list (even an empty one). */
  explicit: boolean;
}

/**
 * Consumes the ledger-backed `active_risks` when present. Explicit `[]` suppresses the banner
 * entirely; legacy snapshots fall back to conservative, live-only derivation.
 */
export function buildSwarmRiskSummary(snap: DashboardSnapshot): SwarmRiskSummary {
  if (Array.isArray(snap.active_risks)) {
    return { items: snap.active_risks, explicit: true };
  }
  const items: ActiveRiskItem[] = [];
  const active = snap.swarm?.status === "active";
  if (active) {
    for (const backend of snap.backends) {
      if ((backend.cooldown_until ?? 0) > Date.now()) {
        items.push({
          id: `cooling-${backend.backend}`,
          kind: "backend_cooling",
          backend: backend.backend,
          summary: backend.cooldown_reason || `${backend.backend} is cooling down`,
        });
      }
    }
    for (const worker of snap.workers) {
      if (!workerHasLiveBlocker(worker, snap)) continue;
      const state = workerDeliverableState(worker, snap);
      items.push({
        id: `blocked-${worker.name}`,
        kind: state === "changes_requested" ? "review_failed" : "worker_blocked",
        worker_name: worker.name,
        summary: worker.last_error || (state === "changes_requested"
          ? "Changes requested"
          : "Worker needs attention"),
      });
    }
  }
  if (snap.swarm?.gc_status === "pending_manual") {
    items.push({ id: "gc-pending", kind: "gc_pending", summary: "Manual worktree cleanup pending" });
  }
  return { items, explicit: false };
}

/** Snapshot digest part so a poll that only changes ledger risks still repaints the workbench. */
export function workbenchRiskDigest(snap: DashboardSnapshot): string {
  return (snap.active_risks ?? [])
    .map((risk) => `${risk.id}:${risk.kind}:${risk.worker_name ?? ""}:${risk.backend ?? ""}:${risk.seq ?? 0}:${risk.summary}`)
    .join("|");
}

/** Builds the app_worker_action close payload against the shared FinishSwarmOptions contract. */
export type LifecycleActionName = "finish" | "gc" | "retire" | "discard";

export interface LifecycleActionRequest {
  /** MCP App tool name; the UI never calls `poly_swarm` for these host actions. */
  tool: "app_worker_action";
  args: Record<string, unknown>;
  http: { method: "POST"; url: "/api/worker-action"; body: Record<string, unknown> };
}

/**
 * Builds the aligned 2A/2B action request for `app_worker_action` + `POST /api/worker-action`.
 * The same body is sent through MCP and HTTP so both transports share one contract.
 */
export function buildLifecycleActionRequest(
  action: LifecycleActionName,
  swarmId: string,
  opts: {
    summary?: string;
    skipGc?: boolean;
    discard?: FinishSwarmOptions["discardUnmerged"];
    name?: string;
    reason?: string;
    expectedSha?: string | null;
  } = {},
): LifecycleActionRequest {
  const args: Record<string, unknown> = {
    action,
    swarm_id: swarmId,
    ...(opts.name ? { name: opts.name } : {}),
    ...(opts.summary ? { summary: opts.summary } : {}),
    ...(opts.reason ? { reason: opts.reason } : {}),
    ...(opts.expectedSha ? { expected_sha: opts.expectedSha } : {}),
    ...(opts.skipGc ? { skip_gc: true } : {}),
    ...(opts.discard?.length ? { discard_unmerged: opts.discard } : {}),
  };
  return {
    tool: "app_worker_action",
    args,
    http: { method: "POST", url: "/api/worker-action", body: args },
  };
}

export function buildFinishSwarmPayload(
  action: "finish" | "gc",
  swarmId: string,
  opts: { discard?: FinishSwarmOptions["discardUnmerged"]; summary?: string } = {},
): Record<string, unknown> {
  return buildLifecycleActionRequest(action, swarmId, opts).args;
}

function collectFinishBlockItems(value: unknown, out: FinishBlockItem[], depth = 0): void {
  if (depth > 4 || out.length > 50 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const entry of value) collectFinishBlockItems(entry, out, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  const obj = value as Record<string, unknown>;
  if (typeof obj.worker_name === "string" && typeof obj.reason === "string") {
    out.push({
      worker_name: obj.worker_name,
      workspace_path: typeof obj.workspace_path === "string" ? obj.workspace_path : "",
      branch: typeof obj.branch === "string" ? obj.branch : null,
      head_sha: typeof obj.head_sha === "string" ? obj.head_sha : null,
      dirty: Boolean(obj.dirty),
      reason: obj.reason,
      suggested_actions: Array.isArray(obj.suggested_actions)
        ? obj.suggested_actions.filter((entry): entry is string => typeof entry === "string")
        : [],
    });
    return;
  }
  for (const key of ["finish_blocked", "blocked", "items", "details", "data", "error"]) {
    if (key in obj) collectFinishBlockItems(obj[key], out, depth + 1);
  }
}

/** Parses the agreed `{ "finish_blocked": FinishBlockItem[] }` payload from an error/HTTP body. */
export function parseFinishBlockedItems(text: string): FinishBlockItem[] {
  const out: FinishBlockItem[] = [];
  const jsonStart = text.indexOf("{");
  const jsonEnd = text.lastIndexOf("}");
  if (jsonStart < 0 || jsonEnd <= jsonStart) return out;
  try {
    collectFinishBlockItems(JSON.parse(text.slice(jsonStart, jsonEnd + 1)), out);
  } catch {
    // Plain text errors simply have no structured block list.
  }
  return out;
}

/** Extracts structured finish blockers from an MCP error or an HTTP 409 error body. */
export function parseFinishBlockedError(err: unknown): FinishBlockItem[] {
  const message = err instanceof Error ? err.message : String(err);
  const body = (err as { body?: unknown } | null)?.body;
  return parseFinishBlockedItems(typeof body === "string" ? `${message}\n${body}` : message);
}

/** Marks historical risk posts from merged/superseded seats as settled without hiding them. */
export function isBoardRiskResolved(message: BoardMessage, snap: DashboardSnapshot): boolean {
  if (message.tag !== "review_fail" && message.tag !== "blocked") return false;
  const sender = snap.workers.find((w) => w.name === message.sender);
  if (!sender) return false;
  // A review_fail belongs to the reviewed author, not only to the verifier who posted it.
  const subjects = new Set<string>([sender.name]);
  if (message.tag === "review_fail" && sender.review_of) subjects.add(sender.review_of);
  for (const name of subjects) {
    const worker = snap.workers.find((w) => w.name === name);
    if (!worker) continue;
    if (worker.seat_state === "superseded" || worker.seat_state === "retired") return true;
    const state = workerDeliverableState(worker, snap);
    if (workerIsWriteRole(worker) && (state === "merged" || state === "approved")) return true;
    if (worker.role === "verifier" && worker.assignment_state === "completed" && worker.assignment_verdict === "pass") {
      return true;
    }
    const laterMerge = snap.board_tail.some((m) =>
      m.seq > message.seq && m.tag === "merged" && m.text.includes(`@${worker.name}`));
    if (laterMerge) return true;
    const laterPass = snap.board_tail.some((m) =>
      m.seq > message.seq && m.tag === "review_pass" &&
      (m.sender === worker.name || m.text.includes(`@${worker.name}`)));
    if (laterPass) return true;
  }
  return false;
}

/**
 * Derives concise repo labels for archive display. When multiple distinct repo paths
 * share the same folder basename, prepends the minimal parent segments to disambiguate.
 */
export function formatShortRepoLabels(paths: readonly string[]): Map<string, string> {
  const unique = [...new Set(paths.map((p) => p.trim()).filter(Boolean))];
  const segsMap = new Map<string, string[]>();
  const groups = new Map<string, string[]>();

  for (const p of unique) {
    const clean = p.replace(/[\\/]+$/, "") || p;
    const segs = clean.split(/[\\/]+/).filter(Boolean);
    segsMap.set(p, segs);
    const base = segs[segs.length - 1] ?? clean;
    const arr = groups.get(base);
    if (arr) arr.push(p);
    else groups.set(base, [p]);
  }

  const out = new Map<string, string>();
  for (const [base, members] of groups) {
    if (members.length === 1) {
      out.set(members[0]!, base);
      continue;
    }
    for (const p of members) {
      const segs = segsMap.get(p) ?? [p];
      let depth = 2;
      while (depth <= segs.length) {
        const candidate = segs.slice(-depth).join("/");
        const collision = members.some((other) => {
          if (other === p) return false;
          const oSegs = segsMap.get(other) ?? [other];
          return oSegs.slice(-depth).join("/") === candidate;
        });
        if (!collision || depth === segs.length) {
          out.set(p, candidate);
          break;
        }
        depth += 1;
      }
    }
  }
  return out;
}

export function getLatestBlackboardSignal(messages: readonly BoardMessage[]): BoardMessage | null {
  if (!messages.length) return null;
  let best = messages[0]!;
  for (let i = 1; i < messages.length; i += 1) {
    if (messages[i]!.seq > best.seq) best = messages[i]!;
  }
  return best;
}

export function blackboardTagTone(tag: BoardMessage["tag"]): "ok" | "risk" | "info" {
  if (tag === "done" || tag === "review_pass") return "ok";
  if (tag === "blocked" || tag === "stall" || tag === "review_fail") return "risk";
  return "info";
}

export function formatRelativeTime(ts: number, lang: "zh-CN" | "en", now = Date.now()): string {
  if (!ts || !Number.isFinite(ts)) return "—";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 45) return lang === "en" ? "just now" : "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return lang === "en" ? `${mins}m ago` : `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return lang === "en" ? `${hrs}h ago` : `${hrs} 小时前`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return lang === "en" ? `${days}d ago` : `${days} 天前`;
  return new Date(ts).toLocaleDateString(lang);
}

export function pickDefaultReviewWave<T extends { is_workflow?: boolean }>(waves: readonly T[]): T | null {
  if (!waves.length) return null;
  return waves.find((w) => !w.is_workflow) ?? waves[0]!;
}

export type ArchiveSortKey = "recent" | "name" | "waves" | "cost";

export function resolveWorkerStaff(
  worker: Pick<WorkerSummary, "staff_id" | "display_name" | "staff_avatar">,
  staffRoster?: readonly StaffRosterMember[] | null,
): { name: string | null; avatar?: StaffAvatarId } | null {
  if (!worker.staff_id) return null;
  if (Array.isArray(staffRoster)) {
    const matched = staffRoster.find((entry) => entry.id === worker.staff_id);
    if (!matched) return null;
    return {
      name: matched.name.trim() || null,
      avatar: matched.avatar,
    };
  }
  const display = worker.display_name?.trim() || null;
  if (!display && !worker.staff_avatar) return null;
  return {
    name: display,
    avatar: worker.staff_avatar ?? undefined,
  };
}

export function workerDisplayName(
  worker: Pick<WorkerSummary, "name" | "staff_id" | "display_name" | "staff_avatar">,
  staffRoster?: readonly StaffRosterMember[] | null,
): string {
  return resolveWorkerStaff(worker, staffRoster)?.name || `@${worker.name}`;
}

export function workerHasCustomDisplayName(
  worker: Pick<WorkerSummary, "name" | "staff_id" | "display_name" | "staff_avatar">,
  staffRoster?: readonly StaffRosterMember[] | null,
): boolean {
  const name = resolveWorkerStaff(worker, staffRoster)?.name;
  return Boolean(name && name !== `@${worker.name}`);
}

export function workerAvatarId(
  worker: Pick<WorkerSummary, "staff_id" | "display_name" | "staff_avatar">,
  staffRoster?: readonly StaffRosterMember[] | null,
): StaffAvatarId | undefined {
  return resolveWorkerStaff(worker, staffRoster)?.avatar;
}

export function workerTitleWithSeat(
  worker: Pick<WorkerSummary, "name" | "staff_id" | "display_name" | "staff_avatar">,
  staffRoster?: readonly StaffRosterMember[] | null,
): string {
  const display = workerDisplayName(worker, staffRoster);
  return display !== `@${worker.name}` ? `${display} · @${worker.name}` : `@${worker.name}`;
}

export function duplicateWorkerDisplayNames(
  workers: ReadonlyArray<Pick<WorkerSummary, "name" | "staff_id" | "display_name" | "staff_avatar">>,
  staffRoster?: readonly StaffRosterMember[] | null,
): Set<string> {
  const counts = new Map<string, number>();
  for (const w of workers) {
    if (!workerHasCustomDisplayName(w, staffRoster)) continue;
    const display = workerDisplayName(w, staffRoster);
    counts.set(display, (counts.get(display) ?? 0) + 1);
  }
  const dups = new Set<string>();
  for (const [name, count] of counts.entries()) {
    if (count >= 2) dups.add(name);
  }
  return dups;
}

export function workerHeadingLabel(
  worker: Pick<WorkerSummary, "name" | "staff_id" | "display_name" | "staff_avatar">,
  staffRoster?: readonly StaffRosterMember[] | null,
  duplicates?: ReadonlySet<string>,
): string {
  const display = workerDisplayName(worker, staffRoster);
  if (display !== `@${worker.name}` && duplicates?.has(display)) {
    return `${display} (@${worker.name})`;
  }
  return display;
}

export function actorDisplayName(
  actorId: string,
  snap?: Pick<DashboardSnapshot, "workers" | "staff_roster" | "native"> | null,
  opts?: { selfAsYou?: boolean },
): string {
  const en = getLanguage() === "en";
  if (actorId === "coordinator") return en ? "Coordinator" : "主会话";
  if (actorId === "user") return opts?.selfAsYou ? (en ? "You" : "我") : (en ? "User" : "用户");
  if (actorId === "repo") return en ? "Main branch" : "主干";
  const worker = snap?.workers.find((w) => w.name === actorId);
  if (worker) {
    const dups = duplicateWorkerDisplayNames(snap!.workers, snap?.staff_roster);
    return workerHeadingLabel(worker, snap?.staff_roster, dups);
  }
  const child = snap?.native?.executions.find((x) => `native:${x.id}` === actorId);
  return child ? child.name : `@${actorId}`;
}

export function buildMentionLabelMap(
  workers: ReadonlyArray<Pick<WorkerSummary, "name" | "staff_id" | "display_name" | "staff_avatar">>,
  staffRoster?: readonly StaffRosterMember[] | null,
): Map<string, string> {
  const dups = duplicateWorkerDisplayNames(workers, staffRoster);
  const map = new Map<string, string>();
  for (const w of workers) {
    if (!workerHasCustomDisplayName(w, staffRoster)) continue;
    map.set(w.name, workerHeadingLabel(w, staffRoster, dups));
  }
  return map;
}

export function filterAndSortConversationArchives(
  sessions: readonly ConversationArchiveSummary[],
  opts: {
    query: string;
    repo: string;
    sort: ArchiveSortKey;
  },
): ConversationArchiveSummary[] {
  const q = opts.query.trim().toLowerCase();
  const repo = opts.repo.trim();
  const filtered = sessions.filter((s) => {
    if (repo && repo !== "all" && !s.repo_roots.includes(repo)) return false;
    if (!q) return true;
    const hay = [
      s.conversation_id,
      s.title ?? "",
      s.custom_title ?? "",
      s.host_title ?? "",
      ...s.repo_roots,
      ...s.backends,
      ...s.waves.map((w) => `${w.swarm.title} ${w.team_name ?? ""}`),
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    if (opts.sort === "name") {
      const an = (a.title ?? a.conversation_id).toLowerCase();
      const bn = (b.title ?? b.conversation_id).toLowerCase();
      return an.localeCompare(bn) || b.last_activity_at - a.last_activity_at;
    }
    if (opts.sort === "waves") {
      return b.wave_count - a.wave_count || b.last_activity_at - a.last_activity_at;
    }
    if (opts.sort === "cost") {
      return (
        b.known_cost_usd - a.known_cost_usd ||
        b.total_tokens - a.total_tokens ||
        b.last_activity_at - a.last_activity_at
      );
    }
    return b.last_activity_at - a.last_activity_at;
  });
  return sorted;
}
