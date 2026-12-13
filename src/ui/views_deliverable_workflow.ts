import { renderStepMaterialEditor, type StepMaterialDraft } from "./step_materials.js";
import {
  BUILTIN_DELIVERABLE_WORKFLOWS,
  supportsDeliverableStepCapability,
  type BuiltinDeliverableStep,
  validateDeliverableWorkflowConfig,
  type DeliverableWorkflowConfig,
} from "../shared/deliverable_workflows.js";
import { getLanguage } from "./i18n.js";
import { esc } from "./markdown.js";
import type { TeamSummary } from "../shared/types.js";
import type { WorkflowRouteId, WorkflowRouteSummary } from "../shared/workflow_route.js";

const tr = (zh: string, en: string): string => getLanguage() === "en" ? en : zh;

export interface DeliverableWorkflowRunStep {
  id: string; label: string;
  status: "queued" | "running" | "completed" | "failed" | "blocked" | "returned" | "skipped";
  staff_id: string | null; staff_name: string | null; backend: string | null;
  company_name: string | null; attempt: number; return_reason: string | null;
  stale?: boolean;
  evidence_missing?: boolean;
  output: { revision: number; content: string; sha256: string; created_at: number } | null;
  output_history?: Array<{ revision: number; content: string; sha256: string; created_at: number }>;
  error: string | null;
}
export interface DeliverableWorkflowRun {
  id: string; swarm_id: string; template_id: string;
  status: "running" | "completed" | "failed" | "blocked";
  revision: number; draft_revision: number; request_id: string; started_at: number; ended_at: number | null;
  error: string | null; steps: DeliverableWorkflowRunStep[];
}
export interface DeliverableWorkflowSeat {
  id: string;
  name: string;
  company_name: string;
  backend: string;
  capability: string;
  model?: string | null;
  effort?: string | null;
  vendor_family?: string | null;
}
export interface DeliverableWorkflowProjectTemplate {
  id: string; name: string;
  config: { version: 1; template_id: DeliverableWorkflowConfig["template_id"]; name: string; acceptance: string[]; steps: DeliverableWorkflowConfig["steps"] };
}
export interface DeliverableWorkflowData {
  draft: DeliverableWorkflowConfig; revision: number;
  templates: DeliverableWorkflowProjectTemplate[];
  run: DeliverableWorkflowRun | null; seats: DeliverableWorkflowSeat[];
  route?: WorkflowRouteSummary;
}
export interface DeliverableWorkflowViewOptions {
  privateMaterials?: Record<string,StepMaterialDraft>;
  data: DeliverableWorkflowData | null; open: boolean; loading: boolean; busy: boolean;
  dirty: boolean; readOnly: boolean; error: string | null; pendingAssignees: Record<string, string>;
  pendingReturnReason: string; showRerun: boolean;
  selectedStepId: string | null; contextOpen: boolean;
  route?: WorkflowRouteSummary;
}

export type TeamWorkflowPresetId = WorkflowRouteId;

export interface TeamWorkflowDefaultsData {
  team_id: string;
  workflow_id: TeamWorkflowPresetId;
  draft: DeliverableWorkflowConfig | null;
  revision: number;
  enabled: boolean;
  seats: DeliverableWorkflowSeat[];
}

export interface TeamWorkflowDefaultsViewOptions {
  teams: TeamSummary[];
  teamId: string | null;
  workflowId: TeamWorkflowPresetId;
  data: TeamWorkflowDefaultsData | null;
  loading: boolean;
  busy: boolean;
  dirty: boolean;
  error: string | null;
  selectedStepId: string | null;
}

const labels: Record<string, [string, string]> = {
  analysis_research: ["分析调研", "Research"],
  business_decision: ["业务决策", "Business decision"],
  article_writing: ["文章写作（预览）", "Article writing (preview)"],
  short_video_plan: ["短视频策划（预览）", "Short-video plan (preview)"],
  running: ["进行中", "Running"], completed: ["已完成", "Completed"],
  failed: ["失败", "Failed"], blocked: ["受阻", "Blocked"],
  queued: ["待处理", "Queued"], returned: ["已退回", "Returned"], skipped: ["已跳过", "Skipped"],
  decision_brief: ["界定决策问题", "Frame the decision"],
  evidence_scan: ["整理业务证据", "Collect business evidence"],
  research_scope: ["明确问题与证据范围", "Frame the question and evidence scope"],
  research_report: ["形成结论与依据", "Report findings and evidence"],
  independent_research_review: ["独立核查（可选）", "Independent verification (optional)"],
  options_analysis: ["分析选项与成本", "Analyze options and costs"],
  market_estimate: ["估算市场规模", "Estimate market size"],
  independent_challenge: ["独立质疑关键假设", "Challenge key assumptions independently"],
  decision_memo: ["形成决策备忘录", "Prepare the decision memo"],
  outline: ["大纲与论据", "Outline and arguments"],
  draft: ["完成初稿", "Write the draft"],
  edit: ["编辑审稿", "Edit and review"],
  fact_check: ["核实事实", "Fact-check"],
  finalize: ["定稿", "Finalize"],
  hook: ["开场钩子", "Opening hook"],
  storyboard: ["结构化分镜", "Structured storyboard"],
  readiness_review: ["制作可行性检查", "Production readiness review"],
  scope: ["界定问题", "Frame the decision"],
  analysis: ["并行分析", "Parallel analysis"],
  challenge: ["独立质疑", "Independent challenge"],
  synthesis: ["综合建议", "Synthesis"],
  planning: ["大纲与论据", "Outline and arguments"],
  writing: ["成稿与编辑", "Draft and edit"],
  final: ["定稿", "Final"],
  research: ["只读调研", "Read-only research"],
  review: ["独立核查", "Independent verification"],
};
const labelFor = (value: string) => {
  const found = labels[value];
  return found ? tr(found[0], found[1]) : value.replaceAll("_", " ");
};
const stepLabelFor = (workflowId: string, stepId: string) =>
  workflowId === "analysis_research" && stepId === "evidence_scan"
    ? tr("收集可核实的证据", "Collect verifiable evidence")
    : labelFor(stepId);
