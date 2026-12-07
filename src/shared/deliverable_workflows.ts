export type DeliverableWorkflowId =
  | "analysis_research"
  | "business_decision"
  | "article_writing"
  | "short_video_plan";

export type DeliverableStepCapability = "research" | "architect" | "author" | "verifier" | "fanout";
export type DeliverableWorkflowMode = "executable" | "preview_only";

export interface BuiltinDeliverableStep {
  id: string;
  label: string;
  phase: string;
  capability: DeliverableStepCapability;
  eligible_capabilities?: DeliverableStepCapability[];
  required: boolean;
  default_enabled?: boolean;
  input?: string;
  output?: string;
  independent_vendor_from?: string[];
  mandatory_checks: string[];
}

export function supportsDeliverableStepCapability(
  step: Pick<BuiltinDeliverableStep, "capability" | "eligible_capabilities">,
  capability: string,
): boolean {
  return step.eligible_capabilities
    ? step.eligible_capabilities.some(eligible => eligible === capability)
    : capability === step.capability || capability === "fanout";
}

export interface BuiltinDeliverableWorkflow {
  id: DeliverableWorkflowId;
  label: string;
  description: string;
  mode: DeliverableWorkflowMode;
  phases: Array<{ id: string; label: string; mode: "pipeline" | "parallel" }>;
  steps: BuiltinDeliverableStep[];
  mandatory_checks: string[];
}

export interface DeliverableMaterial {
  label: string;
  content: string;
}

export interface DeliverableStepConfig {
  id: string;
  enabled: boolean;
  staff_id: string | null;
  acceptance: string[];
}

/** Per-task state. Sensitive task content is deliberately separate from project templates. */
export interface DeliverableWorkflowConfig {
  version: 1;
  template_id: DeliverableWorkflowId;
  title: string;
  objective: string;
  audience: string;
  materials: DeliverableMaterial[];
  acceptance: string[];
  steps: DeliverableStepConfig[];
}

/** Reusable project configuration. It cannot contain a task objective, audience, or materials. */
export interface ProjectDeliverableWorkflowTemplate {
  version: 1;
  template_id: DeliverableWorkflowId;
  name: string;
  acceptance: string[];
  steps: DeliverableStepConfig[];
}

const requiredChecks = {
  noInventedEvidence: "Distinguish supplied facts, assumptions, and missing evidence; do not invent data or sources.",
  noBusinessApproval: "Present a recommendation separately from a decision; do not imply that the business owner approved it.",
  preserveSources: "Keep material claims traceable to the supplied input or identify what still needs verification.",
  bindReviewToRevision: "Tie review findings to the exact submitted revision; an earlier approval cannot approve a changed revision.",
  doNotOverwriteSource: "Never overwrite the user's source material; make a distinct deliverable copy.",
  noFalseMediaReview: "Do not claim audiovisual review or final-video approval without inspecting the exact playable media.",
} as const;

