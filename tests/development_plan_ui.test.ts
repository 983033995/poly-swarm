import assert from "node:assert/strict";
import { it } from "node:test";
import {
  applyDevelopmentSuggestion, developmentPlanBlockers, newDevelopmentPlan, refreshDevelopmentDraftControls, renderDevelopmentPlan, type DevelopmentPlanOptions,
} from "../src/ui/development_plan.js";
import { renderWorkflowAttention } from "../src/ui/workflow_attention.js";
import { getPreferences, hydratePreferences } from "../src/ui/i18n.js";

const candidate = "a".repeat(40);
const options: DevelopmentPlanOptions = {
  draft: null, staff: [], loading: false, busy: false, dirty: false,
  readOnly: false, error: null, requestId: "fixture", evidence: "Ran the integration suite for this exact candidate.",
  receipt: {
    state: "running", run_id: "fixture", candidate_sha: candidate, target_branch: "main", base_sha: "b".repeat(40),
    verified: false, tasks: [], integration_reviews: [
      { id: "required", staff_id: "reviewer", scope: "End-to-end behavior", required: true, state: "waiting" },
    ],
  },
};

function actionButton(html: string, action: string) {
  return html.match(new RegExp(`<button[^>]*data-action="${action}"[^>]*>`))?.[0];
}

it("keeps draft text fields mounted and invalidates the previous start permission while typing", () => {
  const draft = newDevelopmentPlan("Title", "Goal", ["Check"]);
  const task = draft.tasks[0]!;
  Object.assign(task, { title: "<API>", objective: "Deliver", paths: ["api/"] });
  const html = renderDevelopmentPlan({ ...options, draft, receipt: null });
  const errors = { innerHTML: "", hidden: false };
  const suggest = { disabled: true }, preview = { disabled: false }, start = { disabled: false };
  const dependency = { value: task.id, textContent: "" };
  let stale = true;
  const nodes: Record<string, object> = {
    ".dev-plan-validation": errors, ".section-head .badge": {}, "[data-dev-plan-hint]": {},
    ".dev-plan-preview-result": { remove: () => { stale = false; } },
    '[data-action="dev-plan-suggest"]': suggest, '[data-action="dev-plan-preview"]': preview,
    '[data-action="dev-plan-start"]': start,
  };
  const panel = {
    set innerHTML(_: string) { assert.fail("must not remount the editor"); },
    querySelector: (s: string) => nodes[s],
    querySelectorAll: (s: string) => s.endsWith(" option") ? [dependency] : [],
  } as unknown as HTMLElement;
  assert.match(html, /dev-plan-validation[^>]*hidden/);
  assert.match(html, /data-dev-plan-hint/);
  refreshDevelopmentDraftControls(panel, draft);
  assert.deepEqual([stale, errors.hidden, suggest.disabled, preview.disabled, start.disabled], [false, true, false, true, true]);
  assert.equal(dependency.textContent, task.title);
  task.author_staff_id = "writer";
  task.reviews[0]!.staff_id = "reviewer";
  refreshDevelopmentDraftControls(panel, draft);
  assert.equal(preview.disabled, false);
  task.inputs_json = "{";
  refreshDevelopmentDraftControls(panel, draft);
  assert.deepEqual([errors.hidden, suggest.disabled, preview.disabled, start.disabled], [false, true, true, true]);
  assert.match(errors.innerHTML, /JSON/);
});