export const TEAM_WORKFLOW_PRESETS: Array<{ id: TeamWorkflowPresetId; label: [string, string]; description: [string, string] }> = [
  { id: "reviewed_change", label: ["研发变更", "Code change"], description: ["隔离实现、测试、独立审校和提交 SHA 门禁。", "Isolated implementation, tests, independent review, and commit SHA gates."] },
  { id: "analysis_research", label: ["分析调研", "Research"], description: ["只读收集、分析、核对证据并整理结论。", "Read-only evidence gathering, analysis, verification, and findings."] },
  { id: "business_decision", label: ["业务决策", "Business decision"], description: ["分析调研变体：补充选项、关键假设、风险及待拍板事项。", "Research variant: options, key assumptions, risks, and decisions for the owner."] },
  { id: "article_writing", label: ["文章写作", "Article writing"], description: ["文章流程预览；不写用户原稿、不自动发布。", "Article workflow preview; no source overwrite or automatic publication."] },
  { id: "short_video_plan", label: ["短视频策划", "Short-video planning"], description: ["分镜策划预览；不生成视频或宣称视听审片完成。", "Storyboard preview; no video generation or false review claim."] },
];
const workflowPresetLabel = (id: TeamWorkflowPresetId): string => {
  const item = TEAM_WORKFLOW_PRESETS.find((entry) => entry.id === id);
  return item ? tr(...item.label) : labelFor(id);
};

export function renderWorkflowRouteSummary(route: WorkflowRouteSummary): string {
  const preset = TEAM_WORKFLOW_PRESETS.find((item) => item.id === route.workflow_id);
  const label = preset ? tr(...preset.label) : labelFor(route.workflow_id);
  const technical = route.workflow_id === "reviewed_change";
  const status = route.status === "failed" ? tr("未启动", "Not started")
    : route.status === "starting" ? tr("正在准备", "Preparing")
      : tr("已进入流程", "Workflow selected");
  return "<section class=\"dwf-route-summary\" aria-labelledby=\"dwf-route-title\"><div><span class=\"dwf-route-kicker\">" +
    tr("本次需求路由", "REQUEST ROUTE") + "</span><h3 id=\"dwf-route-title\">" + esc(label) + "</h3><span class=\"badge\">" +
    esc(status) + "</span></div><div><p><strong>" + tr("判断依据", "Why this workflow") + "</strong> " +
    esc(route.reason) + "</p><p><strong>" + tr("预期交付", "Expected deliverable") + "</strong> " +
    esc(route.deliverable) + "</p>" +
    (route.error ? "<p class=\"status-risk\" role=\"alert\">" + esc(route.error) + "</p>" : "") +
    (technical ? "<p class=\"muted\">" + tr("本次使用既有技术协作席位图、隔离工作树和独立 SHA 审校；不在交付工作流中重复编辑研发团队。", "Uses the existing technical seats, isolated worktree, and independent SHA review; configure technical seats in Team Architecture.") +
      "</p><button type=\"button\" data-action=\"set-flow-section\" data-section=\"graph\" class=\"btn dwf-secondary-action\">" +
      tr("查看技术协作席位图", "View technical collaboration") + "</button>" : "") +
    (route.next_workflow_id ? "<p class=\"muted\">" + tr("后续流程：", "Next workflow: ") +
      esc(workflowPresetLabel(route.next_workflow_id)) + "</p>" : "") +
    "</div></section>";
}
function assignedSeat(seats: readonly DeliverableWorkflowSeat[], staffId: string | null | undefined) {
  return staffId ? seats.find((seat) => seat.id === staffId) ?? null : null;
}

function seatsForStep(
  seats: readonly DeliverableWorkflowSeat[],
  spec: BuiltinDeliverableStep,
  steps: readonly DeliverableWorkflowConfig["steps"][number][],
  metadata: readonly { id: string; independent_vendor_from?: string[] }[],
): DeliverableWorkflowSeat[] {
  const related = new Set<string>();
  for (const step of metadata) {
    if (step.id === spec.id) {
      for (const other of step.independent_vendor_from ?? []) related.add(other);
    } else if (step.independent_vendor_from?.includes(spec.id)) {
      related.add(step.id);
    }
  }
  const assignedVendors = new Set(
    steps.filter((step) => related.has(step.id))
      .map((step) => assignedSeat(seats, step.staff_id)?.vendor_family)
      .filter((vendor): vendor is string => Boolean(vendor)),
  );
  return seats.filter(seat => supportsDeliverableStepCapability(spec, seat.capability) &&
    (!seat.vendor_family || !assignedVendors.has(seat.vendor_family)));
}

