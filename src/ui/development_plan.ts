import type { DevelopmentAgentContract, DevelopmentAttention, DevelopmentPreviewSeat, InitialDispatch } from "../core/development_plan.js";
import type { developmentReviewPolicy } from "../core/formal_review_evidence.js";
import type { StaffRosterMember, SwarmRecord } from "../shared/types.js";
import { getLanguage } from "./i18n.js";
import { esc } from "./markdown.js";
import { renderStepMaterialEditor, stepMaterialInputs, type StepMaterialDraft } from "./step_materials.js";

const tr = (zh: string, en: string) => getLanguage() === "en" ? en : zh;
const evidenceEditor = (id: string, draft: StepMaterialDraft | undefined, disabled: boolean) =>
  renderStepMaterialEditor(id, draft ?? {}, getLanguage() === "en", !id.startsWith("review:"))
    .replaceAll("data-evidence-step", "data-dev-plan-material-step")
    .replaceAll("data-evidence-field", "data-dev-plan-material-field")
    .replace("<details", `<details ${disabled ? "inert" : ""}`);
export interface DevelopmentReviewPlan {
  id: string; staff_id: string; scope: string; required: boolean;
  inputs_json?: string;
  materials?: StepMaterialDraft;
}
export interface DevelopmentTaskPlan {
  id: string; title: string; objective: string; paths: string[]; depends_on: string[];
  author_staff_id: string; reviews: DevelopmentReviewPlan[];
  inputs_json?: string;
  materials?: StepMaterialDraft;
}
export interface DevelopmentPlanDraft {
  title: string; goal: string; acceptance: string[];
  tasks: DevelopmentTaskPlan[]; integration_reviews: DevelopmentReviewPlan[];
}
export interface DevelopmentReviewReceipt extends DevelopmentReviewPlan {
  state: string; sha?: string | null; seat_name?: string | null; error?: string | null;
  attempt?: number; patch_bytes?: number; block_reason?: string;
  input_summary?: { requires: string[]; host_material_count: number; required_file_count: number };
}
export interface DevelopmentTaskReceipt {
  id: string; title: string; author_staff_id: string; author_name?: string | null;
  workspace_mode?: string; initial_dispatch?: InitialDispatch;
  base_sha?: string; trigger?: number; attempt?: number; write_outcome_unknown?: boolean;
  state: string; sha?: string | null; error?: string | null; depends_on?: string[];
  author_input_summary?: { requires: string[]; host_material_count: number; required_file_count: number };
  reviews: DevelopmentReviewReceipt[];
}
export interface DevelopmentPlanReceipt {
  state: string; run_id?: string; swarm_id?: string; preview_id?: string; title?: string;
  cleanup?: string;
  preview_seats?: DevelopmentPreviewSeat[];
  agent_contracts?: DevelopmentAgentContract[]; review_policy?: typeof developmentReviewPolicy;
  pending_actions?: DevelopmentAttention[];
  target_branch?: string; base_sha?: string; candidate_sha?: string | null; evidence?: string | null;
  verified?: boolean; tasks?: DevelopmentTaskReceipt[];
  integration_reviews?: DevelopmentReviewReceipt[]; error?: string | null;
}
export interface DevelopmentPlanOptions {
  draft: DevelopmentPlanDraft | null; receipt: DevelopmentPlanReceipt | null;
  wave?: Pick<SwarmRecord, "id" | "status" | "gc_status"> | null;
  staff: StaffRosterMember[]; loading: boolean; busy: boolean; dirty: boolean;
  readOnly: boolean; error: string | null; requestId: string;
  previewId?: string | null; evidence?: string; conversationId?: string | null;
  authorPriorityIds?: string[]; reviewerPriorityIds?: string[];
  canManage?: boolean; routeTitle?: string | null;
}
const id = () => crypto.randomUUID().replaceAll("-", "").slice(0, 18);
export function newDevelopmentPlan(title = "", goal = "", acceptance: string[] = []): DevelopmentPlanDraft {
  return { title, goal, acceptance, tasks: [{ id: id(), title: "", objective: "", paths: [], depends_on: [], author_staff_id: "", reviews: [{ id: id(), staff_id: "", scope: "functional", required: true }] }], integration_reviews: [] };
}

/** Only fill vacancies. Local private materials and edits never come from the receipt. */
export function applyDevelopmentSuggestion(draft: DevelopmentPlanDraft, receipt: DevelopmentPlanReceipt): DevelopmentPlanDraft {
  const mismatch = () => new Error(tr("建议分工与当前草案不匹配，请重新生成。", "Assignments no longer match the draft. Generate again."));
  if (receipt.state !== "suggested" || receipt.run_id || receipt.preview_id || draft.tasks.length !== receipt.tasks?.length) throw mismatch();
  const fill = (slots: DevelopmentReviewPlan[], proposed: DevelopmentReviewReceipt[]) => {
    if (!slots.length) return proposed.map(({ id, staff_id, required, scope }) => ({ id, staff_id, required, scope: scope ?? "" }));
    if (slots.length !== proposed.length) throw mismatch();
    return slots.map(slot => {
      const match = proposed.find(r => r.id === slot.id);
      if (!match?.staff_id || (slot.staff_id && slot.staff_id !== match.staff_id)) throw mismatch();
      return { ...slot, staff_id: match.staff_id };
    });
  };
  return { ...draft, tasks: draft.tasks.map(task => {
    const match = receipt.tasks?.find(t => t.id === task.id);
    if (!match?.author_staff_id || (task.author_staff_id && task.author_staff_id !== match.author_staff_id)) throw mismatch();
    return { ...task, author_staff_id: match.author_staff_id, reviews: fill(task.reviews, match.reviews) };
  }), integration_reviews: fill(draft.integration_reviews, receipt.integration_reviews ?? []) };
}
const stateLabel = (value: string) => {
  const map: Record<string,[string,string]> = {
    idle:["尚未启动","Not started"], waiting:["等待调度","Waiting"], queued:["等待调度","Queued"],
    preparing:["准备隔离工作区","Preparing workspaces"], running:["执行中","Running"],
    reviewing:["等待/进行独立审核","Awaiting independent review"], integrated:["已纳入集成候选","Integrated into candidate"],
    completed:["已完成","Completed"], ready:["验收通过，待确认合入","Verified; awaiting merge confirmation"],
    merged:["已合入","Merged"], failed:["失败","Failed"], blocked:["受阻","Blocked"],
    pending:["待审核","Pending review"], passed:["已通过","Passed"], approved:["已通过","Approved"],
    changes_requested:["要求返修","Changes requested"], rejected:["已拒绝","Rejected"],
    submitted:["已提交","Submitted"],
  };
  const pair = map[value.toLowerCase()];
  return pair ? tr(...pair) : value;
};
const authorPool = (staff: StaffRosterMember[]) => staff.filter(s => s.enabled && (s.role === "author" || s.role === "worker"));
const reviewPool = (staff: StaffRosterMember[]) => staff.filter(s => s.enabled && s.role === "verifier");