it("fills vacant seats by ID, preserving private inputs and requiring a new preview", () => {
  const draft = newDevelopmentPlan("Title", "Goal", ["Check"]);
  const task = draft.tasks[0]!;
  Object.assign(task, { title: "API", objective: "Deliver", paths: ["api/"], inputs_json: '{"required_files":["local.ts"]}' });
  const pinned = task.reviews[0]!;
  pinned.staff_id = "reviewer";
  pinned.materials = { files: "reviewer-only.ts" };
  task.reviews.push({ id: "optional", staff_id: "", required: false, scope: "Compatibility" });
  draft.tasks.push({ ...task, id: "other", paths: ["docs/"], reviews: [], author_staff_id: "second" });
  const review = { id: "new", staff_id: "critic", scope: "Check", required: true, state: "waiting" };
  const proposed = { state: "suggested", tasks: [
    { id: "other", title: "Docs", author_staff_id: "second", state: "waiting", reviews: [review] },
    { id: task.id, title: "API", author_staff_id: "first", state: "waiting", reviews: [
      { ...review, id: "optional", required: false }, { ...pinned, inputs_json: "poison", state: "waiting" },
    ] },
  ], integration_reviews: [{ ...review, id: "integration" }] };
  assert.deepEqual(developmentPlanBlockers(draft, true), []);
  assert.ok(developmentPlanBlockers(draft).length > 0);
  const filled = applyDevelopmentSuggestion(draft, proposed);
  assert.deepEqual(filled.tasks.map(t => t.author_staff_id), ["first", "second"]);
  assert.equal(filled.tasks[0]!.inputs_json, task.inputs_json);
  assert.deepEqual(filled.tasks[0]!.reviews[0], pinned);
  assert.deepEqual(filled.tasks[0]!.reviews.map(r => r.staff_id), ["reviewer", "critic"]);
  assert.equal(filled.integration_reviews[0]!.id, "integration");
  assert.doesNotMatch(JSON.stringify(filled), /poison/);
  assert.deepEqual(developmentPlanBlockers(filled), []);
  assert.equal(task.author_staff_id, "");
  const html = renderDevelopmentPlan({ ...options, draft: filled, receipt: proposed, previewId: "obsolete" });
  assert.match(html, /已补齐草案，请检查后预览/);
  assert.ok(actionButton(html, "dev-plan-start")?.includes("disabled"));
  assert.match(html, /本项审核不执行命令/);
  assert.doesNotMatch(html, /data-dev-plan-material-step="review:[^"]+" data-dev-plan-material-field="personalSearch"/);
  filled.integration_reviews[0]!.inputs_json = '{"requires":["workspace_shell"]}';
  assert.match(developmentPlanBlockers(filled, true).join(""), /不能要求本人执行/);
  proposed.tasks[0]!.author_staff_id = "other-employee";
  assert.throws(() => applyDevelopmentSuggestion(draft, proposed), /不匹配/);
});

it("restricts review actions by evidence state and presents the pinned byte count", () => {
  const review = { ...options.receipt!.integration_reviews![0]!, state: "blocked", sha: candidate, patch_bytes: 27256 };
  const html = (block_reason: string) => renderDevelopmentPlan({ ...options, receipt: {
    ...options.receipt!, integration_reviews: [{ ...review, block_reason }],
  } });
  assert.match(html("patch_too_large"), /完整差异（字节）: 27256/);
  for (const reason of ["empty_patch", "patch_too_large"]) assert.doesNotMatch(html(reason), /dev-plan-advance-review|review-replacement/);
  assert.match(html("evidence_missing"), /由原审核员续审此 SHA/);
  assert.doesNotMatch(html("evidence_missing"), /review-replacement/);
});