const stepGuides: Record<string, { inputZh: string; inputEn: string; outputZh: string; outputEn: string }> = {
  research_scope: { inputZh: "用户的问题、预期交付、给定材料和可访问范围。", inputEn: "The user's question, expected deliverable, supplied material, and accessible evidence boundary.", outputZh: "重述的研究问题、只读证据范围、关键未知项。", outputEn: "A restated question, read-only evidence boundary, and key unknowns." },
  research_report: { inputZh: "问题范围、已核实的证据及来源、矛盾信息和未知项。", inputEn: "Question scope, verified evidence and sources, conflicting information, and unknowns.", outputZh: "结论及其证据、来源、局限、信心程度和建议下一步。", outputEn: "Conclusions and their evidence, sources, limitations, confidence, and recommended next steps." },
  independent_research_review: { inputZh: "同一版调研报告及其来源。", inputEn: "The exact research report revision and its cited sources.", outputZh: "支持或质疑核心结论的证据、遗漏主张和应保留的局限。", outputEn: "Evidence supporting or challenging key conclusions, unsupported claims, and limitations to retain." },
  decision_brief: { inputZh: "业务问题、决策人、约束和所给材料。", inputEn: "Business question, decision owner, constraints, and supplied material.", outputZh: "明确的待决问题、选项、约束及未知项。", outputEn: "A framed decision, available options, constraints, and unknowns." },
  evidence_scan: { inputZh: "问题界定及用户提供的业务材料。", inputEn: "Decision frame and supplied business material.", outputZh: "可追溯的事实、明确标注的假设和缺失证据。", outputEn: "Traceable facts, labeled assumptions, and missing evidence." },
  options_analysis: { inputZh: "已界定的选项、预算边界和可用证据。", inputEn: "Framed options, budget boundaries, and available evidence.", outputZh: "选项比较、成本输入与逐项说明的假设。", outputEn: "Option comparison, cost inputs, and explicit assumptions." },
  market_estimate: { inputZh: "引用所给市场规模、转化率、定价和产能数据；数据不足时明确说明无法估算。", inputEn: "Use supplied and cited market size, conversion, pricing, and capacity data; disclose when a defensible estimate is not possible.", outputZh: "给出带来源、假设、置信度和待补证据的范围估算。", outputEn: "A bounded estimate with sources, assumptions, confidence, and evidence needed to improve it." },
  independent_challenge: { inputZh: "证据整理和选项分析的结果。", inputEn: "Evidence scan and option analysis.", outputZh: "反证、可逆性、主要风险及会改变建议的条件。", outputEn: "Counterevidence, reversibility, key risks, and conditions that would change the recommendation." },
  decision_memo: { inputZh: "问题界定、分析结果和独立质疑。", inputEn: "Decision frame, analysis, and independent challenge.", outputZh: "建议、未决证据和需要业务方拍板的事项。", outputEn: "Recommendation, unresolved evidence, and decisions for the business owner." },
  outline: { inputZh: "文章目标、读者和来源材料。", inputEn: "Article goal, audience, and source materials.", outputZh: "大纲、论点和待核事实清单。", outputEn: "Outline, arguments, and claims needing verification." },
  draft: { inputZh: "经确认的大纲和来源材料。", inputEn: "Approved outline and source material.", outputZh: "完整初稿与事实来源标注。", outputEn: "Complete draft with claim sources." },
  edit: { inputZh: "同一版本的完整初稿。", inputEn: "A single revision of the full draft.", outputZh: "带位置的修改意见及逐条通过条件。", outputEn: "Located edit notes and per-item acceptance conditions." },
  fact_check: { inputZh: "同一版本的文章和引用来源。", inputEn: "The exact article revision and cited sources.", outputZh: "已核实事实、来源及无法证实的主张。", outputEn: "Verified claims, sources, and claims that could not be substantiated." },
  finalize: { inputZh: "完成编辑和事实核查的稿件版本。", inputEn: "Edited and fact-checked article revision.", outputZh: "定稿及仍需披露的争议项。", outputEn: "Final copy and remaining disputed claims." },
  hook: { inputZh: "视频目标、目标读者和可用材料。", inputEn: "Video goal, audience, and available material.", outputZh: "前 3 秒钩子及其依据。", outputEn: "Opening hook for the first three seconds and its rationale." },
  storyboard: { inputZh: "确认的主题钩子、时长和素材限制。", inputEn: "Approved hook, runtime, and material constraints.", outputZh: "逐镜时长、口播、画面、字幕、声音和素材需求。", outputEn: "Per-shot timing, narration, visuals, captions, sound, and material needs." },
  readiness_review: { inputZh: "完整分镜脚本及素材清单。", inputEn: "Full storyboard and material list.", outputZh: "时长、语速、素材可得性和待解决制作缺口。", outputEn: "Runtime, speaking pace, material availability, and unresolved production gaps." },
};
function stepGuideFor(workflowId: string, stepId: string) {
  if (workflowId === "analysis_research" && stepId === "evidence_scan") {
    return {
      inputZh: "研究问题、给定材料和获准访问的工作区证据。",
      inputEn: "Research question, supplied material, and authorized workspace evidence.",
      outputZh: "带来源标记的事实、矛盾证据、假设和缺口。",
      outputEn: "Source-labeled facts, conflicting evidence, assumptions, and gaps.",
    };
  }
  return stepGuides[stepId];
}

const boundaryFor = (templateId: string) => {
  if (templateId === "article_writing") return tr(
    "当前是流程预览，不会写入、覆盖或发布文章。",
    "This is a workflow preview; it will not write, overwrite, or publish an article.",
  );
  if (templateId === "short_video_plan") return tr(
    "当前只预览策划流程，不会生成视频或宣称已完成视听审片。",
    "This previews the planning workflow only; it will not generate video or claim audiovisual review.",
  );
  return tr(
    "交付为决策建议，不代表业务批准；不会自动承诺预算、付款或对外发布。",
    "The deliverable is a recommendation, not business approval. It will not commit budget, make payments, or publish externally.",
  );
};

export function deliverableWorkflowValidationMessages(data: DeliverableWorkflowData | null): string[] {
  return data ? validateDeliverableWorkflowConfig(data.draft) : [];
}

