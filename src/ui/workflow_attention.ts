import type { DevelopmentAttention } from "../core/development_plan.js";
import type { DashboardSnapshot } from "../shared/types.js";
import type { DevelopmentPlanReceipt } from "./development_plan.js";
import type { DeliverableWorkflowRun } from "./views_deliverable_workflow.js";
import { getLanguage, t } from "./i18n.js";
import { esc } from "./markdown.js";

const tr = (zh: string, en: string) => getLanguage() === "en" ? en : zh;
const steps: Record<DevelopmentAttention["next"], [string, string]> = {
  inspect_write: ["写入结果未知：核对原工作区和副作用，勿重复派单。", "Write outcome unknown: inspect the worktree and side effects before retrying."],
  inspect_task: ["执行受阻：核对该项轨迹、权限和工作区。", "Execution blocked: inspect the trace, access and workspace."],
  resume_review: ["审核缺证：补齐材料，由原审核员续审同一提交，不退回作者。", "Missing review evidence: supply it to the same reviewer for this SHA, not the author."],
  check_reviewer: ["核对审核席与轨迹，确认后重派此审核。", "Check reviewer eligibility and trace before retrying the review."],
  revise: ["正式退回：按裁决返修，重新提交和审核。", "Changes requested: revise, submit and review again."],
  replan: ["核对阻塞原因，另行规划波次；更换审核员不能放行。", "Check the blocker and replan the wave. A reviewer switch cannot clear it."],
  verify: ["审核已通过：登记当前候选的实际验收依据。", "Reviews passed: record verification evidence for this candidate."],
  confirm: ["已验收：核对目标分支和候选 SHA 后决定是否合入。", "Verified: check the target branch and candidate SHA before confirming merge."],
};

/** A read-only projection of the current wave. Decisions stay at their guarded controls. */
export function renderWorkflowAttention(
  snap: Pick<DashboardSnapshot, "swarm" | "team_task" | "pending_approvals" | "workers" | "staff_roster">,
  plan?: DevelopmentPlanReceipt | null, business?: DeliverableWorkflowRun | null,
): string {
  if (!snap.swarm || snap.swarm.status !== "active" || snap.swarm.closing_state === "closing") return "";
  const rows: string[] = [];
  const row = (title: string, detail: string, meta: (string | undefined)[], worker?: string) => {
    const inspect = worker && snap.workers.some(w => w.name === worker)
      ? `<button type="button" class="btn btn-sm-pad" data-action="open-worker-detail" data-worker="${esc(worker)}">${tr("查看工位", "Inspect seat")}</button>` : "";
    rows.push(`<li><div><strong>${esc(title)}</strong> · ${esc(detail)}<small class="muted">${esc(meta.filter(Boolean).join(" · "))}</small></div>${inspect}</li>`);
  };
  for (const item of snap.pending_approvals ?? []) {
    const turn = snap.workers.find(w => w.name === item.worker_name)?.latest_turn;
    if (item.swarm_id !== snap.swarm.id || item.status !== "pending" || turn?.status !== "running" || turn.id !== item.turn_id) continue;
    row(tr("权限审批", "Permission"), tr("到工位查看请求范围并决定是否允许本次操作。", "Review this request on the worker's seat."),
      [t("task.user"), `@${item.worker_name}`, item.action_kind, item.turn_id], item.worker_name);
  }
  if (plan?.run_id && plan.swarm_id === snap.swarm.id) {
    for (const a of plan.pending_actions ?? []) {
      if (!Object.hasOwn(steps, a.next)) continue;
      const task = plan.tasks?.find(t => t.id === a.task_id);
      const staff = snap.staff_roster?.find(s => s.id === a.staff_id);
      const title = task?.title ?? plan.title ?? tr("集成候选", "Integration candidate");
      row(title, tr(...steps[a.next]), [t(`task.${a.owner}`), staff?.name ?? a.staff_id, a.review_id,
        a.required === false ? tr("可选", "Optional") : undefined,
        a.attempt != null ? tr(`第 ${a.attempt + 1} 次`, `Attempt ${a.attempt + 1}`) : undefined,
        a.trigger ? `#${a.trigger}` : undefined, a.sha], a.seat_name);
    }
  }
  const task = snap.team_task;
  if (task && (task.stage === "needs_attention" || task.stage === "reviewed")) {
    const ev = task.evidence;
    row(tr("研发交付", "Reviewed change"), t(`task.${task.reason}`),
      [t(`task.${task.next_actor ?? "coordinator"}`), ev?.worker_name, ev?.seq ? `#${ev.seq}` : undefined, ev?.sha], ev?.worker_name);
  }
  if (business?.swarm_id === snap.swarm.id && business.status !== "completed") {
    for (const step of business.steps) {
      if (step.stale || !["failed", "blocked", "returned"].includes(step.status)) continue;
      const next = step.evidence_missing ? tr("缺材料、本人取证或最终回复：请核对原轮次。", "Check the turn for missing material, personal proof or a final reply.")
        : step.status === "blocked" ? tr("业务问题：核对步骤结论，澄清口径后再继续。", "Clarify the business question before proceeding.")
          : tr("核对失败或退回原因，再决定是否改派。", "Inspect the failure or return before reassigning.");
      row(step.label, next, [t("task.coordinator"), step.staff_name ?? step.staff_id ?? undefined, `v${business.revision}`,
        tr(`第 ${step.attempt} 次`, `Attempt ${step.attempt}`), step.output?.sha256]);
    }
  }
  if (!rows.length) return "";
  return `<section class="panel-card workflow-attention"><h3>${tr("本次待处理", "Needs attention")} <span class="badge">${rows.length}</span></h3><ul>${rows.join("")}</ul></section>`;
}