it("lists only current actionable work, without reproducing approval payloads or offering a bypass", () => {
  const approval = { swarm_id: "wave", worker_name: "writer", turn_id: "turn", status: "pending", action_kind: "<read>", preview: "sensitive" };
  const snap = { swarm: { id: "wave", status: "active" }, workers: [{ name: "writer", latest_turn: { id: "turn", status: "running" } }],
    pending_approvals: [approval, { ...approval, turn_id: "stale" }, { ...approval, swarm_id: "another" }],
    team_task: { stage: "revising", reason: "changes_requested" },
  } as unknown as Parameters<typeof renderWorkflowAttention>[0];
  const plan = { ...options.receipt!, swarm_id: "wave", pending_actions: [
    { owner: "reviewer" as const, next: "resume_review" as const, review_id: "<review>", sha: candidate, attempt: 1, trigger: 82 },
  ] };
  const step = { status: "blocked", label: "<research>", attempt: 2 };
  const business = { swarm_id: "wave", status: "blocked", revision: 4, steps: [step, { ...step, label: "Proof", evidence_missing: true },
    { ...step, stale: true, label: "obsolete" }] } as unknown as NonNullable<Parameters<typeof renderWorkflowAttention>[2]>;
  const html = renderWorkflowAttention(snap, plan, business);
  for (const text of ["本次待处理", "&lt;read&gt;", "审校员", "&lt;review&gt;", "#82", candidate, "第 2 次", "业务问题", "缺材料", "查看工位"]) assert.ok(html.includes(text), text);
  assert.equal(html.split("权限审批").length, 2);
  assert.doesNotMatch(html, /<read>|<research>|<review>|sensitive|obsolete|stale|changes_requested|研发交付|allow-once/);
  assert.equal(renderWorkflowAttention({ ...snap, pending_approvals: [] }, { ...plan, swarm_id: "old" }, { ...business, swarm_id: "old" }), "");
  assert.equal(renderWorkflowAttention({ ...snap, swarm: { ...snap.swarm!, status: "done" } }, plan, business), "");
});