function renderTaskExecutionView(data: DeliverableWorkflowData, options: DeliverableWorkflowViewOptions): string {
  const draft = data.draft;
  const meta = BUILTIN_DELIVERABLE_WORKFLOWS.find((item) => item.id === draft.template_id);
  if (!meta) return "<p class=\"status-risk\">" + tr("未知工作流模板。", "Unknown workflow template.") + "</p>";
  const editable = !options.readOnly && !options.busy;
  const validation = deliverableWorkflowValidationMessages(data);
  const steps = new Map((data.run?.steps ?? []).map((step) => [step.id, step]));
  const selectedId = options.selectedStepId ?? draft.steps.find((step) => step.enabled)?.id ?? meta.steps[0]?.id;
  const rail = meta.phases.map((phase) => {
    const buttons = meta.steps.filter((step) => step.phase === phase.id).map((spec) => {
      const cfg = draft.steps.find((step) => step.id === spec.id);
      const runStep = steps.get(spec.id);
      const eligibleSeats = seatsForStep(data.seats, spec, draft.steps, meta.steps);
      const seat = cfg?.staff_id ? eligibleSeats.find((item) => item.id === cfg.staff_id) : null;
      const status = runStep ? labelFor(runStep.status) : !cfg?.enabled ? tr("已跳过", "Skipped") :
        seat?.name ?? (cfg?.staff_id ? tr("席位不可用", "Seat unavailable") : tr("按岗位匹配", "Matched by role"));
      return "<button type=\"button\" class=\"dwf-step-card\" data-action=\"dwf-select-step\" data-step-id=\"" +
        esc(spec.id) + "\" aria-current=\"" + (spec.id === selectedId ? "step" : "false") + "\"><strong>" +
        esc(stepLabelFor(draft.template_id, spec.id)) + "</strong><small>" + esc(status) + "</small></button>";
    }).join("");
    return "<section class=\"dwf-phase\"><h3 class=\"dwf-phase-title\">" + esc(labelFor(phase.id)) +
      "<small>" + (phase.mode === "parallel" ? tr("并行", "Parallel") : tr("顺序", "Sequence")) +
      "</small></h3><div class=\"dwf-phase-steps\">" + buttons + "</div></section>";
  }).join("");
  const spec = meta.steps.find((step) => step.id === selectedId);
  const config = draft.steps.find((step) => step.id === selectedId);
  const runStep = selectedId ? steps.get(selectedId) : undefined;
  const canActOnRun = Boolean(
    editable &&
    data.run &&
    data.run.draft_revision === data.revision &&
    !options.dirty
  );
  let detail = "";
  if (spec && config) {
    const guide = stepGuideFor(draft.template_id, spec.id);
    const input = spec.input ? [spec.input, spec.input] : guide ? [guide.inputZh, guide.inputEn] : null;
    const output = spec.output ? [spec.output, spec.output] : guide ? [guide.outputZh, guide.outputEn] : null;
    const eligibleSeats = seatsForStep(data.seats, spec, draft.steps, meta.steps);
    const currentStaffId = runStep?.staff_id ?? config.staff_id;
    const seat = assignedSeat(eligibleSeats, currentStaffId);
    const outputs = runStep?.output_history?.length ? runStep.output_history : runStep?.output ? [runStep.output] : [];
    detail = "<section class=\"dwf-config-view\"><header><h3>" + esc(stepLabelFor(draft.template_id, spec.id)) + "</h3><span>" +
      (runStep ? esc(labelFor(runStep.status)) : config.enabled ? tr("待开始", "Ready") : tr("已跳过", "Skipped")) +
      "</span></header>" +
      (input ? "<p class=\"dwf-step-input\"><strong>" + tr("输入：", "Input: ") + "</strong>" + esc(tr(input[0]!, input[1]!)) + "</p>" : "") +
      (output ? "<p class=\"dwf-step-output\"><strong>" + tr("交付：", "Output: ") + "</strong>" + esc(tr(output[0]!, output[1]!)) + "</p>" : "") +
      "<p>" + tr(runStep ? "本次负责人：" : "默认负责人：", runStep ? "Run assignee: " : "Default assignee: ") + esc(seat?.name ??
        (currentStaffId ? tr("指定席位不可用：", "Unavailable seat: ") + currentStaffId : tr("按岗位匹配", "Matched by role"))) +
      (seat ? " · " + esc(seat.company_name) + " (" + esc(seat.backend) + ")" : "") + "</p>" +
      (runStep && data.run ? "<p class=\"dwf-preview-note\">" +
        tr("此运行固定使用任务草案 r", "This run is pinned to task draft r") + esc(data.run.draft_revision) +
        tr("；当前草案为 r", "; the current draft is r") + esc(data.revision) +
        (options.dirty ? tr("（有尚未保存的编辑）", " (with unsaved edits)") : "") + "。</p>" : "") +
      (runStep?.stale ? "<p class=\"dwf-preview-note\">" + tr("此步骤结果基于旧输入，需要重新核对。", "This step used older input and needs review.") + "</p>" : "") +
      (runStep?.return_reason ? "<p class=\"status-risk\">" + esc(runStep.return_reason) + "</p>" : "") +
      (runStep?.error ? "<p class=\"status-risk\">" + esc(runStep.error) + "</p>" : "") +
      outputs.map((item) => "<details class=\"dwf-output\"><summary>" + tr("交付版本 ", "Deliverable revision ") +
        esc(item.revision) + " · SHA-256 <code>" + esc(item.sha256.slice(0, 12)) + "…</code></summary><pre>" +
        esc(item.content) + "</pre></details>").join("");
    if (editable && !runStep && config.enabled && (draft.template_id === "analysis_research" || draft.template_id === "business_decision")) {
      detail += renderStepMaterialEditor(spec.id, options.privateMaterials?.[spec.id] ?? {}, getLanguage() === "en");
    }
    if (runStep && ["queued", "failed", "blocked"].includes(runStep.status) && canActOnRun) {
      const runAssignments = data.run?.steps.map((step) => ({
        id: step.id,
        enabled: step.status !== "skipped",
        staff_id: step.staff_id,
        acceptance: [],
      })) ?? draft.steps;
      const validRunSeats = seatsForStep(data.seats, spec, runAssignments, meta.steps);
      const currentSeat = options.pendingAssignees[spec.id] ?? runStep.staff_id ?? "";
      detail += "<label>" + tr("临时调整本次负责人", "Change this run's assignee") +
        "<select data-dwf-run-assignee=\"" + esc(spec.id) + "\"><option value=\"\">" + tr("按岗位匹配", "Match by role") +
        "</option>" + (runStep.staff_id && !validRunSeats.some((item) => item.id === runStep.staff_id)
          ? "<option value=\"" + esc(runStep.staff_id) + "\" selected>" +
            tr("当前固定席位不可用：", "Current assigned seat unavailable: ") + esc(runStep.staff_id) + "</option>" : "") +
        validRunSeats.map((item) => "<option value=\"" + esc(item.id) + "\" " +
          (item.id === currentSeat ? "selected" : "") + ">" + esc(item.name) + " · " + esc(item.company_name) +
          " (" + esc(item.backend) + ")</option>").join("") + "</select></label><button type=\"button\" data-action=\"dwf-reassign\" data-step-id=\"" +
        esc(spec.id) + "\" class=\"btn dwf-secondary-action\">" + tr("更换本次负责人", "Reassign this run") + "</button>";
      if (validRunSeats.length === 0) {
        detail += "<p class=\"muted\">" + tr("当前步骤没有符合能力要求的可用只读成员。", "No eligible strict-readonly seats are available for this step.") + "</p>";
      }
    }
    if (runStep && ["completed", "failed", "blocked"].includes(runStep.status) && canActOnRun) {
      detail += "<label class=\"dwf-return-reason\">" + tr("退回 / 重试原因", "Return / retry reason") +
        "<textarea id=\"dwf-return-reason\" data-dwf-return-reason rows=\"2\">" + esc(options.pendingReturnReason) +
        "</textarea></label><button type=\"button\" data-action=\"dwf-return\" data-step-id=\"" + esc(spec.id) +
        "\" class=\"btn dwf-secondary-action\" " + (!options.pendingReturnReason.trim() ? "disabled" : "") + ">" +
        (runStep.status === "completed" ? tr("退回并重跑本步骤及后续步骤", "Return and rerun this and downstream steps") :
          tr("说明原因并明确重试", "Explain and explicitly retry")) + "</button>";
    }
    if (runStep?.status === "running") {
      detail += "<p class=\"dwf-preview-note\">" + tr("步骤正在执行，不能退回或重派；请等待本轮结束。", "This step is running and cannot be returned or reassigned. Wait for it to finish.") + "</p>";
    }
    detail += "</section>";
  }
  const context = options.contextOpen ? "<section class=\"dwf-context-view\"><label>" +
    tr("本次目标", "Task objective") + "<textarea id=\"dwf-field-objective\" data-dwf-field=\"objective\" rows=\"3\" " +
    (!editable ? "disabled" : "") + ">" + esc(draft.objective) + "</textarea></label><label>" +
    tr("面向谁", "Audience") + "<input id=\"dwf-field-audience\" data-dwf-field=\"audience\" value=\"" +
    esc(draft.audience) + "\" " + (!editable ? "disabled" : "") + "></label><fieldset class=\"dwf-materials\"><legend>" +
    tr("本次材料", "Materials for this task") + "</legend>" + draft.materials.map((item, index) =>
      "<div class=\"dwf-material\"><input id=\"dwf-material-label-" + index + "\" data-dwf-material-label=\"" +
      index + "\" aria-label=\"" + tr("材料名称", "Material label") + "\" value=\"" + esc(item.label) +
      "\" " + (!editable ? "disabled" : "") + "><textarea id=\"dwf-material-content-" + index +
      "\" data-dwf-material-content=\"" + index + "\" aria-label=\"" + tr("材料内容", "Material content") +
      "\" rows=\"3\" " + (!editable ? "disabled" : "") + ">" + esc(item.content) + "</textarea>" +
      (editable ? "<button type=\"button\" data-action=\"dwf-remove-material\" data-index=\"" + index +
        "\" class=\"btn btn-sm\">" + tr("移除材料", "Remove material") + "</button>" : "") + "</div>",
    ).join("") + (editable ? "<button type=\"button\" data-action=\"dwf-add-material\" class=\"btn btn-sm\">" +
      tr("添加材料", "Add material") + "</button>" : "") + "</fieldset><label>" +
    tr("本次验收标准（每行一项）", "Task acceptance (one per line)") +
    "<textarea id=\"dwf-acceptance\" data-dwf-acceptance rows=\"3\" " + (!editable ? "disabled" : "") + ">" +
    esc(draft.acceptance.join("\n")) + "</textarea></label>" +
    (validation.length ? "<ul class=\"dwf-validation\">" + validation.map((item) => "<li>" + esc(item) + "</li>").join("") + "</ul>" : "") +
    "</section>" : "";
  return "<div class=\"dwf-editor\"><section class=\"dwf-overview\"><header class=\"dwf-task-meta\"><label>" +
    tr("本次任务", "This task") + "<input id=\"dwf-field-title\" data-dwf-field=\"title\" value=\"" +
    esc(draft.title) + "\" maxlength=\"160\" " + (!editable ? "disabled" : "") + "></label><strong class=\"dwf-template-label\">" +
    esc(labelFor(meta.id)) + "</strong></header><p class=\"dwf-description\">" + esc(meta.description) + "</p>" +
    (draft.objective ? "<p class=\"dwf-objective-preview\">" + esc(draft.objective) + "</p>" :
      "<p class=\"dwf-objective-empty\">" + tr("补充本次目标与材料。", "Add this task's objective and materials.") + "</p>") +
    "<p class=\"dwf-boundary\">" + boundaryFor(meta.id) + "</p></section><div class=\"dwf-step-rail\">" + rail + "</div>" +
    detail + "<div class=\"dwf-toolbar\"><button type=\"button\" data-action=\"dwf-context-toggle\" aria-expanded=\"" +
    options.contextOpen + "\" class=\"btn dwf-secondary-action\">" +
    (options.contextOpen ? tr("收起本次材料", "Hide task materials") : tr("编辑本次目标与材料", "Edit task objective and materials")) +
    "</button><button type=\"button\" data-action=\"dwf-go-team-architecture\" class=\"btn dwf-secondary-action\">" +
    tr("前往团队架构默认流程", "Open team workflow defaults") + "</button>" +
    (editable ? "<button type=\"button\" data-action=\"dwf-save\" class=\"btn dwf-secondary-action\" " +
      (options.busy || !options.dirty ? "disabled" : "") + ">" + tr("保存本次草案", "Save task draft") +
      (options.dirty ? " · *" : "") + " · r" + esc(data.revision) + "</button>" +
      (meta.mode === "executable" && (!data.run || data.run.status !== "running") ?
        "<button type=\"button\" data-action=\"" + (options.showRerun && data.run ? "dwf-rerun" : "dwf-start") +
        "\" class=\"btn btn-primary dwf-primary-action\" " +
        (validation.length || options.busy || options.dirty ? "disabled" : "") + ">" +
        (options.showRerun && data.run ? tr("启动新一轮", "Start new run")
          : meta.id === "analysis_research" ? tr("开始分析调研", "Start research") : tr("开始业务决策", "Start business decision")) + "</button>" : "") :
      "<span>" + tr("历史任务只读", "Historical task is read-only") + "</span>") +
    "</div>" + context + "</div>";
}