export const BUILTIN_DELIVERABLE_WORKFLOWS: readonly BuiltinDeliverableWorkflow[] = [
  {
    id: "analysis_research",
    label: "分析调研",
    description: "针对一个问题收集和整理可核实的证据，给出结论、来源、局限与建议的下一步；轻量任务可由一名只读席完成。",
    mode: "executable",
    phases: [
      { id: "scope", label: "明确问题", mode: "pipeline" },
      { id: "research", label: "只读调研", mode: "pipeline" },
      { id: "synthesis", label: "结论与依据", mode: "pipeline" },
      { id: "review", label: "独立核查", mode: "pipeline" },
    ],
    steps: [
      {
        id: "research_scope",
        label: "明确问题与证据范围",
        phase: "scope",
        capability: "research",
        eligible_capabilities: ["research", "architect", "fanout"],
        required: true,
        mandatory_checks: [
          "Restate the question and expected deliverable. Define a read-only evidence boundary and list important unknowns.",
          requiredChecks.noInventedEvidence,
        ],
      },
      {
        id: "evidence_scan",
        label: "收集可核实的证据",
        phase: "research",
        capability: "research",
        eligible_capabilities: ["research", "architect", "fanout"],
        required: true,
        mandatory_checks: [
          "Use only accessible user-supplied material and permitted workspace evidence. Preserve source labels or paths and separate facts from assumptions.",
          requiredChecks.noInventedEvidence,
        ],
      },
      {
        id: "research_report",
        label: "形成结论与依据",
        phase: "synthesis",
        capability: "research",
        eligible_capabilities: ["research", "architect", "fanout"],
        required: true,
        input: "Question framing, accessible evidence, and the user-supplied materials.",
        output: "A structured report with conclusions, evidence and sources, limitations, and recommended next steps.",
        mandatory_checks: [
          "Answer the stated question. Distinguish evidence-backed conclusions, uncertainty, and recommended next steps.",
          requiredChecks.preserveSources,
          requiredChecks.noInventedEvidence,
        ],
      },
      {
        id: "independent_research_review",
        label: "独立核查（可选）",
        phase: "review",
        capability: "verifier",
        required: false,
        default_enabled: false,
        independent_vendor_from: ["research_report"],
        mandatory_checks: [
          "Check the report's strongest conclusion against its cited sources, identify unsupported claims, and preserve genuine limitations.",
          requiredChecks.noInventedEvidence,
          requiredChecks.bindReviewToRevision,
        ],
      },
    ],
    mandatory_checks: [
      requiredChecks.noInventedEvidence,
      requiredChecks.preserveSources,
    ],
  },
  {
    id: "business_decision",
    label: "业务决策",
    description: "整理决策边界、并行分析选项与证据、独立质疑关键假设，再形成决策备忘录。",
    mode: "executable",
    phases: [
      { id: "scope", label: "界定问题", mode: "pipeline" },
      { id: "analysis", label: "并行分析", mode: "parallel" },
      { id: "challenge", label: "独立质疑", mode: "pipeline" },
      { id: "synthesis", label: "综合建议", mode: "pipeline" },
    ],
    steps: [
      {
        id: "decision_brief",
        label: "界定决策问题",
        phase: "scope",
        capability: "architect",
        required: true,
        mandatory_checks: [
          "State the decision to be made, available options, constraints, and decision owner; identify unknowns instead of guessing.",
          requiredChecks.noInventedEvidence,
        ],
      },
      {
        id: "evidence_scan",
        label: "整理业务证据",
        phase: "analysis",
        capability: "research",
        required: true,
        mandatory_checks: [
          "Separate sourced observations, assumptions, and missing evidence; preserve source references.",
          requiredChecks.noInventedEvidence,
        ],
      },
      {
        id: "options_analysis",
        label: "分析选项与成本",
        phase: "analysis",
        capability: "architect",
        required: true,
        mandatory_checks: [
          "Compare options against the stated constraints; show calculation inputs and assumptions explicitly.",
          requiredChecks.noInventedEvidence,
        ],
      },
      {
        id: "market_estimate",
        label: "估算市场规模（可选）",
        phase: "analysis",
        capability: "research",
        required: false,
        default_enabled: false,
        input: "Use supplied and cited market size, conversion, pricing, and capacity data. If these inputs are absent, report that a defensible estimate cannot be made.",
        output: "A bounded estimate with each numeric source and assumption, confidence, and the specific evidence needed to improve it.",
        mandatory_checks: [
          "Do not invent market size, conversion, price, or capacity figures. If required evidence is absent, mark the estimate blocked and specify what evidence to collect.",
          requiredChecks.noInventedEvidence,
        ],
      },
      {
        id: "independent_challenge",
        label: "独立质疑关键假设",
        phase: "challenge",
        capability: "verifier",
        required: true,
        independent_vendor_from: ["evidence_scan", "options_analysis"],
        mandatory_checks: [
          "Challenge the strongest case, identify counterevidence, reversibility, and a condition that would change the recommendation.",
          requiredChecks.noInventedEvidence,
        ],
      },
      {
        id: "decision_memo",
        label: "形成决策备忘录",
        phase: "synthesis",
        capability: "architect",
        required: true,
        mandatory_checks: [
          "Separate recommendation, unresolved evidence, and the business owner's decision.",
          requiredChecks.noBusinessApproval,
          "If evidence is insufficient, give a small validation experiment with an owner, budget boundary, success signal, and stop condition.",
        ],
      },
    ],
    mandatory_checks: [requiredChecks.noInventedEvidence, requiredChecks.noBusinessApproval],
  },
  {
    id: "article_writing",
    label: "文章写作",
    description: "形成面向指定读者的文章，并按具体稿件版本核查与返修。",
    mode: "preview_only",
    phases: [
      { id: "planning", label: "大纲与论据", mode: "pipeline" },
      { id: "writing", label: "成稿与编辑", mode: "pipeline" },
      { id: "final", label: "定稿", mode: "pipeline" },
    ],
    steps: [
      { id: "outline", label: "制定大纲与论据清单", phase: "planning", capability: "architect", required: true, mandatory_checks: [requiredChecks.preserveSources] },
      { id: "draft", label: "撰写初稿", phase: "writing", capability: "author", required: true, mandatory_checks: [requiredChecks.preserveSources, requiredChecks.doNotOverwriteSource] },
      { id: "edit", label: "独立编辑", phase: "writing", capability: "verifier", required: true, mandatory_checks: [requiredChecks.bindReviewToRevision] },
      { id: "fact_check", label: "核查事实", phase: "writing", capability: "research", required: false, mandatory_checks: [requiredChecks.preserveSources, requiredChecks.bindReviewToRevision] },
      { id: "finalize", label: "定稿并回应审阅", phase: "final", capability: "author", required: true, mandatory_checks: [requiredChecks.bindReviewToRevision, requiredChecks.doNotOverwriteSource] },
    ],
    mandatory_checks: [requiredChecks.preserveSources, requiredChecks.bindReviewToRevision, requiredChecks.doNotOverwriteSource],
  },
  {
    id: "short_video_plan",
    label: "短视频策划",
    description: "交付可制作的口播稿、分镜表和素材缺口，不代表已生成或审看成片。",
    mode: "preview_only",
    phases: [
      { id: "concept", label: "选题与钩子", mode: "pipeline" },
      { id: "storyboard", label: "脚本与分镜", mode: "pipeline" },
      { id: "review", label: "策划检查", mode: "pipeline" },
    ],
    steps: [
      { id: "hook", label: "明确受众和开场钩子", phase: "concept", capability: "architect", required: true, mandatory_checks: ["Tie the hook to the supplied material and intended audience."] },
      { id: "storyboard", label: "编写口播稿与分镜", phase: "storyboard", capability: "author", required: true, mandatory_checks: ["Provide a duration for every shot, including narration, visuals, captions, sound, and required assets."] },
      { id: "readiness_review", label: "检查时长和素材可得性", phase: "review", capability: "verifier", required: true, mandatory_checks: ["Check total duration, speaking pace, and whether required people, actions, and assets are available."] },
    ],
    mandatory_checks: [requiredChecks.noFalseMediaReview],
  },
] as const;