it("explains the first batch and the planned agents without implying any worker started", () => {
  const task = { id: "a", title: "API <v2>", state: "waiting", author_staff_id: "writer", workspace_mode: "branch",
    reviews: [{ id: "r", staff_id: "critic", required: true, scope: "API", state: "waiting" }] };
  const preview: DevelopmentPlanOptions = { ...options, draft: newDevelopmentPlan(), receipt: {
    state: "ready", preview_id: "preview", preview_seats: [
      { staff_id: "writer", backend: "codex", model: "model-<beta>", effort: "high" },
      { staff_id: "critic", backend: "grok", model: "critic-v1", effort: null },
      { staff_id: "final", backend: "agy", model: null, effort: null },
    ],
    agent_contracts: [{ staff_id: "writer", protocol: "headless_cli", supports_resume: true, approval_bridge: false,
      readonly_tier: null, commit_qualified: { new: true, resumed: false } }],
    tasks: [
      { ...task, initial_dispatch: { kind: "first_batch" } },
      { ...task, id: "b", title: "UI", depends_on: ["a"], initial_dispatch: { kind: "dependencies" } },
      { ...task, id: "c", title: "Docs", initial_dispatch: { kind: "author_busy", task_id: "a" } },
      { ...task, id: "d", title: "Other", initial_dispatch: { kind: "author_limit", limit: 3 } },
    ],
    integration_reviews: [{ ...task.reviews[0]!, staff_id: "final" }],
  } };
  const html = renderDevelopmentPlan(preview);
  for (const text of ["4 项中预计首批可派 1 项", "等待前置集成：API &lt;v2&gt;", "与「API &lt;v2&gt;」共用执行人", "本轮最多 3 位执行人",
    "codex · model-&lt;beta&gt; · high", "grok · critic-v1", "agy · 默认模型", "branch", "尚未启动"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /<beta>|<v2>|验收通过，待确认合入/);
  assert.match(html, /headless_cli · 可续接 · 无协议内审批 · 仅新建有提交资格/);
  assert.equal(actionButton(html, "dev-plan-confirm"), undefined);
  const prefs = getPreferences();
  try {
    hydratePreferences({ ...prefs, language: "en" });
    assert.match(renderDevelopmentPlan(preview), /First batch/);
  } finally { hydratePreferences(prefs); }
  const legacy = renderDevelopmentPlan({ ...preview, receipt: { state: "ready", tasks: [task] } });
  assert.match(legacy, /分工预览已通过/);
  assert.doesNotMatch(legacy, /首批可派|undefined|默认模型|验收通过，待确认合入/);
});

it("distinguishes a shared executor's queue from parallel slots and prerequisite waits", () => {
  const first = { id: "first", title: "<first>", author_staff_id: "writer", state: "running", reviews: [] };
  const second = { ...first, id: "second", title: "Second", state: "waiting" };
  const render = (depends_on: string[]) => renderDevelopmentPlan({ ...options, receipt: {
    state: "running", run_id: "run", tasks: [first, { ...second, depends_on }],
  } });
  assert.match(render([]), /与「&lt;first&gt;」共用执行人，需排队/);
  assert.doesNotMatch(render(["first"]), /共用执行人|<first>/);
  assert.match(render(["first"]), /等待前置任务: &lt;first&gt;/);
});

it("only enables candidate verification and confirmation at their respective review gates", () => {
  const before = renderDevelopmentPlan(options);
  assert.match(before, /<textarea id="dev-plan-evidence"[^>]*disabled/);
  const earlyVerification = actionButton(before, "dev-plan-verify");
  assert.ok(!earlyVerification || earlyVerification.includes("disabled"));
  assert.equal(actionButton(before, "dev-plan-confirm"), undefined);
  const rejected = { ...options.receipt!, integration_reviews: [
    { ...options.receipt!.integration_reviews![0]!, state: "failed" },
  ] };
  const afterRejection = renderDevelopmentPlan({ ...options, receipt: rejected });
  assert.equal(actionButton(afterRejection, "dev-plan-advance-review"), undefined);
  assert.equal(actionButton(afterRejection, "dev-plan-confirm"), undefined);

  const receipt = { ...options.receipt!, integration_reviews: [
    { ...options.receipt!.integration_reviews![0]!, state: "passed" },
  ] };
  const afterReview = renderDevelopmentPlan({ ...options, receipt });
  assert.ok(actionButton(afterReview, "dev-plan-verify"));
  assert.ok(!actionButton(afterReview, "dev-plan-verify")?.includes("disabled"));
  assert.equal(actionButton(afterReview, "dev-plan-confirm"), undefined);
  const awaiting = renderDevelopmentPlan({ ...options, receipt: { ...receipt,
    pending_actions: [{ next: "verify", owner: "user", sha: candidate }],
  } });
  assert.equal(awaiting.match(/>待人工验收</g)?.length, 2);
  assert.doesNotMatch(awaiting, /执行中|继续调度已就绪任务|<textarea id="dev-plan-evidence"[^>]*disabled/);

  const ready = { ...receipt, state: "ready", verified: true };
  const afterVerification = renderDevelopmentPlan({ ...options, receipt: ready });
  assert.match(afterVerification, /验收通过，待确认合入/);
  assert.ok(actionButton(afterVerification, "dev-plan-confirm"));
  assert.ok(!actionButton(afterVerification, "dev-plan-confirm")?.includes("disabled"));
  assert.match(afterVerification, new RegExp(candidate));
  const historical = actionButton(renderDevelopmentPlan({ ...options, receipt: ready, readOnly: true }), "dev-plan-confirm");
  assert.ok(!historical || historical.includes("disabled"));
  for (const [cleanup, hint] of [["clean", /隔离工位已清理/], ["pending_manual", /检查保留的工位/],
    ["finish_required", /结束波次/]] as const) {
    const done = renderDevelopmentPlan({ ...options, receipt: { ...ready, state: "merged", cleanup } });
    assert.match(done, /合入目标分支/);
    assert.match(done, hint);
    assert.equal(actionButton(done, "dev-plan-confirm"), undefined);
  }
  const merged = { ...ready, state: "merged", swarm_id: "fixture", cleanup: "pending_manual" };
  const afterGc = (id: string) => renderDevelopmentPlan({ ...options, receipt: merged,
    wave: { id, status: "done", gc_status: "clean" } });
  assert.match(afterGc("fixture"), /隔离工位已清理/);
  assert.doesNotMatch(afterGc("fixture"), /检查保留的工位/);
  assert.match(afterGc("other"), /检查保留的工位/);
});