export function renderDeliverableWorkflowPanel(options: DeliverableWorkflowViewOptions): string {
  const data = options.data;
  const technicalRoute = options.route?.workflow_id === "reviewed_change";
  return `<section class="panel-card dwf-panel" aria-labelledby="dwf-title">
    <div class="section-head"><div><h2 id="dwf-title">${tr("本次交付流程", "This deliverable")}</h2><p class="muted">${tr("查看本次任务的步骤、负责人和交付结果。", "Review this task's steps, owners, and deliverables.")}</p></div>
      ${!options.open ? `<button type="button" data-action="dwf-open" class="btn btn-primary">${data?.run ? tr("查看本次任务", "View this task") : tr("查看本次路由", "View request route")}</button>` : `<button type="button" data-action="dwf-close" class="btn">${tr("收起", "Close")}</button>`}
      ${!options.open ? `<button type="button" data-action="dwf-go-team-architecture" class="btn dwf-secondary-action">${tr("团队默认流程", "Team defaults")}</button>` : ""}
    </div>
    ${options.route ? renderWorkflowRouteSummary(options.route) : ""}
    ${options.loading ? `<p>${tr("正在读取流程配置…", "Loading workflow configuration…")}</p>` : ""}
    ${options.error ? `<p class="status-risk" role="alert">${esc(options.error)}</p>` : ""}
    ${options.error && !options.readOnly ? `<button type="button" data-action="dwf-reload" class="btn">${options.dirty ? tr("丢弃本地编辑并重新加载", "Discard local edits and reload") : tr("重新加载", "Reload")}</button>` : ""}
    ${data?.run && !technicalRoute ? renderRunSummary(data, options.dirty) : ""}
    ${options.open && data && !technicalRoute && options.route?.status !== "failed" ? renderTaskExecutionView(data, options) : ""}
    ${options.open && !data && !options.loading && !options.route ? `<p class="muted">${tr("未能载入流程配置，请重试。", "Workflow configuration is unavailable. Try again.")}</p>` : ""}
    ${technicalRoute ? `<p class="muted">${tr("研发变更继续使用技术协作的席位、隔离工作树、测试与 SHA 独立审校门禁。", "Code changes use the existing technical seats, isolated worktree, tests, and independent SHA review.")}</p><button type="button" data-action="set-flow-section" data-section="graph" class="btn dwf-secondary-action">${tr("打开技术协作工作图", "Open technical collaboration")}</button>` : ""}
  </section>`;
}