const workflowById = new Map(BUILTIN_DELIVERABLE_WORKFLOWS.map((workflow) => [workflow.id, workflow]));
export function getBuiltinDeliverableWorkflow(templateId: DeliverableWorkflowId): BuiltinDeliverableWorkflow {
  return workflowById.get(templateId)!;
}
export const DELIVERABLE_STAFF_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const MAX_TEXT = 20_000;
const MAX_MATERIALS = 30;
const MAX_CHECKS = 30;
const MAX_TOTAL_MATERIAL_CHARS = 180_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) throw new TypeError(`${label} contains unsupported field '${unknown}'.`);
}

function readText(value: unknown, label: string, max = MAX_TEXT): string {
  if (typeof value !== "string" || value.length > max) {
    throw new TypeError(`${label} must be a string of at most ${max} characters.`);
  }
  return value;
}

function readChecks(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_CHECKS) {
    throw new TypeError(`${label} must be an array of at most ${MAX_CHECKS} strings.`);
  }
  return value.map((item, index) => readText(item, `${label}[${index}]`, 2_000));
}

function defaultStepConfigs(templateId: DeliverableWorkflowId): DeliverableStepConfig[] {
  const workflow = workflowById.get(templateId)!;
  return workflow.steps.map((step) => ({
    id: step.id,
    enabled: step.default_enabled ?? true,
    staff_id: null,
    acceptance: [],
  }));
}