function preferred<T extends { id: string }>(entries: T[], ids: string[] = []): T[] {
  const rank = new Map(ids.map((id, index) => [id, index]));
  return entries.slice().sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
}

function staffSelect(
  staff: StaffRosterMember[], role: "author"|"review", value: string, field: string, index: string,
  disabled: boolean, priorityIds: string[] = [], excludedIds: string[] = [],
) {
  const pool = preferred((role === "author" ? authorPool(staff) : reviewPool(staff))
    .filter(s => !excludedIds.includes(s.id) || s.id === value), priorityIds);
  return `<select data-dev-plan-field="${field}" data-index="${esc(index)}" ${field === "review-replacement" ? `data-dev-plan-replacement-review="${esc(index)}"` : ""} ${disabled ? "disabled" : ""}>
    <option value="">${tr("选择团队席位…","Choose a team seat…")}</option>${pool.map(s=>`<option value="${esc(s.id)}" ${value===s.id?"selected":""}>${esc(s.name)} · ${esc(s.backend)} · ${esc(s.title)}</option>`).join("")}</select>`;
}
function reviewEditor(
  r: DevelopmentReviewPlan, staff: StaffRosterMember[], kind: string, index: string, disabled: boolean,
  priorityIds: string[] = [], excludedIds: string[] = [],
) {
  return `<div class="dev-plan-review-row">
    <label>${tr("审核员","Reviewer")}${staffSelect(staff,"review",r.staff_id,"review-staff",`${kind}:${index}:${r.id}`,disabled,priorityIds,excludedIds)}</label>
    <label>${tr("审核范围","Review scope")}<input id="dev-plan-review-scope-${esc(r.id)}" data-dev-plan-field="review-scope" data-index="${esc(`${kind}:${index}:${r.id}`)}" value="${esc(r.scope)}" maxlength="240" ${disabled?"disabled":""}></label>
    <label class="dev-plan-check"><input type="checkbox" data-dev-plan-field="review-required" data-index="${esc(`${kind}:${index}:${r.id}`)}" ${r.required?"checked":""} ${disabled?"disabled":""}> ${tr("必需审核","Required review")}</label>
    <button type="button" class="btn btn-sm-pad" data-action="dev-plan-remove-review" data-kind="${esc(kind)}" data-index="${esc(index)}" data-review="${esc(r.id)}" ${disabled?"disabled":""}>${tr("移除","Remove")}</button>
    ${evidenceEditor(`review:${r.id}`,r.materials,disabled)}
    <details class="dev-plan-material-advanced"><summary>${tr("其他约束（高级 JSON，可选）","Other constraints (advanced JSON, optional)")}</summary><textarea data-dev-plan-field="review-inputs" data-index="${esc(`${kind}:${index}:${r.id}`)}" rows="3" spellcheck="false" placeholder='{}' ${disabled?"disabled":""}>${esc(r.inputs_json??"")}</textarea></details>
  </div>`;
}

const reviewedPathIsValid = (value: string): boolean => {
  if (value !== value.trim() || value.startsWith("/") || value.includes("\\") || /[\u0000-\u001f\u007f*?\[\]{}]/.test(value)) return false;
  const path = value.endsWith("/") ? value.slice(0, -1) : value;
  return Boolean(path) && path.split("/").every((segment) => segment && segment !== "." && segment !== "..");
};
const uiPathsOverlap = (left: string, right: string): boolean => {
  const a = left.endsWith("/") ? left.slice(0, -1) : left;
  const b = right.endsWith("/") ? right.slice(0, -1) : right;
  return left.endsWith("/") ? b === a || b.startsWith(`${a}/`)
    : right.endsWith("/") ? a === b || a.startsWith(`${b}/`) : a === b;
};

export function developmentPlanSeatInputs(id: string, materials: StepMaterialDraft | undefined, advancedText?: string): Record<string, unknown> | undefined {
  const basic = stepMaterialInputs({[id]: materials ?? {}}, [id])[id] as Record<string, unknown> | undefined;
  if (!advancedText?.trim()) return basic;
  const advanced = JSON.parse(advancedText) as Record<string, unknown>;
  if (!advanced || Array.isArray(advanced) || typeof advanced !== "object") throw new Error("inputs must be an object");
  const merged: Record<string, unknown> = {...(basic ?? {}), ...advanced};
  for (const key of ["required_files", "requires", "lookups", "sources", "on_request"] as const) {
    const left = basic?.[key]; const right = advanced[key];
    if (left || right) merged[key] = [...(Array.isArray(left) ? left : []), ...(Array.isArray(right) ? right : [])];
  }
  if (basic?.operation_scope || advanced.operation_scope) {
    merged.operation_scope = {...(basic?.operation_scope as object ?? {}), ...(advanced.operation_scope as object ?? {})};
  }
  return merged;
}