export function renderTeamWorkflowDefaultsPanel(options: TeamWorkflowDefaultsViewOptions): string {
  const team = options.teams.find((item) => item.team.id === options.teamId)?.team ?? null;
  const data = options.data?.team_id === options.teamId && options.data.workflow_id === options.workflowId ? options.data : null;
  const draft = data?.draft ?? null;
  const meta = draft ? BUILTIN_DELIVERABLE_WORKFLOWS.find((item) => item.id === draft.template_id) : null;
  const teamSelect = "<label>" + tr("团队", "Team") + "<select data-team-workflow-team " +
    (options.busy || !options.teams.length ? "disabled" : "") + "><option value=\"\">" +
    tr("选择团队…", "Choose a team…") + "</option>" + options.teams.map((item) =>
      "<option value=\"" + esc(item.team.id) + "\" " + (item.team.id === options.teamId ? "selected" : "") + ">" +
      esc(item.team.name) + "</option>",
    ).join("") + "</select></label>";
  if (!options.teams.length) {
    return "<section class=\"dwf-team-defaults\"><header><h2>" + tr("团队通用工作流", "Team workflows") +
      "</h2></header><div class=\"dwf-team-empty\"><p>" +
      tr("当前还没有可配置的团队。请先在会话中启动或关联一个团队，再回来为该团队设置默认流程。", "There are no teams to configure yet. Start or attach a team in a chat, then return to set its workflow defaults.") +
      "</p></div></section>";
  }
  if (!team) {
    return "<section class=\"dwf-team-defaults\"><header><h2>" + tr("团队通用工作流", "Team workflows") +
      "</h2>" + teamSelect + "</header><p>" + tr("选择团队后分别启用和设置可复用流程。", "Choose a team, then enable and configure reusable workflows.") + "</p></section>";
  }
  if (options.loading && !data) {
    return "<section class=\"dwf-team-defaults\"><header><h2>" + esc(team.name) + "</h2>" + teamSelect + presetSelect(options.workflowId, options.busy) +
      "</header><p>" + tr("正在读取团队默认流程…", "Loading team workflow defaults…") + "</p></section>";
  }
  if (!data) {
    return "<section class=\"dwf-team-defaults\"><header><h2>" + esc(team.name) + "</h2>" + teamSelect + presetSelect(options.workflowId, options.busy) +
      "</header>" + (options.error ? "<p class=\"status-risk\" role=\"alert\">" + esc(options.error) +
        "</p><button type=\"button\" data-action=\"team-dwf-reload\" class=\"btn dwf-secondary-action\">" +
        tr("重新尝试读取团队默认", "Retry loading team defaults") + "</button>" : "") + "</section>";
  }
  const currentPreset = TEAM_WORKFLOW_PRESETS.find((item) => item.id === options.workflowId)!;
  const presetControls = "<div class=\"dwf-template-strip\"><strong>" + esc(team.name) + "</strong>" +
    presetSelect(options.workflowId, options.busy) +
    "<label class=\"dwf-preset-enabled\"><input type=\"checkbox\" data-team-dwf-preset-enabled " +
    (data.enabled ? "checked" : "") + (options.busy ? " disabled" : "") + ">" +
    tr("允许按此流程自动接单", "Allow automatic routing to this workflow") + "</label></div>";
  const save = "<div class=\"dwf-toolbar\"><button type=\"button\" data-action=\"team-dwf-save\" class=\"btn btn-primary dwf-primary-action\" " +
    (options.busy || !options.dirty ? "disabled" : "") + ">" +
    tr("保存本流程设置", "Save workflow preset") + (options.dirty ? " · *" : "") +
    " · r" + esc(data.revision) + "</button></div>";
  if (!draft || !meta) {
    return "<section class=\"dwf-team-defaults\"><header class=\"dwf-team-defaults-head\"><div><h2>" +
      tr("团队默认工作流", "Team workflow presets") + "</h2><p class=\"muted\">" +
      tr("同一团队可启用多套流程；系统按本次需求选择，不把一套默认误用于所有任务。", "Enable multiple workflows for one team; routing selects one per request.") +
      "</p></div>" + teamSelect + "</header>" + (options.error ? "<p class=\"status-risk\" role=\"alert\">" + esc(options.error) + "</p>" : "") +
      presetControls + "<section class=\"dwf-technical-preset\"><h3>" + esc(tr(...currentPreset.label)) + "</h3><p>" +
      esc(tr(currentPreset.description[0], currentPreset.description[1])) + "</p><p class=\"muted\">" +
      tr("人员和正式审校规则沿用上方「技术协作」配置，不在此处另存一份。", "Seats and formal review rules stay in Technical Collaboration; this preset does not duplicate them.") +
      "</p></section>" + save + "</section>";
  }
  const selectedId = meta.steps.some((step) => step.id === options.selectedStepId)
    ? options.selectedStepId : draft.steps.find((step) => step.enabled)?.id ?? meta.steps[0]?.id ?? null;
  const rail = meta.phases.map((phase) => {
    const buttons = meta.steps.filter((step) => step.phase === phase.id).map((spec) => {
      const config = draft.steps.find((step) => step.id === spec.id);
      const eligibleSeats = seatsForStep(data.seats, spec, draft.steps, meta.steps);
      const seat = config?.staff_id ? eligibleSeats.find((item) => item.id === config.staff_id) : null;
      return "<button type=\"button\" class=\"dwf-step-card\" data-action=\"team-dwf-select-step\" data-step-id=\"" +
        esc(spec.id) + "\" aria-current=\"" + (selectedId === spec.id ? "step" : "false") + "\"><strong>" +
        esc(stepLabelFor(draft.template_id, spec.id)) + "</strong><small>" +
        esc(config?.enabled ? seat?.name ?? (config.staff_id ? tr("席位不可用", "Seat unavailable") : tr("按岗位匹配", "Match by role")) :
          tr("已跳过", "Skipped")) + "</small></button>";
    }).join("");
    return "<section class=\"dwf-phase\"><h3 class=\"dwf-phase-title\">" + esc(labelFor(phase.id)) +
      "<small>" + (phase.mode === "parallel" ? tr("并行", "Parallel") : tr("顺序", "Sequence")) +
      "</small></h3><div class=\"dwf-phase-steps\">" + buttons + "</div></section>";
  }).join("");
  const spec = meta.steps.find((step) => step.id === selectedId);
  const config = draft.steps.find((step) => step.id === selectedId);
  let detail = "";
  if (spec && config) {
    const guide = stepGuideFor(draft.template_id, spec.id);
    const input = spec.input ? [spec.input, spec.input] : guide ? [guide.inputZh, guide.inputEn] : null;
    const output = spec.output ? [spec.output, spec.output] : guide ? [guide.outputZh, guide.outputEn] : null;
    const eligibleSeats = seatsForStep(data.seats, spec, draft.steps, meta.steps);
    const selectedSeat = assignedSeat(eligibleSeats, config.staff_id);
    const seats = eligibleSeats.map((seat) => "<option value=\"" + esc(seat.id) + "\" " +
      (config.staff_id === seat.id ? "selected" : "") + ">" + esc(seat.name) + " · " +
      esc(seat.company_name) + " (" + esc(seat.backend) + ")</option>").join("");
    detail = "<section class=\"dwf-config-view\"><header><h3>" + esc(stepLabelFor(draft.template_id, spec.id)) +
      "</h3><span>" + (spec.required ? tr("必选", "Required") : tr("可选", "Optional")) +
      "</span></header>" +
      (input ? "<p><strong>" + tr("输入：", "Input: ") + "</strong>" + esc(tr(input[0]!, input[1]!)) + "</p>" : "") +
      (output ? "<p><strong>" + tr("交付：", "Output: ") + "</strong>" + esc(tr(output[0]!, output[1]!)) + "</p>" : "") +
      (!spec.required ? "<label class=\"dwf-toggle\"><input type=\"checkbox\" data-team-dwf-enabled=\"" +
        esc(spec.id) + "\" " + (config.enabled ? "checked" : "") + (options.busy ? " disabled" : "") + ">" +
        tr("将此步骤加入默认流程", "Include this optional step") + "</label>" : "<p>" +
        tr("必选步骤不可关闭。", "Required steps cannot be disabled.") + "</p>") +
      "<label>" + tr("默认负责人（按岗位匹配，或指定团队席位）", "Default assignee (match by role or lock a team seat)") +
      "<select data-team-dwf-staff=\"" + esc(spec.id) + "\" " +
      (options.busy || !config.enabled ? "disabled" : "") + ">" +
      (config.staff_id && !selectedSeat ? "<option value=\"" + esc(config.staff_id) + "\" selected>" +
        tr("指定席位不可用：", "Assigned seat unavailable: ") + esc(config.staff_id) + "</option>" : "") +
      "<option value=\"\" " + (!config.staff_id ? "selected" : "") + ">" + tr("按岗位自动匹配", "Match by capability") +
      "</option>" + seats + "</select></label>" +
      (eligibleSeats.length === 0 ? "<p class=\"muted\">" +
        tr("当前步骤没有符合能力要求的可用只读成员。", "No eligible strict-readonly seats are available for this step.") +
        "</p>" : "") +
      (spec.independent_vendor_from?.length ? "<p class=\"dwf-vendor-gate\">" +
        tr("厂商需与以下步骤不同：", "Vendor must differ from: ") +
        spec.independent_vendor_from.map(labelFor).map(esc).join(", ") + "</p>" : "") +
      "<details><summary>" + tr("固定验收门禁", "Fixed acceptance gates") + "</summary><ul>" +
      spec.mandatory_checks.map((check) => "<li>" + esc(check) + "</li>").join("") + "</ul></details>" +
      "<p class=\"muted\">" + tr("内置门禁不可移除。", "Built-in gates cannot be removed.") + "</p>" +
      "<label>" + tr("团队默认验收补充（每行一项）", "Additional team acceptance (one per line)") +
      "<textarea data-team-dwf-acceptance=\"" + esc(spec.id) + "\" rows=\"2\" " +
      (options.busy ? "disabled" : "") + ">" + esc(config.acceptance.join("\n")) + "</textarea></label></section>";
  }
  const overallAcceptance = "<details class=\"dwf-overall-acceptance\"><summary>" + tr("团队通用验收", "Team acceptance checks") + "</summary><label>" +
    tr("团队整体验收标准（每行一项）", "Overall team acceptance (one per line)") +
    "<textarea data-team-dwf-overall-acceptance rows=\"3\" " + (options.busy ? "disabled" : "") + ">" +
    esc(draft.acceptance.join("\n")) + "</textarea></label></details>";
  const reload = options.error
    ? "<button type=\"button\" data-action=\"team-dwf-reload\" class=\"btn dwf-secondary-action\">" +
      tr("重新载入团队当前默认（丢弃未保存编辑）", "Reload current team defaults (discard unsaved edits)") + "</button>"
    : "";
  return "<section class=\"dwf-team-defaults\"><header class=\"dwf-team-defaults-head\"><div><h2>" +
    tr("团队工作流预置", "Team workflow presets") + "</h2><p class=\"muted\">" +
    tr("同一团队可启用多套流程；按本次需求路由。每套配置独立保存，不携带本次材料。", "A team can enable multiple workflows; routing chooses per request. Presets save independently and never contain task materials.") +
    "</p></div>" + teamSelect + "</header>" +
    (options.error ? "<p class=\"status-risk\" role=\"alert\">" + esc(options.error) + "</p>" + reload : "") +
    presetControls + "<p class=\"dwf-preset-description\">" + esc(tr(currentPreset.description[0], currentPreset.description[1])) +
    "</p><div class=\"dwf-step-rail\">" + rail + "</div>" + detail + overallAcceptance + save + "</section>";
}