export function createBuiltinWorkflowDraft(
  templateId: DeliverableWorkflowId,
  title = "",
): DeliverableWorkflowConfig {
  if (!workflowById.has(templateId)) throw new TypeError(`Unknown workflow template '${String(templateId)}'.`);
  return {
    version: 1,
    template_id: templateId,
    title,
    objective: "",
    audience: "",
    materials: [],
    acceptance: [],
    steps: defaultStepConfigs(templateId),
  };
}

/**
 * Parses a structurally safe, possibly incomplete task draft. It deliberately does not
 * enforce launch requirements; use validateDeliverableWorkflowConfig before execution.
 */
export function parseDeliverableDraft(value: unknown): DeliverableWorkflowConfig {
  if (!isRecord(value)) throw new TypeError("Workflow draft must be an object.");
  assertOnlyKeys(value, ["version", "template_id", "title", "objective", "audience", "materials", "acceptance", "steps"], "Workflow draft");
  if (value.version !== undefined && value.version !== 1) throw new TypeError("Unsupported workflow draft version.");
  if (typeof value.template_id !== "string" || !workflowById.has(value.template_id as DeliverableWorkflowId)) {
    throw new TypeError("Workflow draft has an unknown template_id.");
  }
  const templateId = value.template_id as DeliverableWorkflowId;
  const base = createBuiltinWorkflowDraft(templateId);
  const materialsInput = value.materials ?? [];
  if (!Array.isArray(materialsInput) || materialsInput.length > MAX_MATERIALS) {
    throw new TypeError(`Workflow materials must contain at most ${MAX_MATERIALS} entries.`);
  }
  const materials = materialsInput.map((item, index): DeliverableMaterial => {
    if (!isRecord(item)) throw new TypeError(`materials[${index}] must be an object.`);
    assertOnlyKeys(item, ["label", "content"], `materials[${index}]`);
    return {
      label: readText(item.label ?? "", `materials[${index}].label`, 500),
      content: readText(item.content ?? "", `materials[${index}].content`, MAX_TOTAL_MATERIAL_CHARS),
    };
  });
  if (materials.reduce((total, item) => total + item.label.length + item.content.length, 0) > MAX_TOTAL_MATERIAL_CHARS) {
    throw new TypeError(`Combined workflow material must not exceed ${MAX_TOTAL_MATERIAL_CHARS} characters.`);
  }

  const stepOverrides = value.steps ?? [];
  if (!Array.isArray(stepOverrides)) throw new TypeError("Workflow steps must be an array.");
  const knownSteps = new Set(base.steps.map((step) => step.id));
  const stepOrder = new Map(base.steps.map((step, index) => [step.id, index]));
  const seenSteps = new Set<string>();
  const overrides = new Map<string, Partial<DeliverableStepConfig>>();
  let previousStepIndex = -1;
  for (const [index, rawStep] of stepOverrides.entries()) {
    if (!isRecord(rawStep)) throw new TypeError(`steps[${index}] must be an object.`);
    assertOnlyKeys(rawStep, ["id", "enabled", "staff_id", "acceptance"], `steps[${index}]`);
    if (typeof rawStep.id !== "string" || !knownSteps.has(rawStep.id)) {
      throw new TypeError(`steps[${index}] has an unknown step id.`);
    }
    if (seenSteps.has(rawStep.id)) throw new TypeError(`Duplicate workflow step '${rawStep.id}'.`);
    const currentStepIndex = stepOrder.get(rawStep.id)!;
    if (currentStepIndex <= previousStepIndex) {
      throw new TypeError("Workflow steps must follow the built-in template order.");
    }
    previousStepIndex = currentStepIndex;
    seenSteps.add(rawStep.id);
    if (rawStep.enabled !== undefined && typeof rawStep.enabled !== "boolean") {
      throw new TypeError(`steps[${index}].enabled must be boolean.`);
    }
    const staffId = rawStep.staff_id ?? null;
    if (staffId !== null && (typeof staffId !== "string" || !DELIVERABLE_STAFF_ID_PATTERN.test(staffId))) {
      throw new TypeError(`steps[${index}].staff_id is invalid.`);
    }
    overrides.set(rawStep.id, {
      enabled: rawStep.enabled as boolean | undefined,
      staff_id: staffId as string | null,
      acceptance: rawStep.acceptance === undefined ? undefined : readChecks(rawStep.acceptance, `steps[${index}].acceptance`),
    });
  }

  const steps = base.steps.map((step) => {
    const override = overrides.get(step.id);
    return {
      ...step,
      ...override,
      enabled: override?.enabled ?? step.enabled,
      staff_id: override?.staff_id ?? step.staff_id,
      acceptance: override?.acceptance ?? step.acceptance,
    };
  });
  const draft: DeliverableWorkflowConfig = {
    version: 1,
    template_id: templateId,
    title: readText(value.title ?? "", "title", 500),
    objective: readText(value.objective ?? "", "objective"),
    audience: readText(value.audience ?? "", "audience", 5_000),
    materials,
    acceptance: readChecks(value.acceptance ?? [], "acceptance"),
    steps,
  };
  if (new TextEncoder().encode(JSON.stringify(draft)).byteLength > 224 * 1024) {
    throw new TypeError("The combined draft exceeds 224 KiB. Use shorter source excerpts.");
  }
  return draft;
}