export function developmentPlanBlockers(draft: DevelopmentPlanDraft, allowVacancies = false): string[] {
  const blockers: string[] = [];
  const tasks = draft.tasks;
  if (!draft.title.trim()) blockers.push(tr("请填写计划标题。", "Enter a plan title."));
  if (!draft.goal.trim()) blockers.push(tr("请填写需求目标。", "Describe the request goal."));
  if (!draft.acceptance.some((item) => item.trim())) blockers.push(tr("至少设置一项验收要求。", "Add at least one acceptance criterion."));
  if (!tasks.length) blockers.push(tr("至少添加一项研发交付。", "Add at least one development task."));
  if (tasks.length > 6) blockers.push(tr("每个计划最多包含六项研发交付。", "A plan can contain at most six development tasks."));

  const ids = new Set(tasks.map((task) => task.id));
  const checkReviewInputs = (r: DevelopmentReviewPlan) => {
    const inputs = developmentPlanSeatInputs(`review:${r.id}`, r.materials, r.inputs_json);
    if (Array.isArray(inputs?.requires) && inputs.requires.length) {
      blockers.push(tr(`审核「${r.scope || r.id}」不能要求本人执行操作。请提供固定版本材料或单独取证。`,
        `Review “${r.scope || r.id}” cannot require personal operations. Supply pinned material or collect evidence separately.`));
    }
  };
  for (const [index, task] of tasks.entries()) {
    try {
      developmentPlanSeatInputs(`task:${task.id}`,task.materials,task.inputs_json);
      for (const review of task.reviews) checkReviewInputs(review);
    } catch { blockers.push(tr(`第 ${index + 1} 项的材料输入不完整或 JSON 无效。`, `Task ${index + 1} has incomplete material inputs or invalid JSON.`)); }
    const inputsText = [task.inputs_json, ...task.reviews.map(review => review.inputs_json)].filter((value): value is string => Boolean(value?.trim()));
    if (inputsText.some(value => { try { JSON.parse(value); return false; } catch { return true; } })) {
      blockers.push(tr(`第 ${index + 1} 项的材料输入不是有效 JSON。`, `Task ${index + 1} contains invalid JSON inputs.`));
    }
    if (!task.title.trim() || !task.objective.trim()) {
      blockers.push(tr(`第 ${index + 1} 项需有标题和目标。`, `Task ${index + 1} needs a title and objective.`));
    }
    if (!allowVacancies && (!task.author_staff_id || task.reviews.some(r => !r.staff_id))) {
      blockers.push(tr(`第 ${index + 1} 项需补齐席位。`, `Task ${index + 1} needs all assignments.`));
    }
    if ((!allowVacancies || task.reviews.length) && (!task.reviews.some(r => r.required) || task.reviews.some(r => r.required && !r.scope.trim()))) {
      blockers.push(tr(`第 ${index + 1} 项需要必需审核和明确范围。`, `Task ${index + 1} needs a required review with a defined scope.`));
    }
    if (!task.paths.length || task.paths.some((path) => !reviewedPathIsValid(path))) {
      blockers.push(tr(`第 ${index + 1} 项需填写安全的相对写入路径。`, `Task ${index + 1} needs safe relative write paths.`));
    }
    if (task.depends_on.some((dependency) => !ids.has(dependency) || dependency === task.id)) {
      blockers.push(tr(`第 ${index + 1} 项依赖无效。`, `Task ${index + 1} has an invalid dependency.`));
    }
    if (task.reviews.length > 4) blockers.push(tr(`第 ${index + 1} 项最多配置四位审核员。`, `Task ${index + 1} can have at most four reviewers.`));
    const reviewerIds = task.reviews.map((review) => review.staff_id).filter(Boolean);
    if (new Set(reviewerIds).size !== reviewerIds.length) blockers.push(tr(`第 ${index + 1} 项不可重复配置同一审核员。`, `Task ${index + 1} cannot assign the same reviewer twice.`));
    if (reviewerIds.includes(task.author_staff_id)) blockers.push(tr(`第 ${index + 1} 项的执行人不能审核自己的交付。`, `The executor of task ${index + 1} cannot review their own work.`));
  }

  for (let leftIndex = 0; leftIndex < tasks.length; leftIndex++) {
    for (let rightIndex = leftIndex + 1; rightIndex < tasks.length; rightIndex++) {
      const left = tasks[leftIndex]!;
      const right = tasks[rightIndex]!;
      const dependsOnTransitively = (from: string, target: string, seen = new Set<string>()): boolean => {
        if (seen.has(from)) return false;
        seen.add(from);
        return (tasks.find((task) => task.id === from)?.depends_on ?? []).some((dependency) =>
          dependency === target || dependsOnTransitively(dependency, target, seen),
        );
      };
      if (left.paths.some((a) => right.paths.some((b) => uiPathsOverlap(a, b))) &&
          !dependsOnTransitively(left.id, right.id) && !dependsOnTransitively(right.id, left.id)) {
        blockers.push(tr(`「${left.title || leftIndex + 1}」与「${right.title || rightIndex + 1}」写入范围重叠，需拆分路径或设置先后依赖。`, `Write scopes overlap for “${left.title || leftIndex + 1}” and “${right.title || rightIndex + 1}”; split paths or declare an order.`));
      }
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (taskId: string): boolean => {
    if (visiting.has(taskId)) return false;
    if (visited.has(taskId)) return true;
    visiting.add(taskId);
    const task = tasks.find((entry) => entry.id === taskId);
    for (const dependency of task?.depends_on ?? []) if (!visit(dependency)) return false;
    visiting.delete(taskId);
    visited.add(taskId);
    return true;
  };
  if (!tasks.every((task) => visit(task.id))) blockers.push(tr("研发任务依赖不能形成循环。", "Task dependencies must be acyclic."));

  const authors = new Set(tasks.map((task) => task.author_staff_id).filter(Boolean));
  const integrationIds = draft.integration_reviews.map((review) => review.staff_id).filter(Boolean);
  if (draft.integration_reviews.length > 4) blockers.push(tr("集成版本最多配置四位审核员。", "The integration candidate can have at most four reviewers."));
  if (new Set(integrationIds).size !== integrationIds.length) blockers.push(tr("集成版本不可重复配置同一审核员。", "The integration candidate cannot assign the same reviewer twice."));
  if (integrationIds.some((staffId) => authors.has(staffId))) blockers.push(tr("执行员工不能担任集成版本审核员。", "An execution author cannot review the integration candidate."));
  for (const [index, review] of draft.integration_reviews.entries()) {
    try { checkReviewInputs(review); } catch { blockers.push(tr(`第 ${index + 1} 位集成审核员的材料输入不完整或 JSON 无效。`, `Integration reviewer ${index + 1} has incomplete material inputs or invalid JSON.`)); }
    if ((!allowVacancies && !review.staff_id) || (review.required && !review.scope.trim())) {
      blockers.push(tr(`第 ${index + 1} 位集成审核员需要席位和审核范围。`, `Integration reviewer ${index + 1} needs a seat and scope.`));
    }
  }
  if (tasks.length > 1 && (!allowVacancies || draft.integration_reviews.length) && !draft.integration_reviews.some((review) => review.required)) {
    blockers.push(tr("多项并行研发需设置至少一位必需的集成版本审核员。", "A multi-task plan needs at least one required integration reviewer."));
  }
  return [...new Set(blockers)];
}

function renderReviewStatus(
  review: DevelopmentReviewReceipt, staff: StaffRosterMember[], options: DevelopmentPlanOptions,
  vetoed: boolean, otherReviewIds: string[] = [], authorId?: string,
): string {
  const member = staff.find((entry) => entry.id === review.staff_id);
  const internalName = review.seat_name || review.staff_id;
  const displayName = member
    ? `${member.name}${internalName && internalName !== member.name ? ` · @${internalName}` : ""}`
    : internalName;
  const resume = review.block_reason === "evidence_missing";
  const canRetry = !vetoed && ((review.state === "blocked" && (!review.block_reason || resume)) || (review.state === "failed" && !review.required));
  const excludedIds = [authorId, ...otherReviewIds].filter((id): id is string => Boolean(id));
  const replacement = !canRetry ? "" : resume || review.input_summary ? `<button type="button" class="btn btn-sm-pad" data-action="dev-plan-advance-review" data-review="${esc(review.id)}" ${options.readOnly || options.busy ? "disabled" : ""}>${tr("由原审核员续审此 SHA", "Resume with the same reviewer and SHA")}</button>` : `<div class="dev-plan-review-reassign">
      <label>${tr("改派审核员", "Replace reviewer")}${staffSelect(staff, "review", review.staff_id, "review-replacement", review.id, options.readOnly || options.busy, options.reviewerPriorityIds, excludedIds)}</label>
      <button type="button" class="btn btn-sm-pad" data-action="dev-plan-advance-review" data-review="${esc(review.id)}" ${options.readOnly || options.busy ? "disabled" : ""}>${tr("重新派发此审核", "Retry this review")}</button>
    </div>`;
  return `<div class="dev-plan-review-status">
    <div class="dev-plan-review-meta"><strong>${esc(review.scope || tr("审核范围未命名", "Unnamed review scope"))}</strong>
      <span>${esc(displayName)} · ${esc(stateLabel(review.state))}${review.required ? ` · ${tr("必需审核", "Required")}` : ` · ${tr("可选", "Optional")}`}</span>
      ${review.sha ? `<small class="muted">${tr("固定审查 SHA", "Reviewed SHA")} ${esc(review.sha)}</small>` : ""}
      ${review.patch_bytes != null ? `<small class="muted">${tr("完整差异（字节）", "Complete diff (bytes)")}: ${esc(review.patch_bytes)}</small>` : ""}
      ${review.error ? `<small class="status-risk" role="alert">${esc(review.error)}</small>` : ""}
    </div>${replacement}${authorId && review.state === "failed" && review.required ? `<small class="muted">${tr("必需审核已要求返修；请将执行项退回作者，不能通过更换审核员绕过。", "A required review requested changes. Return the task to its author; changing reviewers cannot bypass it.")}</small>` : ""}
  </div>`;
}

const draftLabel = () => tr("按需求分配", "Per-request assignments");
const dirtyHint = () => tr("计划已有修改；启动按钮会在重新预览后启用。", "The plan changed. Preview it again before starting.");
const errorItems = (errors: string[]) => errors.map(item => `<li>${esc(item)}</li>`).join("");

/** Typing must not replace the active input, including during IME composition. */
export function refreshDevelopmentDraftControls(panel: HTMLElement, draft: DevelopmentPlanDraft) {
  const errors = developmentPlanBlockers(draft, true);
  const list = panel.querySelector<HTMLElement>(".dev-plan-validation")!;
  list.innerHTML = errorItems(errors);
  list.hidden = !errors.length;
  panel.querySelector<HTMLButtonElement>('[data-action="dev-plan-suggest"]')!.disabled = errors.length > 0;
  panel.querySelector<HTMLButtonElement>('[data-action="dev-plan-preview"]')!.disabled = developmentPlanBlockers(draft).length > 0;
  panel.querySelector<HTMLButtonElement>('[data-action="dev-plan-start"]')!.disabled = true;
  panel.querySelector(".dev-plan-preview-result")?.remove();
  panel.querySelectorAll(":scope > .status-risk").forEach(node => node.remove());
  panel.querySelector(".section-head .badge")!.textContent = draftLabel();
  panel.querySelector("[data-dev-plan-hint]")!.textContent = dirtyHint();
  panel.querySelectorAll<HTMLOptionElement>('[data-dev-plan-field="task-deps"] option').forEach(option => {
    option.textContent = draft.tasks.find(t => t.id === option.value)?.title || option.value;
  });
}

function renderPlanPreview(receipt: DevelopmentPlanReceipt, staff: StaffRosterMember[]): string {
  const seats = new Map(receipt.preview_seats?.map(s => [s.staff_id, s]));
  const contracts = new Map(receipt.agent_contracts?.map(c => [c.staff_id, c]));
  const suggested = receipt.state === "suggested";
  const tasks = receipt.tasks ?? [];
  const taskTitle = (id: string) => tasks.find(t => t.id === id)?.title ?? id;
  const timing = (task: DevelopmentTaskReceipt) => {
    const hint = task.initial_dispatch;
    switch (hint?.kind) {
      case "first_batch": return tr("首批可派", "First batch");
      case "dependencies": return tr("等待前置集成：", "Wait for integration: ") + (task.depends_on ?? []).map(taskTitle).join(tr("、", ", "));
      case "author_busy": return tr(`与「${taskTitle(hint.task_id)}」共用执行人，需排队`, `Shares an executor with “${taskTitle(hint.task_id)}”; must wait`);
      case "author_limit": return tr(`本轮最多 ${hint.limit} 位执行人并行，等待空位`, `Wait for a slot (limit: ${hint.limit} concurrent executors)`);
      default: return "";
    }
  };
  const seatLabel = (id: string, internalName?: string | null) => {
    const member = staff.find(s => s.id === id);
    const name = member ? `${member.name}${internalName && internalName !== member.name ? ` · @${internalName}` : ""}` : internalName || id;
    const seat = seats.get(id);
    const c = contracts.get(id);
    const qualification = c?.commit_qualified ? (c.commit_qualified.resumed
      ? tr("新建与续接均有提交资格", "Commit qualified: new and resumed")
      : c.supports_resume ? tr("仅新建有提交资格，续接返修前须校准", "New only; qualify before resumed repairs")
        : tr("新建有提交资格", "Commit qualified: new")) : c?.readonly_tier;
    const resume = c && (c.supports_resume ? tr("可续接", "Resume supported") : tr("每次新开", "Fresh sessions only"));
    const bridge = c && (c.approval_bridge ? tr("可转交审批", "Approval bridge") : tr("无协议内审批", "No approval bridge"));
    return esc(seat ? [name, seat.backend, seat.model || tr("默认模型", "Default model"), seat.effort, c?.protocol, resume, bridge, qualification].filter(Boolean).join(" · ") : name);
  };
  const summary = (input: DevelopmentTaskReceipt["author_input_summary"]) => input
    ? ` · ${tr("本人操作", "Own operations")}: ${esc(input.requires.join(", ") || tr("无", "none"))} · ${tr("宿主材料", "Host materials")}: ${esc(input.host_material_count)} · ${tr("必读文件", "Required files")}: ${esc(input.required_file_count)}`
    : "";
  const reviewer = (r: DevelopmentReviewReceipt) => `${seatLabel(r.staff_id, r.seat_name || r.staff_id)} · ${r.required ? tr("必需", "Required") : tr("可选", "Optional")}${summary(r.input_summary)}`;
  const firstCount = tasks.filter(t => t.initial_dispatch?.kind === "first_batch").length;
  const policy = receipt.review_policy;
  return `<div class="dev-plan-preview-result" role="status"><strong>${suggested ? tr("已补齐草案，请检查后预览", "Draft filled; review and preview before starting") : tr("分工预览已通过", "Plan preview ready")}</strong>
    ${policy ? `<small>${esc(tr(`审核员只读且不执行命令。宿主提供固定提交的完整差异，上限 ${policy.patch_limit_bytes/1024} KiB（简报 ${policy.trigger_limit_bytes/1024} KiB）。集成审核按基线到候选的累计差异另算，提交后实测，超限不截断。`, `Read-only, no commands. Host-supplied full patch: ${policy.patch_limit_bytes/1024} KiB limit (${policy.trigger_limit_bytes/1024} KiB brief). Integration measures the cumulative base-to-candidate diff separately after commit. No truncation.`))}</small>` : ""}
    ${firstCount ? `<small>${tr(`尚未启动。${tasks.length} 项中预计首批可派 ${firstCount} 项，不预占全局并发名额。`, `Not started. First batch estimate: ${firstCount} of ${tasks.length} tasks. No global slots reserved.`)}</small>` : ""}
    ${tasks.length ? `<ul>${tasks.map(task => {
      const when = timing(task);
      const mode = task.workspace_mode === "branch" ? tr("独立克隆 (branch)", "Clone (branch)")
        : task.workspace_mode === "share" ? tr("隔离工作树 (share)", "Worktree (share)") : "";
      return `<li><strong>${esc(task.title)}</strong>${when ? ` · ${esc(when)}` : ""}
        <div>${tr("执行", "Executor")}: ${seatLabel(task.author_staff_id, task.author_name)}${mode ? ` · ${mode}` : ""}${summary(task.author_input_summary)}</div>
        <ul>${task.reviews.map(r => `<li>${tr("审核", "Review")}: ${reviewer(r)}</li>`).join("")}</ul></li>`;
    }).join("")}</ul>` : ""}
    ${receipt.integration_reviews?.length ? `<p>${tr("集成审核席", "Integration reviewers")}: ${receipt.integration_reviews.map(reviewer).join(tr("；", "; "))}</p>` : ""}
    <small class="muted">${suggested ? tr("只填写空缺席位，保留点名和材料。优先确保集成独立性，再按团队偏好分配并行工作。", "Only vacancies were filled. Named seats and materials were kept. Integration independence takes precedence over team preferences.") : tr("此预览绑定当前计划、基线和席位；任何编辑都需要重新预览。", "This preview is bound to the plan, base revision, and seats. Any edit requires a new preview.")}</small></div>`;
}

export function renderDevelopmentPlan(options: DevelopmentPlanOptions): string {
  const { draft, receipt, staff } = options;
  const cleanup = options.wave?.status === "done" && options.wave.id === receipt?.swarm_id
    ? options.wave.gc_status ?? receipt.cleanup : receipt?.cleanup;
  const disabled = options.readOnly || options.busy || options.loading;
  const previewOnly = Boolean((receipt?.state === "ready" || receipt?.state === "suggested") && !receipt.run_id);
  const tasks = draft?.tasks ?? [];
  const blockers = draft ? developmentPlanBlockers(draft) : [];
  const draftErrors = draft ? developmentPlanBlockers(draft, true) : [];
  const awaitingVerification = receipt?.state === "running" && !!receipt.candidate_sha && !receipt.verified &&
    receipt.pending_actions?.some(a => a.next === "verify" && a.sha === receipt.candidate_sha);
  const status = awaitingVerification ? tr("待人工验收", "Awaiting human verification") :
    receipt?.state === "suggested" ? tr("分工草案", "Suggested plan") : previewOnly ? tr("分工已预览", "Plan preview") : receipt ? stateLabel(receipt.state) : draftLabel();
  const tasksById = new Map((receipt?.tasks ?? []).map((task) => [task.id, task]));
  const taskRows = (receipt?.tasks ?? []).map((task) => {
    const waitingOn = (task.depends_on ?? []).map((id) => tasksById.get(id)).filter((entry) => entry && entry.state !== "integrated");
    const sameAuthor = receipt?.tasks?.find(t => t.state === "running" && t.author_staff_id === task.author_staff_id);
    const failedRequiredReview = task.reviews.some((review) => review.required && review.state === "failed");
    const canRetryTask = (task.state === "blocked" || failedRequiredReview) && !task.reviews.some(r => r.state === "running");
    const reviewIds = task.reviews.map((review) => review.staff_id);
    const author = staff.find((member) => member.id === task.author_staff_id);
    const authorName = author
      ? `${author.name}${task.author_name && task.author_name !== author.name ? ` · @${task.author_name}` : ""}`
      : task.author_name || task.author_staff_id;
    return `<article class="dev-plan-receipt-task">
      <div class="dev-plan-row-head"><strong>${esc(task.title)}</strong><span class="badge">${esc(stateLabel(task.state))}</span></div>
      <p class="muted">${esc(authorName)}${task.sha ? ` · ${tr("提交 SHA", "Commit SHA")} ${esc(task.sha)}` : ""}</p>
      ${task.state === "waiting" ? `<p class="muted">${waitingOn.length
        ? `${tr("等待前置任务", "Waiting for prerequisites")}: ${waitingOn.map((entry) => esc(entry!.title)).join("、")}`
        : sameAuthor ? esc(tr(`与「${sameAuthor.title}」共用执行人，需排队`, `Queued behind ${sameAuthor.title} for the same executor`))
        : tr("等待调度位就绪。独立任务会并行推进。", "Waiting for an execution slot. Independent tasks can run in parallel.")}</p>` : ""}
      ${task.error ? `<p class="status-risk" role="alert">${esc(task.error)}</p>` : ""}
      <div class="dev-plan-reviews" aria-label="${tr("该执行项的审核明细", "Reviews for this execution task")}">${task.reviews.map((review) => renderReviewStatus(
        review, staff, options, failedRequiredReview, reviewIds.filter((id) => id !== review.staff_id), task.author_staff_id,
      )).join("")}</div>
      ${canRetryTask ? `<button class="btn btn-sm-pad" type="button" data-action="dev-plan-advance" data-task="${esc(task.id)}" ${disabled ? "disabled" : ""}>${task.write_outcome_unknown ? tr("核对原尝试后重试…", "Inspect before retrying…") : failedRequiredReview ? tr("退回执行员工返修", "Return to executor for revision") : tr("重试此执行项", "Retry this task")}</button>` : ""}
    </article>`;
  }).join("");
  const integrationReviews = receipt?.integration_reviews ?? [];
  const integration = integrationReviews.map((review) => renderReviewStatus(
    review, staff, options, integrationReviews.some(r => r.required && r.state === "failed"),
    [...integrationReviews.filter(entry => entry.id !== review.id).map(entry => entry.staff_id),
      ...(receipt?.tasks ?? []).map(t => t.author_staff_id)],
  )).join("");
  const requiredReviews = [
    ...(receipt?.tasks ?? []).flatMap((task) => task.reviews),
    ...integrationReviews,
  ].filter((review) => review.required);
  const requiredReviewsPassed = requiredReviews.every((review) => review.state === "passed");
  const hasCandidate = Boolean(receipt?.candidate_sha);
  const verified = Boolean(receipt?.verified && hasCandidate && requiredReviewsPassed);
  const evidenceBox = hasCandidate && !verified ? `<div class="dev-plan-action-box">
      <strong>${requiredReviewsPassed ? tr("集成候选等待人工验收", "Integration candidate awaits human verification") : tr("候选版本等待必需审核通过", "Candidate is waiting for required reviews")}</strong>
      <p class="muted">${receipt?.target_branch ? `${tr("目标分支", "Target branch")} ${esc(receipt.target_branch)} · ` : ""}${tr("基线", "Base")} ${esc(receipt?.base_sha || "—")} · ${tr("候选 SHA", "Candidate SHA")} ${esc(receipt?.candidate_sha || "")}</p>
      ${!requiredReviewsPassed ? `<p class="muted">${tr("需等所有必需执行审核和集成审核变为已通过后，才能登记验收依据。", "Wait for every required task and integration review to pass before recording verification evidence.")}</p>` : ""}
      <label>${tr("登记人工验收依据（本地或 CI 结果）", "Record human verification evidence (local or CI results)")}<textarea id="dev-plan-evidence" data-dev-plan-evidence rows="3" maxlength="1500" ${disabled || !requiredReviewsPassed ? "disabled" : ""} placeholder="${tr("记录实际运行的测试命令、结果和关键验收证据。", "Record the actual test commands, results, and acceptance evidence.")}">${esc(options.evidence ?? "")}</textarea></label>
      <button type="button" class="btn btn-primary" data-action="dev-plan-verify" ${disabled || !requiredReviewsPassed || !options.evidence?.trim() ? "disabled" : ""}>${tr("登记此 SHA 的人工验收依据", "Record human verification for this SHA")}</button>
    </div>` : verified && receipt?.state === "ready" ? `<div class="dev-plan-action-box">
      <strong>${tr("集成验收已通过，等待主干确认", "Integration verified; awaiting main-branch confirmation")}</strong>
      <p class="muted">${receipt.target_branch ? `${tr("目标分支", "Target branch")} ${esc(receipt.target_branch)} · ` : ""}${tr("验收 SHA", "Verified SHA")} ${esc(receipt.candidate_sha || "")}</p>
      <button type="button" class="btn btn-primary" data-action="dev-plan-confirm" ${disabled ? "disabled" : ""}>${tr("确认合入主干", "Confirm merge to main")}</button>
    </div>` : "";

  return `<section class="panel-card dwf-panel dev-plan-panel" aria-labelledby="dev-plan-title">
    <header class="section-head"><div><h2 id="dev-plan-title">${tr("多人研发分工", "Multi-seat development")}</h2><p class="muted">${tr("调度者按需求拆分交付，分配多名执行员工和审核员；所有必需审核通过后才能进入集成验收。", "The coordinator splits the request into deliverables and assigns multiple executors and reviewers. Every required review gates integration.")}</p></div>
      <span class="badge">${esc(status)}</span></header>
    ${options.routeTitle ? `<p class="dev-plan-route-context">${tr("当前需求", "Current request")}: ${esc(options.routeTitle)}</p>` : ""}
    ${options.error ? `<p class="status-risk" role="alert">${esc(options.error)}</p>` : ""}
    ${options.loading ? `<p class="muted" role="status">${tr("正在读取多人研发分工…", "Loading multi-seat plan…")}</p>` : ""}
    ${receipt?.error ? `<p class="status-risk" role="alert">${esc(receipt.error)}</p>` : ""}
    ${draft && (!receipt || previewOnly) ? `<div class="dev-plan-editor">
      <div class="dwf-fields">
        <label>${tr("本次计划标题", "Plan title")}<input id="dev-plan-title-input" data-dev-plan-field="title" value="${esc(draft.title)}" maxlength="200" ${disabled ? "disabled" : ""}></label>
        <label>${tr("需求目标", "Goal")}<textarea id="dev-plan-goal-input" data-dev-plan-field="goal" rows="3" maxlength="4000" ${disabled ? "disabled" : ""}>${esc(draft.goal)}</textarea></label>
        <label>${tr("整体验收条件（每行一项）", "Overall acceptance (one per line)")}<textarea id="dev-plan-acceptance-input" data-dev-plan-field="acceptance" rows="3" ${disabled ? "disabled" : ""}>${esc(draft.acceptance.join("\n"))}</textarea></label>
      </div>
      <header class="dev-plan-section-head"><h3>${tr("研发执行任务", "Execution tasks")} <span class="badge">${tasks.length}</span></h3><button type="button" class="btn btn-sm-pad" data-action="dev-plan-add-task" ${disabled || tasks.length >= 6 ? "disabled" : ""}>${tr("添加执行任务", "Add execution task")}</button></header>
      <div class="dev-plan-task-list">${tasks.map((task, index) => {
        const otherReviewIds = task.reviews.map((review) => review.staff_id).filter(Boolean);
        return `<article class="dev-plan-task-edit"><div class="dev-plan-row-head"><h4>${tr("执行项", "Task")} ${index + 1}</h4><button type="button" class="btn btn-sm-pad" data-action="dev-plan-remove-task" data-task="${esc(task.id)}" ${disabled || tasks.length <= 1 ? "disabled" : ""}>${tr("移除", "Remove")}</button></div>
          <div class="dwf-fields">
            <label>${tr("交付项名称", "Task title")}<input id="dev-plan-task-title-${esc(task.id)}" data-dev-plan-field="task-title" data-index="${esc(task.id)}" value="${esc(task.title)}" maxlength="120" ${disabled ? "disabled" : ""}></label>
            <label>${tr("独立目标与交付", "Objective and deliverable")}<textarea id="dev-plan-task-objective-${esc(task.id)}" data-dev-plan-field="task-objective" data-index="${esc(task.id)}" rows="2" maxlength="2000" ${disabled ? "disabled" : ""}>${esc(task.objective)}</textarea></label>
            <label>${tr("允许写入的相对路径（每行一项）", "Allowed relative write paths (one per line)")}<textarea id="dev-plan-task-paths-${esc(task.id)}" data-dev-plan-field="task-paths" data-index="${esc(task.id)}" rows="2" maxlength="1800" placeholder="src/api.ts" ${disabled ? "disabled" : ""}>${esc(task.paths.join("\n"))}</textarea></label>
            <label>${tr("前置任务", "Depends on")}<select multiple data-dev-plan-field="task-deps" data-index="${esc(task.id)}" ${disabled ? "disabled" : ""}>${tasks.filter((entry) => entry.id !== task.id).map((entry) => `<option value="${esc(entry.id)}" ${task.depends_on.includes(entry.id) ? "selected" : ""}>${esc(entry.title || entry.id)}</option>`).join("")}</select><small class="muted">${tr("选择依赖后，本项会等待前置交付完成；没有依赖的任务可并行。", "Dependencies wait for upstream delivery; tasks without dependencies can run in parallel.")}</small></label>
            <label>${tr("执行员工", "Executor")}${staffSelect(staff, "author", task.author_staff_id, "task-author", task.id, disabled, options.authorPriorityIds)}</label>
          </div>
          ${evidenceEditor(`task:${task.id}`,task.materials,disabled)}
          <details class="dev-plan-material-advanced"><summary>${tr("其他约束（高级 JSON，可选）","Other constraints (advanced JSON, optional)")}</summary><textarea data-dev-plan-field="task-inputs" data-index="${esc(task.id)}" rows="3" spellcheck="false" placeholder='{}' ${disabled?"disabled":""}>${esc(task.inputs_json??"")}</textarea></details>
          <div class="dev-plan-section-head"><h4>${tr("本项审核员", "Reviewers for this task")}</h4><button type="button" class="btn btn-sm-pad" data-action="dev-plan-add-review" data-kind="task" data-task="${esc(task.id)}" ${disabled || task.reviews.length >= 4 ? "disabled" : ""}>${tr("添加审核员", "Add reviewer")}</button></div>
          ${task.reviews.map((review) => reviewEditor(review, staff, "task", task.id, disabled, options.reviewerPriorityIds, [task.author_staff_id, ...otherReviewIds.filter((id) => id !== review.staff_id)])).join("") || `<p class="status-risk">${tr("请至少添加一位必需审核员。", "Add at least one required reviewer.")}</p>`}
        </article>`;
      }).join("")}</div>
      <div class="dev-plan-section-head"><div><h3>${tr("集成候选版本审核", "Integration candidate reviews")}</h3><p class="muted">${tr("多项研发任务必须设置至少一位必需集成审核员。", "A multi-task plan requires at least one integration reviewer.")}</p></div><button type="button" class="btn btn-sm-pad" data-action="dev-plan-add-review" data-kind="integration" ${disabled || draft.integration_reviews.length >= 4 ? "disabled" : ""}>${tr("添加集成审核员", "Add integration reviewer")}</button></div>
      ${draft.integration_reviews.map((review) => reviewEditor(review, staff, "integration", "", disabled, options.reviewerPriorityIds, [...draft.tasks.map((task) => task.author_staff_id), ...draft.integration_reviews.filter((entry) => entry.id !== review.id).map((entry) => entry.staff_id)])).join("") || `<p class="muted">${tr("在多项研发任务中需要独立审查集成候选版本时添加。", "Add an independent review of the integrated candidate.")}</p>`}
      <ul class="dev-plan-validation" role="alert" ${draftErrors.length ? "" : "hidden"}>${errorItems(draftErrors)}</ul>
      <div class="dwf-save-row"><button type="button" class="btn" data-action="dev-plan-suggest" ${disabled || draftErrors.length ? "disabled" : ""}>${tr("自动补齐分工", "Fill vacant seats")}</button><small class="muted">${tr("保留已选人员。留空可自动选人，未设审核时补充必需审核。不会启动员工。", "Keep named staff, fill empty seats and add missing required reviews. Starts no workers.")}</small></div>
      ${previewOnly && receipt ? renderPlanPreview(receipt, staff) : ""}
      <div class="dwf-save-row"><button type="button" class="btn" data-action="dev-plan-preview" ${disabled || blockers.length ? "disabled" : ""}>${tr("校验并预览分工", "Validate and preview")}</button><button type="button" class="btn btn-primary" data-action="dev-plan-start" ${disabled || blockers.length > 0 || options.dirty || !options.previewId || receipt?.state !== "ready" ? "disabled" : ""}>${tr("启动已预览的多人计划", "Start previewed multi-seat plan")}</button></div>
      <p class="muted" data-dev-plan-hint>${options.dirty ? dirtyHint() : tr("启动会严格复用上方预览的计划和固定请求 ID。", "Starting reuses this exact preview and its stable request ID.")}</p>
    </div>` : ""}
    ${receipt?.run_id ? `<section class="dev-plan-run"><div class="dev-plan-row-head"><div><h3>${esc(receipt.title || tr("本次研发计划", "Development plan"))}</h3><span class="badge">${esc(status)}</span></div><button type="button" class="btn" data-action="dev-plan-refresh" ${options.busy ? "disabled" : ""}>${tr("刷新状态", "Refresh status")}</button></div>
      ${receipt.target_branch || receipt.base_sha ? `<p class="muted">${receipt.target_branch ? `${tr("目标分支", "Target branch")} ${esc(receipt.target_branch)} · ` : ""}${receipt.base_sha ? `${tr("固定基线", "Pinned base")} ${esc(receipt.base_sha)}` : ""}</p>` : ""}
      ${taskRows ? `<div class="dev-plan-receipt-list">${taskRows}</div>` : ""}
      ${integrationReviews.length ? `<section class="dev-plan-integration-reviews"><h4>${tr("集成候选审核明细", "Integration review details")}</h4><div class="dev-plan-reviews">${integration}</div></section>` : ""}
      ${(receipt.state === "running" && !awaitingVerification) || receipt.state === "blocked" ? `<button type="button" class="btn" data-action="dev-plan-advance" ${disabled ? "disabled" : ""}>${tr("继续调度已就绪任务", "Advance ready tasks")}</button>` : ""}
      ${evidenceBox}
      ${receipt.state === "merged" ? `<p class="dev-plan-success" role="status">${tr("多人研发计划已按已验收 SHA 合入目标分支。", "The multi-seat plan was merged using the verified SHA.")}</p>` : ""}
      ${receipt.state !== "merged" ? "" : cleanup === "clean" ? `<p class="muted">${tr("隔离工位已清理。", "Isolated workspaces cleaned up.")}</p>`
        : cleanup === "finish_required" ? `<p class="status-risk">${tr("波次尚未关闭。请核对剩余工作，空闲后结束波次，无需重复合入。", "Check remaining work and finish the wave when idle. Do not merge again.")}</p>`
        : cleanup === "pending_manual" ? `<p class="status-risk">${tr("请检查保留的工位，处理阻塞后重试清理。", "Inspect retained workspaces and retry cleanup after resolving the blockers.")}</p>` : ""}
    </section>` : ""}
  </section>`;
}