function presetSelect(selected: TeamWorkflowPresetId, disabled: boolean): string {
  return "<label>" + tr("预置流程", "Workflow preset") + "<select data-team-workflow-preset " +
    (disabled ? "disabled" : "") + ">" + TEAM_WORKFLOW_PRESETS.map((item) =>
      "<option value=\"" + esc(item.id) + "\" " + (item.id === selected ? "selected" : "") + ">" +
      esc(tr(...item.label)) + "</option>",
    ).join("") + "</select></label>";
}

function renderRunSummary(data: DeliverableWorkflowData, dirty = false): string {
  const run = data.run;
  if (!run) return "";
  const completed = run.steps.filter((step) => step.status === "completed").length;
  const total = run.steps.filter((step) => step.status !== "skipped").length;
  const oldDraft = run.draft_revision !== data.revision || dirty;
  return `<div class="dwf-run-summary" role="status"><strong>${tr("最近一次运行", "Latest run")}</strong> · ${esc(labelFor(run.status))} · ${esc(completed)}/${esc(total)} ${tr("步骤完成", "steps complete")}<p>${tr("结果绑定任务草案 r", "Results are pinned to task draft r")}${esc(run.draft_revision)} · ${tr("当前草案 r", "current draft r")}${esc(data.revision)}${dirty ? tr(" · 另有未保存修改", " · There are unsaved edits") : ""}${oldDraft ? tr(" · 不是当前草案的运行结果", " · These are not results for the current draft") : ""}</p>${run.error ? `<p class="status-risk">${esc(run.error)}</p>` : ""}</div>`;
}