/** Returns launch blockers. Template-mandated checks are immutable and always applied separately. */
export function validateDeliverableWorkflowConfig(value: unknown): string[] {
  let draft: DeliverableWorkflowConfig;
  try {
    draft = parseDeliverableDraft(value);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const workflow = workflowById.get(draft.template_id)!;
  const errors: string[] = [];
  if (workflow.mode !== "executable") errors.push("This workflow is a preview only and cannot be launched yet.");
  if (!draft.title.trim()) errors.push("Add a task title.");
  if (!draft.objective.trim()) errors.push("Describe the decision or outcome this task should produce.");
  if (draft.acceptance.filter((item) => item.trim()).length === 0) errors.push("Add at least one task acceptance check.");
  for (const baseStep of workflow.steps) {
    const configured = draft.steps.find((step) => step.id === baseStep.id)!;
    if (baseStep.required && !configured.enabled) {
      errors.push(`Required step '${baseStep.id}' cannot be disabled.`);
    }
    if (configured.enabled) for (const check of baseStep.independent_vendor_from ?? []) {
      const other = draft.steps.find((step) => step.id === check);
      if (other?.enabled && configured.staff_id && other.staff_id && configured.staff_id === other.staff_id) {
        errors.push(`Step '${baseStep.id}' must use a different member from '${check}'.`);
      }
    }
  }
  return errors;
}

export function toProjectWorkflowTemplate(
  value: unknown,
  name: string,
): ProjectDeliverableWorkflowTemplate {
  const draft = parseDeliverableDraft(value);
  const cleanName = readText(name, "template name", 200).trim();
  if (!cleanName) throw new TypeError("Project template name is required.");
  return {
    version: 1,
    template_id: draft.template_id,
    name: cleanName,
    acceptance: draft.acceptance.filter((item) => item.trim()),
    steps: draft.steps.map((step) => ({
      id: step.id,
      enabled: step.enabled,
      staff_id: step.staff_id,
      acceptance: step.acceptance.filter((item) => item.trim()),
    })),
  };
}

export function instantiateProjectTemplate(
  value: unknown,
  title = "",
): DeliverableWorkflowConfig {
  if (!isRecord(value)) throw new TypeError("Project workflow template must be an object.");
  assertOnlyKeys(value, ["version", "template_id", "name", "acceptance", "steps"], "Project workflow template");
  if (value.version !== 1) throw new TypeError("Unsupported project workflow template version.");
  if (typeof value.template_id !== "string" || !workflowById.has(value.template_id as DeliverableWorkflowId)) {
    throw new TypeError("Project workflow template has an unknown template_id.");
  }
  readText(value.name, "project template name", 200);
  const base = createBuiltinWorkflowDraft(value.template_id as DeliverableWorkflowId, title);
  const draft = parseDeliverableDraft({
    ...base,
    acceptance: value.acceptance,
    steps: value.steps,
  });
  return { ...draft, title, objective: "", audience: "", materials: [] };
}
