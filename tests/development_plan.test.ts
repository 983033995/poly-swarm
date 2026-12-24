import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { it } from "node:test";
import type { AdapterRunInput, WorkerAdapter } from "../src/core/adapters/base.js";
import { AdapterRegistry } from "../src/core/adapters/registry.js";
import { MockAdapter } from "../src/core/adapters/mock.js";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { developmentPlanAction, developmentRunKey } from "../src/core/development_plan.js";
import { developmentCandidateRef } from "../src/core/development_git.js";
import { teamTaskRecoveryKey } from "../src/core/staff_scheduler.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { runGit } from "../src/core/worktree.js";
import type { BackendId } from "../src/shared/types.js";
import { createCommitCalibrationExecutor, makeTestCliBinary, qualifyTestAuthorCommit, type CommitCalibrationExecutor } from "./helpers/commit_qualification.js";

function fixtureTurn() {
  let complete!: (reply: { text: string; actualModel?: string }) => void;
  const result = new Promise<{ text: string; actualModel?: string }>(done => { complete = done; });
  return { result, release: (text: string, actualModel?: string) => complete({ text, actualModel }) };
}

class LocalRegistry extends AdapterRegistry {
  readonly mock = new MockAdapter();
  binaryPath?: string;
  calibration?: CommitCalibrationExecutor;
  readonly calls: Array<{
    id: BackendId; input: AdapterRunInput; release: (reply: string, actualModel?: string) => void;
  }> = [];
  override get(id: BackendId): WorkerAdapter {
    return {
      id,
      capabilities: this.mock.capabilities,
      buildCommand: input => this.mock.buildCommand(input),
      checkHealth: async (override) => ({ ...await this.mock.checkHealth(override), backend: id,
        ...(id === "codex" && (override?.command ?? this.binaryPath)
          ? { binary_path: override?.command ?? this.binaryPath, version: "Poly Swarm test CLI 1.0" }
          : {}) }),
      runTurn: async input => {
        if (id === "codex" && this.calibration && /\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)) {
          const calibration = this.calibration;
          const text = await calibration.execute(input);
          const mock = await this.mock.runTurn({ ...input, prompt: `[MOCK:${JSON.stringify({ text })}]` });
          return { ...mock, finalReply: text, sessionId: calibration.sessionId, actualModel: "gpt-6.2-sol" };
        }
        const pending = fixtureTurn();
        this.calls.push({ id, input, release: pending.release });
        const { text, actualModel } = await pending.result;
        const mock = await this.mock.runTurn({ ...input, prompt: `[MOCK:${JSON.stringify({ text })}]` });
        if (text === "[blocked] missing shell receipt") return { ...mock, ok: false, errorKind: "evidence_missing",
          errorMessage: "Required operations were not evidenced by a successful tool result: workspace_shell." };
        return { ...mock, finalReply: text, actualModel };
      },
    };
  }
}

async function qualifyAuthor(
  engine: PolySwarmEngine, registry: LocalRegistry, config: ReturnType<typeof loadPolySwarmConfig>,
  repo: string, swarmId: string, staffId: string,
) {
  const cliDir = path.join(repo, ".fixture-data", "calibration-cli");
  await fs.mkdir(cliDir, { recursive: true });
  const binaryPath = registry.binaryPath ?? makeTestCliBinary(cliDir);
  registry.binaryPath = binaryPath;
  config.backends.codex = { ...config.backends.codex, enabled: true, command: binaryPath };
  const fixture = createCommitCalibrationExecutor(`calibration-${staffId}`);
  registry.calibration = fixture;
  try {
    await qualifyTestAuthorCommit(engine, { swarmId, staffId, workspaceMode: "branch" });
    assert.deepEqual(fixture.observedSessionIds, [null, fixture.sessionId]);
  } finally {
    registry.calibration = undefined;
  }
}

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, message: string) {
  for (let i = 0; i < 800; i++) {
    const value = await fn();
    if (value) return value;
    await delay(15);
  }
  throw new Error(message);
}

let gitProofSequence = 0;
async function commitWorkerFile(input: AdapterRunInput, file: string, content: string): Promise<string> {
  await fs.writeFile(path.join(input.cwd, file), content);
  const addId = `development-plan-add-${++gitProofSequence}`;
  input.onEvent({ kind: "tool_call", title: "command_execution", content: `git add -- ${file}`, meta: { callId: addId } });
  await runGit(input.cwd, ["add", "--", file]);
  input.onEvent({ kind: "tool_result", title: "command_execution", content: "file staged", meta: { callId: addId, exitCode: 0 } });
  const commitId = `development-plan-commit-${++gitProofSequence}`;
  input.onEvent({ kind: "tool_call", title: "command_execution", content: "git commit -m 'Poly Swarm test author change'", meta: { callId: commitId } });
  await runGit(input.cwd, ["commit", "-m", "Poly Swarm test author change"]);
  input.onEvent({ kind: "tool_result", title: "command_execution", content: "commit completed", meta: { callId: commitId, exitCode: 0 } });
  return (await runGit(input.cwd, ["rev-parse", "HEAD"])).stdout.trim();
}

it("runs independent authors and review obligations concurrently and gates an exact candidate on every required approval", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poly-development-plan-"));
  const repo = await fs.realpath(dir);
  const db = new PolySwarmDB(path.join(repo, ".fixture-data"));
  const registry = new LocalRegistry();
  const config = loadPolySwarmConfig(path.join(repo, ".fixture-config.json"));
  config.maxConcurrency = 6;
  const engine = new PolySwarmEngine({ db, config, registry });
  const git = async (cwd: string, ...args: string[]) => (await runGit(cwd, args)).stdout.trim();
  const head = (cwd: string) => git(cwd, "rev-parse", "HEAD");
  try {
    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.name", "Poly Fixture");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await fs.writeFile(path.join(repo, ".gitignore"), ".fixture-data/\n.poly-swarm/\n");
    const authorExcerpt = "AUTHOR-PRIVATE-" + Math.random().toString(36).slice(2);
    const reviewerExcerpt = "REVIEWER-PRIVATE-" + Math.random().toString(36).slice(2);
    const integrationExcerpt = "INTEGRATION-PRIVATE-" + Math.random().toString(36).slice(2);
    await fs.writeFile(path.join(repo, "material.txt"), "Fixture source\n");
    await git(repo, "add", ".gitignore", "material.txt");
    await git(repo, "commit", "-m", "fixture");
    const base = await head(repo);
    for (const [backend, id, model, vendor, role] of [
      ["codex", "author-a", "gpt-6.2-sol", "openai", "author"],
      ["codex", "author-b", "gpt-6.2-sol", "openai", "author"],
      ["codex", "author-c", "gpt-6.2-sol", "openai", "author"],
      ["codex", "author-d", "gpt-6.2-sol", "openai", "author"],
      ["grok", "review-a", "grok-4.7", "xai", "verifier"],
      ["codebuddy", "review-b", "deepseek-v4.1-flash", "deepseek", "verifier"],
    ] as const) {
      const profileDir = path.join(repo, ".fixture-data", id);
      await fs.mkdir(profileDir);
      db.upsertCompany({ id, backend, name: id, default_model: model, vendor_family: vendor, profile_dir: profileDir });
      db.upsertBackendHealth(await registry.get(backend).checkHealth());
      engine.upsertStaffMember({ id, company_id: id, name: id, backend, model, role, capability: role });
    }
    const source = (text: string) => ({ repo: "plan-fixture", commit: base, path: "material.txt", first_line: 1, text });
    const review = (id: string, staff: string, inputs?: Record<string, unknown>) => ({ id, staff_id: staff, scope: "review the declared diff", required: true, ...(inputs ? { inputs } : {}) });
    const plan = {
      title: "Parallel delivery", goal: "Deliver isolated changes", acceptance: ["All three files present"],
      tasks: [
        { id: "first", title: "First", objective: "first task", paths: ["first.txt"], author_staff_id: "author-a", depends_on: [],
          inputs: { required_files: ["material.txt"], sources: [source(authorExcerpt)] },
          reviews: [review("first-functional", "review-a", { sources: [source(reviewerExcerpt)] }), review("first-compatibility", "review-b")] },
        { id: "second", title: "Second", objective: "second task", paths: ["second.txt"], author_staff_id: "author-b", depends_on: [], reviews: [review("second-review", "review-a")] },
        { id: "dependent", title: "Dependent", objective: "third task", paths: ["third.txt"], author_staff_id: "author-a", depends_on: ["first"], reviews: [review("third-review", "review-b")] },
      ],
      integration_reviews: [review("integration-review", "review-a", { sources: [source(integrationExcerpt)] })],
    };
    const call = (op: string, extras: Record<string, unknown> = {}) => developmentPlanAction(engine, {
      op, conversation_id: "fixture-conversation", repo_root: repo, ...extras,
    });
    await assert.rejects(call("preview", { plan }), /缺少当前仓库的真实 Git 提交资格/);
    await assert.rejects(call("suggest", { plan }), /Git 提交资格/);
    assert.equal(engine.db.getSessionBinding("fixture-conversation")?.active_swarm_id ?? null, null,
      "an unqualified preview creates no swarm or employee workers");
    const calibrationSwarm = await engine.createSwarm({ title: "Git commit qualification", repo_root: repo,
      conversation_id: "calibration-conversation" });
    await qualifyAuthor(engine, registry, config, repo, calibrationSwarm.id, "author-a");
    await qualifyAuthor(engine, registry, config, repo, calibrationSwarm.id, "author-b");
    const hasQualification = engine.hasGitCommitQualification.bind(engine);
    const open = { ...plan, tasks: plan.tasks.map((task, i) => ({ ...task,
      author_staff_id: i === 1 ? "author-b" : undefined, reviews: i === 0 ? task.reviews : undefined })), integration_reviews: [] };
    const suggested = await call("suggest", { plan: open });
    assert.ok("preview_seats" in suggested && !("preview_id" in suggested));
    assert.equal(suggested.state, "suggested");
    assert.deepEqual(suggested.tasks.slice(0, 2).map(t => t.author_staff_id), ["author-a", "author-b"]);
    assert.deepEqual(suggested.tasks[0]!.reviews.map(r => r.staff_id), ["review-a", "review-b"]);
    assert.equal(suggested.integration_reviews[0]?.required, true);
    assert.equal(suggested.review_policy.patch_limit_bytes, 24 * 1024);
    assert.equal(suggested.review_policy.trigger_limit_bytes, 28 * 1024);
    assert.equal(suggested.review_policy.commands_allowed, false);
    await assert.rejects(call("suggest", { plan: { ...open, tasks: [{ ...open.tasks[0], objective: "甲".repeat(2000),
      paths: Array.from({ length: 20 }, (_, i) => `file-${i}-${"中".repeat(200)}`) }], acceptance: Array(12).fill("验".repeat(500)) } }), /完整简报超过 28 KiB/);
    assert.ok(suggested.agent_contracts.find(c => c.staff_id === "author-a")?.commit_qualified?.resumed);
    assert.ok(suggested.agent_contracts.every(c => c.protocol === "headless_cli"));
    assert.ok(!JSON.stringify(suggested).includes("PRIVATE-") && !JSON.stringify(suggested).includes(repo));
    await assert.rejects(call("preview", { plan: open }));
    await assert.rejects(call("start", { plan: open, request_id: "no-preview" }));
    await assert.rejects(call("suggest", { plan: { ...plan, tasks: [{ ...plan.tasks[0], author_staff_id: "author-d" }] } }), /author-d.*未替换/);
    for (const op of ["preview", "suggest"]) {
      await assert.rejects(call(op, { plan: { ...plan, integration_reviews: [review("ir", "review-a", { requires: ["workspace_shell"] })] } }), /ir.*workspace_shell.*禁止执行命令/);
      await assert.rejects(call(op, { plan: { ...plan, tasks: [{ ...plan.tasks[0], reviews: [review("cli", "review-a", { requires: ["git_read"] })] }] } }), /cli.*git_read/);
      await assert.rejects(call(op, { plan: { ...plan, tasks: [{ ...plan.tasks[0], inputs: { requires: ["git_commit"], operation_scope: { git_commit: { path: "out.txt" } } } }] } }), /write scope/);
    }
    assert.equal(registry.calls.length, 0);
    assert.equal(db.getSessionBinding("fixture-conversation")?.active_swarm_id ?? null, null);
    assert.equal(await hasQualification({ backend: "codex", staffId: "author-a", companyId: "author-a",
      model: "gpt-6.2-sol", effort: null, workspaceMode: "branch",
      repoRoot: repo, sessionLifecycle: "new" }), true);
    engine.hasGitCommitQualification = async () => true;
    const preferredPreview = await call("preview", { plan }) as { tasks: Array<{ workspace_mode: string }> };
    assert.deepEqual(preferredPreview.tasks.map(task => task.workspace_mode), ["branch", "branch", "branch"],
      "branch is preferred when both isolated and shared workspace credentials are available");
    // A dependency listed first must not reserve the author or consume a slot.
    const extra = (id: string, author_staff_id: string) => ({
      ...plan.tasks[1]!, id, author_staff_id, paths: [`${id}.txt`], reviews: [review(`${id}-review`, "review-a")],
    });
    const crowded = await call("preview", { plan: { ...plan, tasks: [
      plan.tasks[2], plan.tasks[0], extra("another", "author-a"), plan.tasks[1], extra("docs", "author-c"), extra("fourth", "author-d"),
    ] } });
    assert.ok("preview_id" in crowded);
    assert.deepEqual(crowded.tasks.map(task => task.initial_dispatch), [
      { kind: "dependencies" }, { kind: "first_batch" }, { kind: "author_busy", task_id: "first" },
      { kind: "first_batch" }, { kind: "first_batch" }, { kind: "author_limit", limit: 3 },
    ]);
    assert.ok(crowded.tasks.every(task => task.state === "waiting"));
    engine.hasGitCommitQualification = async input => input.workspaceMode === "share";
    const sharePreview = await call("preview", { plan }) as unknown as { preview_id: string; tasks: Array<{ workspace_mode: string }> };
    assert.deepEqual(sharePreview.tasks.map(task => task.workspace_mode), ["share", "share", "share"]);
    engine.hasGitCommitQualification = async input => input.workspaceMode === "branch";
    await assert.rejects(call("start", { plan, preview_id: sharePreview.preview_id, request_id: "mode-must-not-switch" }),
      /人员、计划或基线已变化/);
    engine.hasGitCommitQualification = hasQualification;
    assert.equal(engine.db.getSessionBinding("fixture-conversation")?.active_swarm_id ?? null, null,
      "start does not switch from a previewed share workspace to a newly qualified branch workspace");
    const missingFilePlan = structuredClone(plan);
    missingFilePlan.tasks[0]!.inputs = { required_files: ["absent-at-pinned-head.txt"], sources: missingFilePlan.tasks[0]!.inputs!.sources };
    await assert.rejects(call("preview", { plan: missingFilePlan }), /Required worker file unavailable/);
    const missingCapabilityPlan = structuredClone(plan);
    missingCapabilityPlan.tasks[0]!.reviews[0]!.inputs = { requires: ["text_search"] };
    await assert.rejects(call("preview", { plan: missingCapabilityPlan }), /不能保证所需操作.*text_search/);
    const missingGrantPlan = structuredClone(plan);
    missingGrantPlan.integration_reviews[0]!.inputs = { on_request: [{ id: "missing-version", commit: "0".repeat(40), directory: "." }] };
    await assert.rejects(call("preview", { plan: missingGrantPlan }), /requires an existing commit and directory/);
    assert.equal(registry.calls.length, 0, "failed material preflight starts no worker");
    const preview = await call("preview", { plan });
    assert.ok("preview_id" in preview);
    const previousBuddy = config.backends.codebuddy;
    config.backends.codebuddy = { ...previousBuddy, protocol: "acp" };
    const protocolChanged = await call("preview", { plan });
    assert.ok("preview_id" in protocolChanged);
    assert.notEqual(protocolChanged.preview_id, preview.preview_id);
    const bridge = protocolChanged.agent_contracts.find(c => c.staff_id === "review-b");
    assert.equal(bridge?.protocol, "acp");
    assert.equal(bridge?.approval_bridge, true);
    await assert.rejects(call("start", { plan, preview_id: preview.preview_id, request_id: "changed-transport" }), /重新预览/);
    config.backends.codebuddy = previousBuddy;
    assert.deepEqual(preview.tasks.map(task => task.initial_dispatch.kind), ["first_batch", "first_batch", "dependencies"]);
    assert.deepEqual(preview.preview_seats.map(seat => seat.staff_id).sort(), ["author-a", "author-b", "review-a", "review-b"]);
    assert.deepEqual(preview.preview_seats.find(seat => seat.staff_id === "review-a"), {
      staff_id: "review-a", backend: "grok", model: "grok-4.7", effort: null,
    });
    assert.ok(preview.preview_seats.every(seat => Object.keys(seat).sort().join() === "backend,effort,model,staff_id"));
    const previewPayload = preview as unknown as { preview_id: string; tasks: Array<{workspace_mode?:string;author_input_summary?: unknown;reviews:Array<{input_summary?:unknown}>}>; integration_reviews:Array<{input_summary?:unknown}> };
    assert.equal(JSON.stringify(previewPayload).includes(authorExcerpt), false, "private source text is not returned in the plan preview");
    assert.equal(JSON.stringify(previewPayload).includes(reviewerExcerpt), false);
    assert.equal(JSON.stringify(previewPayload).includes(integrationExcerpt), false);
    assert.deepEqual(previewPayload.tasks.map(task => task.workspace_mode), ["branch", "branch", "branch"]);
    assert.deepEqual(previewPayload.tasks[0]?.author_input_summary, { requires: ["git_commit"], host_material_count: 1, required_file_count: 1 });
    assert.deepEqual(previewPayload.tasks[0]?.reviews[0]?.input_summary, { requires: [], host_material_count: 1, required_file_count: 0 });
    assert.deepEqual(previewPayload.integration_reviews[0]?.input_summary, { requires: [], host_material_count: 1, required_file_count: 0 });
    assert.equal(registry.calls.length, 0);
    const start = { plan, preview_id: previewPayload.preview_id, request_id: "fixed-request" };
    const editedPlan = structuredClone(plan);
    editedPlan.tasks[0]!.inputs = { ...editedPlan.tasks[0]!.inputs, required_files: ["material.txt"], sources: [source(authorExcerpt + " changed after preview")] };
    await assert.rejects(call("start", { ...start, plan: editedPlan }), /人员、计划或基线已变化/);
    assert.equal(registry.calls.length, 0, "edited private material cannot bypass preview binding");
    const run = await call("start", start);
    assert.ok("swarm_id" in run);
    assert.equal(JSON.stringify(run).includes(authorExcerpt), false, "private source text is not returned in the run snapshot");
    assert.equal(JSON.stringify(run).includes(reviewerExcerpt), false);
    assert.equal(JSON.stringify(run).includes(integrationExcerpt), false);
    assert.equal(run.state, "running", JSON.stringify(run));
    assert.ok(!("preview_seats" in run) && run.tasks.every(task => !("initial_dispatch" in task)));
    assert.deepEqual(run.tasks.filter(t => t.state === "running").map(t => t.id),
      preview.tasks.filter(t => t.initial_dispatch.kind === "first_batch").map(t => t.id));
    const replay = await call("start", start);
    assert.ok("swarm_id" in replay);
    assert.equal(replay.swarm_id, run.swarm_id);
    const status = async () => {
      const value = await call("status");
      if (!("swarm_id" in value)) throw new Error("Missing run");
      return value;
    };
    const take = async (needle: string, index = 0) => {
      try {
        return await waitFor(
          () => registry.calls.filter(c => c.input.prompt.includes("Current Trigger Message") &&
            c.input.prompt.split("Current Trigger Message").at(-1)!.includes(needle))[index],
          `Expected assignment: ${needle} / ${index}`,
        );
      } catch (error) {
        const current = await status();
        const tasks = current.tasks.map(task => `${task.id}:${task.state}${task.error ? ` (${task.error.slice(0, 160)})` : ""}`);
        throw new Error(`${String(error)}; calls=${registry.calls.length}; state=${current.state}; tasks=${tasks.join(", ")}`);
      }
    };
    const commit = (input: AdapterRunInput, file: string, content: string) => commitWorkerFile(input, file, content);
    const [a, b] = await Promise.all([take("执行子任务：First"), take("执行子任务：Second")]);
    assert.equal(a.input.mode, "write");
    assert.notEqual(a.input.cwd, b.input.cwd);
    assert.ok(a.input.prompt.includes(authorExcerpt));
    assert.ok(!a.input.prompt.includes(reviewerExcerpt) && !a.input.prompt.includes(integrationExcerpt), "author gets only its own private excerpt");
    assert.ok(!b.input.prompt.includes(authorExcerpt) && !b.input.prompt.includes(reviewerExcerpt) && !b.input.prompt.includes(integrationExcerpt), "sibling author receives no private excerpt");
    assert.equal(await head(a.input.cwd), base);
    assert.equal(await head(b.input.cwd), base);
    assert.equal(registry.calls.length, 2, "dependency is idle while two disjoint tasks run");
    await engine.postMessage({ swarm_id: run.swarm_id, sender: "coordinator", tag: "brief", text: "@dev-3 unrelated freeform brief" });
    await assert.rejects(engine.mergeWorker(run.swarm_id, "dev-1"), /development|研发/i);

    const aSha = await commit(a.input, "first.txt", "first revision");
    const legacyRun = db.getAppKv<{ tasks: Array<Record<string, unknown>> }>(developmentRunKey(run.swarm_id))!;
    delete legacyRun.tasks[0]!.workspace_mode;
    db.setAppKv(developmentRunKey(run.swarm_id), legacyRun);
    a.release("[done] first");
    const [checkA, checkB] = await Promise.all([take(`核对固定提交 ${aSha}`), take(`核对固定提交 ${aSha}`, 1)]);
    assert.ok(checkA.input.prompt.includes(reviewerExcerpt));
    assert.ok(checkA.input.prompt.split("Current Trigger Message").at(-1)!.includes('"objective":"first task","paths":["first.txt"]'));
    assert.ok(!checkA.input.prompt.includes(authorExcerpt) && !checkA.input.prompt.includes(integrationExcerpt), "reviewer gets only its own private excerpt");
    assert.ok(!checkB.input.prompt.includes(authorExcerpt) && !checkB.input.prompt.includes(reviewerExcerpt) && !checkB.input.prompt.includes(integrationExcerpt), "other reviewer receives no private excerpt");
    assert.equal(checkA.input.mode, "readonly");
    assert.equal(checkB.input.mode, "readonly");
    assert.notEqual(checkA.id, checkB.id);
    assert.ok(checkA.input.prompt.includes("first revision"));
    const grokReview = [checkA, checkB].find(c => c.id === "grok")!.input;
    const assertReviewPacket = (input: AdapterRunInput, from: string, target: string, paths: string[]) => {
      assert.equal(input.formalReview, true);
      assert.match(input.prompt, /VERIFIER REVIEW PROTOCOL/);
      assert.doesNotMatch(input.prompt, /READONLY ADVISORY REVIEW/);
      assert.match(input.prompt, /^Use the host-supplied Git diff/);
      const trigger = input.prompt.split("Current Trigger Message").at(-1)!;
      const manifest = trigger.match(/^宿主核验记录：(.*)$/m)?.[1];
      assert.ok(manifest, "every managed reviewer receives the host's fixed-object inventory");
      assert.ok(input.workspaceBrief);
      assert.match(input.prompt.slice(input.workspaceBrief.start, input.workspaceBrief.end), /核对固定提交/);
      assert.ok(input.prompt.slice(input.workspaceBrief.end).startsWith(`\n宿主核验记录：${manifest}`),
        "path hints must not rewrite the immutable manifest, acceptance contract or patch");
      const patch = trigger.split(`--- BEGIN GIT DIFF from ${from} ---\n`)[1]?.split("\n--- END GIT DIFF ---")[0];
      assert.ok(patch);
      assert.deepEqual(JSON.parse(manifest), { base: from, target, changed_paths: paths,
        patch_bytes: Buffer.byteLength(patch), patch_sha256: createHash("sha256").update(patch).digest("hex") });
    };
    for (const check of [checkA, checkB]) assertReviewPacket(check.input, base, aSha, ["first.txt"]);
    assert.doesNotMatch(grokReview.prompt, /Review the submitted Git object:/); // The plan already supplies its own pinned patch.
    assert.match(grokReview.prompt.split("Current Trigger Message").at(-1)!, /--- BEGIN GIT DIFF.*\n[\s\S]*\+first revision/);
    checkA.release(`[review_pass] commit: ${aSha}\nVerified first change`);
    await waitFor(async () => (await status()).tasks[0]?.reviews.some(r => r.state === "passed") || undefined, "Expected first individual pass");
    assert.equal((await status()).tasks[2]?.state, "waiting");
    assert.equal(await git(repo, "rev-parse", developmentCandidateRef(run.swarm_id)), base);
    const rejection = `[review_fail] commit: ${aSha}\nDoes not meet the [review_pass] conditions\n${"检查🧪".repeat(3400)}end of report`;
    checkB.release(rejection);
    await waitFor(async () => (await status()).tasks[0]?.reviews.some(r => r.state === "failed") || undefined, "Expected first submission rejected");
    const failedReview = (await status()).tasks[0]!.reviews.find(r => r.state === "failed")!;
    assert.ok((await status()).pending_actions.some(a => a.next === "revise" && a.owner === "author" && a.sha === aSha));
    await assert.rejects(call("advance", { task_id: "first", review_id: "first-compatibility", replacement_staff_id: "review-a" }),
      /该版本被退回/);
    await waitFor(async () => {
      try { return await call("advance", { task_id: "first" }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected correction after rejected submission");
    const repaired = await take("返修 First");
    const correction = repaired.input.prompt.split("Current Trigger Message").at(-1)!;
    assert.ok(correction.includes(aSha) && correction.includes("Does not meet the [review_pass] conditions"));
    assert.match(correction, /原目标：.*验收：/);
    assert.ok(correction.includes(failedReview.id) && correction.includes(failedReview.turn_id!));
    assert.match(correction, /摘录/);
    assert.doesNotMatch(correction, /�|trigger message truncated|end of report/);
    assert.equal(db.getTurn(failedReview.turn_id!)?.output_text, rejection);
    const aNew = await commit(repaired.input, "first.txt", "second revision");
    assert.notEqual(aNew, aSha);
    repaired.release("[done] fixed first");
    const [newA, newB] = await Promise.all([take(`核对固定提交 ${aNew}`), take(`核对固定提交 ${aNew}`, 1)]);
    newA.release(`[review_pass] commit: ${aSha}\nWrong revision`);
    newB.release(`[review_pass] commit: ${aNew}\nVerified`);
    const recheck = await waitFor(async () => (await status()).tasks[0]?.reviews.find(r => r.state === "blocked"), "Expected stale review to block");
    assert.ok((await status()).pending_actions.some(a => a.next === "resume_review" && a.review_id === recheck.id && a.sha === aNew));
    await assert.rejects(call("advance", { task_id: "first", review_id: recheck.id, expected_sha: aSha }), /尝试已变化|正在更新/);
    assert.equal((await status()).tasks[2]?.state, "waiting");
    await waitFor(async () => {
      try { return await call("advance", { task_id: "first", review_id: recheck.id }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected retry of only the missing review");
    const corrected = await take(`核对固定提交 ${aNew}`, 2);
    assertReviewPacket(corrected.input, base, aNew, ["first.txt"]);
    corrected.release(`[review_pass] commit: ${aNew}\nVerified`);
    const d = await take("执行子任务：Dependent");
    const integratedA = (await status()).tasks[0]?.integrated_sha;
    assert.equal(await head(d.input.cwd), integratedA);
    assert.equal(await head(repo), base, "dependency unlock must not advance main");

    const bSha = await commit(b.input, "second.txt", "second");
    const dSha = await commit(d.input, "third.txt", "dependent");
    b.release("[done] second");
    d.release("[done] dependent");
    (await take(`核对固定提交 ${bSha}`)).release(`[review_pass] commit: ${bSha}\nVerified second file`);
    (await take(`核对固定提交 ${dSha}`)).release(`[review_pass] commit: ${dSha}\nVerified dependent diff`);
    const candidate = await waitFor(async () => (await status()).candidate_sha, "Expected combined candidate");
    const integration = await take(`核对固定提交 ${candidate}`);
    assertReviewPacket(integration.input, base, candidate, ["first.txt", "second.txt", "third.txt"]);
    assert.ok(integration.input.prompt.includes(integrationExcerpt));
    assert.ok(integration.input.prompt.split("Current Trigger Message").at(-1)!.includes('"objective":"Deliver isolated changes","acceptance":["All three files present"]'));
    assert.ok(!integration.input.prompt.includes(authorExcerpt) && !integration.input.prompt.includes(reviewerExcerpt), "integration reviewer gets only its own private excerpt");
    await assert.rejects(call("confirm", { expected_sha: candidate }), /必需审核|正在更新/);
    await assert.rejects(call("verify", { expected_sha: base, evidence: "wrong base" }), /候选 SHA|正在更新/);
    integration.release(`[review_pass] commit: ${candidate}\n- @coordinator: evidence status is [blocked] because the reproduction is incomplete`);
    await waitFor(async () => (await status()).integration_reviews[0]?.state === "blocked" || undefined, "Expected ambiguous verdict to block");
    await assert.rejects(call("verify", { expected_sha: candidate, evidence: "evidence before a trustworthy review" }), /必需审核|正在更新/);
    await waitFor(async () => {
      try { return await call("advance", { review_id: "integration-review" }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected integration review retry");
    const noEvidence = await take(`核对固定提交 ${candidate}`, 1);
    noEvidence.release(`[review_pass] commit: ${candidate}`);
    await waitFor(async () => (await status()).integration_reviews[0]?.state === "blocked" || undefined, "Expected verdict without evidence to block");
    await assert.rejects(call("advance", { review_id: "integration-review", replacement_staff_id: "review-b" }), /原审核员续审/);
    await assert.rejects(call("advance", { review_id: "integration-review", expected_attempt: 0, expected_sha: candidate }), /尝试已变化/);
    await waitFor(async () => {
      try { return await call("advance", { review_id: "integration-review" }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected integration review retry after missing evidence");
    (await take(`核对固定提交 ${candidate}`, 2)).release(
      `[review_pass] commit: ${candidate}\nEvidence from the author's vendor`, "gpt-6.2-sol",
    );
    await waitFor(async () => (await status()).integration_reviews[0]?.state === "blocked" || undefined, "Expected same actual model vendor to block");
    await waitFor(async () => {
      try { return await call("advance", { review_id: "integration-review" }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected integration review retry after actual model mismatch");
    const observedDrift = await take(`核对固定提交 ${candidate}`, 3);
    await fs.writeFile(path.join(repo, "external-edit.txt"), "Concurrent checkout change while the reviewer was active.");
    observedDrift.release(`[review_pass] commit: ${candidate}\nRead the integration diff`);
    await waitFor(async () => (await status()).integration_reviews[0]?.state === "blocked" || undefined, "Expected shared checkout drift to block");
    assert.match(await fs.readFile(path.join(repo, "external-edit.txt"), "utf8"), /Concurrent/);
    await fs.unlink(path.join(repo, "external-edit.txt"));
    await waitFor(async () => {
      try { return await call("advance", { review_id: "integration-review" }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected integration review retry on a stable checkout");
    (await take(`核对固定提交 ${candidate}`, 4)).release(`[review_pass] commit: ${candidate}\nVerified the complete integrated diff`);
    await waitFor(async () => (await status()).integration_reviews[0]?.state === "passed" || undefined, "Expected integrated review");
    assert.deepEqual((await status()).pending_actions, [{ next: "verify", owner: "user", sha: candidate }]);
    await assert.rejects(call("confirm", { expected_sha: candidate }), /集成验收|正在更新/);
    // Verify the candidate's exact committed contents before registering evidence.
    for (const [file, contents] of [["first.txt", "second revision"], ["second.txt", "second"], ["third.txt", "dependent"]]) {
      assert.equal(await git(repo, "show", `${candidate}:${file}`), contents);
    }
    assert.equal(await head(repo), base);
    await waitFor(async () => {
      try { return await call("verify", { expected_sha: candidate, evidence: "git show verified all three exact candidate blobs" }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected validation receipt");
    assert.deepEqual((await status()).pending_actions, [{ next: "confirm", owner: "user", sha: candidate }]);
    const authors = db.listWorkers(run.swarm_id).filter(w => w.workspace_mode === "branch");
    assert.equal(authors.length, 3);
    for (const author of authors) await fs.access(author.workspace_path);
    const merged = await call("confirm", { expected_sha: candidate });
    assert.equal(merged.state, "merged");
    assert.equal(db.getSwarm(run.swarm_id)?.status, "done");
    assert.equal(db.getSwarm(run.swarm_id)?.gc_status, "clean");
    for (const author of authors) await assert.rejects(fs.access(author.workspace_path), { code: "ENOENT" });
    assert.equal((await status()).state, "merged");
    assert.equal(await git(repo, "rev-parse", developmentCandidateRef(run.swarm_id)), candidate);
    assert.equal(await head(repo), candidate);
    assert.equal(await git(repo, "status", "--porcelain"), "");
  } finally {
    for (const fixture of registry.calls) fixture.release("[blocked] fixture concluded");
    engine.shutdown();
    await delay(80);
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("inspects uncertain writes once and blocks a cumulative patch even when each review fit separately", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poly-dev-cumulative-"));
  const repo = await fs.realpath(dir);
  const db = new PolySwarmDB(path.join(repo, ".fixture-data"));
  const registry = new LocalRegistry();
  const config = loadPolySwarmConfig(path.join(repo, ".fixture-config.json"));
  const engine = new PolySwarmEngine({ db, config, registry });
  const git = async (...args: string[]) => (await runGit(repo, args)).stdout.trim();
  try {
    await git("init", "-b", "main");
    await git("config", "user.name", "Poly Fixture");
    await git("config", "user.email", "fixture@example.invalid");
    await fs.writeFile(path.join(repo, ".gitignore"), ".fixture-data/\n.poly-swarm/\n");
    await git("add", ".gitignore");
    await git("commit", "-m", "fixture");
    const base = await git("rev-parse", "HEAD");
    for (const [backend, id, model, vendor, role] of [
      ["codex", "writer", "gpt-6.2-sol", "openai", "author"],
      ["grok", "auditor", "grok-4.7", "xai", "verifier"],
    ] as const) {
      const profileDir = path.join(repo, ".fixture-data", id);
      await fs.mkdir(profileDir);
      db.upsertCompany({ id, backend, name: id, default_model: model, vendor_family: vendor, profile_dir: profileDir });
      db.upsertBackendHealth(await registry.get(backend).checkHealth());
      engine.upsertStaffMember({ id, company_id: id, name: id, backend, model, role, capability: role });
    }
    const calibration = await engine.createSwarm({ title: "Qualification", repo_root: repo, conversation_id: "calibration" });
    await qualifyAuthor(engine, registry, config, repo, calibration.id, "writer");
    const call = (op: string, extras: Record<string, unknown> = {}) =>
      developmentPlanAction(engine, { op, conversation_id: "cumulative", repo_root: repo, ...extras });
    const status = async () => {
      const result = await call("status");
      assert.ok("swarm_id" in result);
      return result;
    };
    const draft = { title: "Two patches", goal: "Deliver both files", acceptance: ["Both reviewed"],
      tasks: ["first", "second"].map((id, index) => ({ id, title: id, objective: `Write ${id}.txt`,
        paths: [`${id}.txt`], depends_on: index ? ["first"] : [] })) };
    const proposed = await call("suggest", { plan: draft });
    assert.ok("preview_seats" in proposed && proposed.state === "suggested");
    const toSpec = ({ id, staff_id, required, scope }: typeof proposed.integration_reviews[number]) => ({ id, staff_id, required, scope });
    const plan = { ...draft, tasks: draft.tasks.map((task, i) => ({ ...task,
      author_staff_id: proposed.tasks[i]!.author_staff_id, reviews: proposed.tasks[i]!.reviews.map(toSpec) })),
      integration_reviews: proposed.integration_reviews.map(toSpec) };
    const preview = await call("preview", { plan });
    assert.ok("preview_id" in preview);
    const run = await call("start", { plan, preview_id: preview.preview_id, request_id: "bounded" });
    assert.ok("swarm_id" in run && run.state === "running");
    const take = (needle: string) => waitFor(() => registry.calls.find(c =>
      c.input.prompt.split("Current Trigger Message").at(-1)?.includes(needle)), `Expected ${needle}`);
    const first = await take("执行子任务：first");
    const trigger = run.tasks[0]!.trigger!;
    const key = teamTaskRecoveryKey(run.swarm_id, "dev-1");
    db.setAppKv(key, { trigger_seq: trigger, recovery_seq: null, recorded_at: Date.now(), resolved_seq: null });
    first.release("[blocked] interrupted");
    await waitFor(async () => (await status()).tasks[0]?.write_outcome_unknown, "Expected unknown write");
    assert.equal((await status()).pending_actions[0]?.next, "inspect_write");
    assert.equal((await status()).pending_actions[0]?.owner, "user");
    const retry = { task_id: "first", expected_attempt: 0, expected_sha: base };
    await assert.rejects(call("advance", retry), /写入结果未知/);
    await assert.rejects(call("advance", { ...retry, inspected_trigger: trigger + 1 }), /尝试已变化/);
    const dirty = path.join(first.input.cwd, "unverified.txt");
    await fs.writeFile(dirty, "preserve");
    await assert.rejects(call("advance", { ...retry, inspected_trigger: trigger }), /原工作区已变化/);
    assert.equal(await fs.readFile(dirty, "utf8"), "preserve");
    assert.equal(registry.calls.length, 1);
    await fs.unlink(dirty);
    await call("advance", { ...retry, inspected_trigger: trigger });
    const repair = await take("继续交付 first");
    const resumed = repair.input.prompt.split("Current Trigger Message").at(-1)!;
    assert.ok(resumed.includes(`原派单 #${trigger}`));
    assert.match(resumed, /未收到正式退回.*只继续未完成项/);
    assert.match(resumed, /Write first.txt.*Both reviewed/);
    assert.equal(db.getAppKv<{ resolved_seq: number }>(key)?.resolved_seq, (await status()).tasks[0]!.trigger);
    await assert.rejects(call("advance", { ...retry, inspected_trigger: trigger }), /不能返修|尝试已变化/);
    repair.release("[blocked] missing shell receipt");
    await waitFor(async () => (await status()).tasks[0]?.state === "blocked", "Missing receipt should block delivery");
    await call("advance", { task_id: "first" });
    const supplement = await take("补证 first");
    const evidenceBrief = supplement.input.prompt.split("Current Trigger Message").at(-1)!;
    assert.match(evidenceBrief, /workspace_shell.*不要为补证重复写入或提交/);
    assert.doesNotMatch(evidenceBrief, /审核退回|提交修复后/);
    for (const id of ["first", "second"]) {
      const writer = id === "first" ? supplement : await take("执行子任务：second");
      const sha = await commitWorkerFile(writer.input, `${id}.txt`, "中".repeat(4800) + "\n");
      writer.release(`[done] ${id}`);
      const reviewer = await take(`核对固定提交 ${sha}`);
      reviewer.release(`[review_pass] commit: ${sha}\nVerified ${id} and scope.`);
    }
    const blocked = await waitFor(async () => {
      const s = await status();
      return s.integration_reviews[0]?.block_reason === "patch_too_large" ? s : undefined;
    }, "Expected cumulative patch limit");
    assert.equal(blocked.state, "blocked");
    assert.ok(blocked.tasks.every(t => t.state === "integrated" && t.reviews[0]!.patch_bytes! <= 24576));
    const review = blocked.integration_reviews[0]!;
    assert.equal(review.sha, blocked.candidate_sha);
    assert.ok(review.patch_bytes! > 24576);
    assert.equal(review.patch_bytes, Buffer.byteLength((await runGit(repo, ["diff", "--binary", base, review.sha!, "--"])).stdout));
    assert.match(review.error!, /集成累计审核.*字节.*24 KiB/);
    assert.equal(blocked.pending_actions[0]?.next, "replan");
    assert.equal(registry.calls.filter(c => c.input.mode === "readonly").length, 2);
    await assert.rejects(call("advance", { review_id: review.id, replacement_staff_id: "someone" }), /不能靠换人/);
    await assert.rejects(call("verify", { expected_sha: blocked.candidate_sha, evidence: "too early" }), /必需审核/);
    assert.equal(await git("rev-parse", "HEAD"), base);
  } finally {
    for (const fixture of registry.calls) fixture.release("[blocked] fixture concluded");
    engine.shutdown();
    await delay(80);
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("revalidates the pinned author workspace before dispatch and never falls back after capability loss", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poly-dev-plan-capability-recheck-"));
  const repo = await fs.realpath(dir);
  const db = new PolySwarmDB(path.join(repo, ".fixture-data"));
  const registry = new LocalRegistry();
  const config = loadPolySwarmConfig(path.join(repo, ".fixture-config.json"));
  config.maxConcurrency = 2;
  const engine = new PolySwarmEngine({ db, config, registry });
  const git = async (...args: string[]) => (await runGit(repo, args)).stdout.trim();
  const plan = {
    title: "Qualification recheck", goal: "Block a write when its pinned commit capability expires", acceptance: ["No author turn starts"],
    tasks: [{ id: "task", title: "Task", objective: "Create task.txt", paths: ["task.txt"], author_staff_id: "author",
      depends_on: [], reviews: [{ id: "review", staff_id: "reviewer", scope: "check task.txt", required: true }] }],
    integration_reviews: [],
  };
  try {
    await git("init", "-b", "main");
    await git("config", "user.name", "Poly Fixture");
    await git("config", "user.email", "fixture@example.invalid");
    await fs.writeFile(path.join(repo, ".gitignore"), ".fixture-data/\n.poly-swarm/\n");
    await fs.writeFile(path.join(repo, "base.txt"), "base\n");
    await git("add", ".gitignore", "base.txt");
    await git("commit", "-m", "fixture");
    for (const [backend, id, model, vendor, role] of [
      ["codex", "author", "gpt-6.2-sol", "openai", "author"],
      ["grok", "reviewer", "grok-4.7", "xai", "verifier"],
    ] as const) {
      const profileDir = path.join(repo, ".fixture-data", id);
      await fs.mkdir(profileDir);
      db.upsertCompany({ id, backend, name: id, default_model: model, vendor_family: vendor, profile_dir: profileDir });
      db.upsertBackendHealth(await registry.get(backend).checkHealth());
      engine.upsertStaffMember({ id, company_id: id, name: id, backend, model, role, capability: role });
    }
    const calibrationSwarm = await engine.createSwarm({ title: "Commit qualification", repo_root: repo,
      conversation_id: "capability-calibration" });
    await qualifyAuthor(engine, registry, config, repo, calibrationSwarm.id, "author");
    const call = (op: string, extras: Record<string, unknown> = {}) =>
      developmentPlanAction(engine, { op, conversation_id: "capability-run", repo_root: repo, ...extras });
    const preview = await call("preview", { plan }) as unknown as { preview_id: string; tasks: Array<{ workspace_mode: string }> };
    assert.equal(preview.tasks[0]?.workspace_mode, "branch");

    const hasQualification = engine.hasGitCommitQualification.bind(engine);
    let capabilityRevoked = false;
    const checkedModes: string[] = [];
    engine.hasGitCommitQualification = async input => {
      checkedModes.push(input.workspaceMode);
      return capabilityRevoked ? input.workspaceMode === "share" : hasQualification(input);
    };
    const addWorker = engine.addWorker.bind(engine);
    engine.addWorker = async (...args: Parameters<typeof engine.addWorker>) => {
      const result = await addWorker(...args);
      if (args[0].staff_id === "author") capabilityRevoked = true;
      return result;
    };

    const run = await call("start", { plan, preview_id: preview.preview_id, request_id: "capability-recheck" }) as {
      state: string; tasks: Array<{ state: string; workspace_mode: string; error?: string }>;
    };
    assert.equal(run.state, "blocked");
    assert.equal(run.tasks[0]?.state, "blocked");
    assert.equal(run.tasks[0]?.workspace_mode, "branch");
    assert.match(run.tasks[0]?.error ?? "", /失去固定 branch 工作区的 Git 提交资格/);
    assert.ok(checkedModes.includes("branch"));
    assert.equal(checkedModes.includes("share"), false, "runtime rejection does not silently switch to share");
    assert.equal(registry.calls.length, 0, "a revoked writer never receives the task brief");
  } finally {
    for (const fixture of registry.calls) fixture.release("[blocked] fixture concluded");
    engine.shutdown();
    await delay(80);
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("blocks required task and integration reviews on shared branch drift and audit failures without fallback or losing user edits", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poly-dev-plan-audit-"));
  const repo = await fs.realpath(dir);
  const db = new PolySwarmDB(path.join(repo, ".fixture-data"));
  const registry = new LocalRegistry();
  const config = loadPolySwarmConfig(path.join(repo, ".fixture-config.json"));
  config.maxConcurrency = 6;
  const engine = new PolySwarmEngine({ db, config, registry });
  const git = async (cwd: string, ...args: string[]) => (await runGit(cwd, args)).stdout.trim();
  const head = (cwd: string) => git(cwd, "rev-parse", "HEAD");
  try {
    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.name", "Poly Fixture");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await fs.writeFile(path.join(repo, ".gitignore"), ".fixture-data/\n.poly-swarm/\n");
    await fs.writeFile(path.join(repo, "base.txt"), "base\n");
    await git(repo, "add", ".gitignore", "base.txt");
    await git(repo, "commit", "-m", "fixture");
    const base = await head(repo);
    for (const [backend, id, model, vendor, role] of [
      ["codex", "author-a", "gpt-6.2-sol", "openai", "author"],
      ["grok", "review-a", "grok-4.7", "xai", "verifier"],
    ] as const) {
      const profileDir = path.join(repo, ".fixture-data", id);
      await fs.mkdir(profileDir);
      db.upsertCompany({ id, backend, name: id, default_model: model, vendor_family: vendor, profile_dir: profileDir });
      db.upsertBackendHealth(await registry.get(backend).checkHealth());
      engine.upsertStaffMember({ id, company_id: id, name: id, backend, model, role, capability: role });
    }
    const plan = {
      title: "Audit guard",
      goal: "Verify fail-closed review audit",
      acceptance: ["task.txt created"],
      tasks: [
        {
          id: "t1",
          title: "Task One",
          objective: "Create task.txt",
          paths: ["task.txt"],
          author_staff_id: "author-a",
          depends_on: [],
          reviews: [{ id: "t1-rev", staff_id: "review-a", scope: "verify task.txt", required: true }],
        },
      ],
      integration_reviews: [{ id: "integ-rev", staff_id: "review-a", scope: "verify integration", required: true }],
    };
    const call = (op: string, extras: Record<string, unknown> = {}) =>
      developmentPlanAction(engine, { op, conversation_id: "dev-audit-conv", repo_root: repo, ...extras });
    const calibrationSwarm = await engine.createSwarm({ title: "Git commit qualification", repo_root: repo,
      conversation_id: "dev-audit-calibration" });
    await qualifyAuthor(engine, registry, config, repo, calibrationSwarm.id, "author-a");
    const preview = await call("preview", { plan }) as { preview_id: string };
    engine.hasGitCommitQualification = async input => input.workspaceMode === "share";
    const shared = await call("preview", { plan }) as { preview_id: string };
    assert.notEqual(preview.preview_id, shared.preview_id);
    const run = await call("start", { plan, preview_id: shared.preview_id, request_id: "dev-audit-req" }) as { swarm_id: string };
    const status = async () => {
      const value = await call("status");
      if (!("swarm_id" in value)) throw new Error("Missing run");
      return value;
    };
    const take = async (needle: string, index = 0) => {
      try {
        return await waitFor(
          () => registry.calls.filter(c => c.input.prompt.includes("Current Trigger Message") &&
            c.input.prompt.split("Current Trigger Message").at(-1)!.includes(needle))[index],
          `Expected assignment: ${needle} / ${index}`,
        );
      } catch (error) {
        const current = await status();
        const tasks = current.tasks.map(task => `${task.id}:${task.state}${task.error ? ` (${task.error.slice(0, 160)})` : ""}`);
        throw new Error(`${String(error)}; calls=${registry.calls.length}; state=${current.state}; tasks=${tasks.join(", ")}`);
      }
    };

    const authorTurn = await take("执行子任务：Task One");
    const taskSha = await commitWorkerFile(authorTurn.input, "task.txt", "task v1\n");
    authorTurn.release("[done] task v1");

    // 1. Task required review observes same-SHA branch drift in shared repo_root -> blocked, edit/branch preserved, not in refused_trees.
    const taskRev1 = await take(`核对固定提交 ${taskSha}`);
    await git(repo, "checkout", "-b", "user-side-branch");
    await fs.writeFile(path.join(repo, "user-wip.txt"), "user concurrent wip\n");
    taskRev1.release(`[review_pass] commit: ${taskSha}\nLooks fine`);
    const blockedTaskRev = await waitFor(
      async () => (await status()).tasks[0]?.reviews.find((r) => r.state === "blocked"),
      "Expected task review to block on shared branch drift",
    );
    assert.equal(blockedTaskRev.state, "blocked");
    assert.equal((await status()).tasks[0]?.refused_trees ?? undefined, undefined);
    assert.equal(await git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "user-side-branch");
    assert.equal(await fs.readFile(path.join(repo, "user-wip.txt"), "utf8"), "user concurrent wip\n");

    // Restore clean main branch and retry task review -> passes and integrates.
    await fs.unlink(path.join(repo, "user-wip.txt"));
    await git(repo, "checkout", "main");
    await waitFor(async () => {
      try { return await call("advance", { task_id: "t1", review_id: "t1-rev" }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected task review retry");
    (await take(`核对固定提交 ${taskSha}`, 1)).release(`[review_pass] commit: ${taskSha}\nVerified task.txt`);
    const candidate = await waitFor(async () => (await status()).candidate_sha, "Expected candidate SHA");

    // 2. Integration review hits post-turn detectAndRollbackUnauthorizedWrites failure -> blocked, confirm rejected.
    const origDetect = engine.workspace.detectAndRollbackUnauthorizedWrites.bind(engine.workspace);
    let failPostAudit = true;
    engine.workspace.detectAndRollbackUnauthorizedWrites = async (...args) => {
      if (failPostAudit) throw new Error("post-turn audit failure");
      return origDetect(...args);
    };
    const integRev1 = await take("范围：verify integration", 0);
    integRev1.release(`[review_pass] commit: ${candidate}\nVerified integration`);
    await waitFor(
      async () => (await status()).integration_reviews[0]?.state === "blocked" || undefined,
      "Expected integration review to block on post-turn audit throw",
    );
    await assert.rejects(call("confirm", { expected_sha: candidate }), /必需审核|正在更新/);
    failPostAudit = false;

    // 3. Integration review hits pre-turn snapshotStatus failure -> blocked without running model, confirm still rejected.
    const origSnap = engine.workspace.snapshotStatus.bind(engine.workspace);
    let failPreAudit = true;
    engine.workspace.snapshotStatus = async (...args) => {
      if (failPreAudit) throw new Error("pre-turn snapshot failure");
      return origSnap(...args);
    };
    const callsBeforePreFail = registry.calls.length;
    await waitFor(async () => {
      try { return await call("advance", { review_id: "integ-rev" }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected integration review retry 1");
    await waitFor(
      async () => {
        const s = await status();
        return s.integration_reviews[0]?.state === "blocked" && s.integration_reviews[0]?.attempt === 1 ? s : undefined;
      },
      "Expected integration review to block on pre-turn snapshot throw",
    );
    assert.equal(registry.calls.length, callsBeforePreFail, "pre-turn audit failure must not invoke verifier model");
    failPreAudit = false;

    // 4. Clean integration review retry passes, verifies, and confirms merge onto main.
    await waitFor(async () => {
      try { return await call("advance", { review_id: "integ-rev" }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected clean integration review retry");
    (await take("范围：verify integration", 1)).release(`[review_pass] commit: ${candidate}\nVerified clean integration`);
    await waitFor(
      async () => (await status()).integration_reviews[0]?.state === "passed" || undefined,
      "Expected integration review to pass",
    );
    await waitFor(async () => {
      try { return await call("verify", { expected_sha: candidate, evidence: "verified task.txt blob" }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected verify receipt");
    const merged = await call("confirm", { expected_sha: candidate });
    assert.equal(merged.state, "merged");
    assert.equal(await head(repo), candidate);
    assert.equal(await fs.readFile(path.join(repo, "task.txt"), "utf8"), "task v1\n");
    const author = db.getWorker(run.swarm_id, "dev-1")!;
    assert.equal(author.workspace_mode, "share");
    assert.equal(db.getSwarm(run.swarm_id)?.gc_status, "clean");
    await assert.rejects(fs.access(author.workspace_path), { code: "ENOENT" });
    assert.equal(await git(repo, "branch", "--list", author.worktree_branch!), "");
  } finally {
    for (const fixture of registry.calls) fixture.release("[blocked] fixture concluded");
    engine.shutdown();
    await delay(80);
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("blocks required development-plan reviews on unreadable dirty snapshots and post-snapshot internal writers", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "poly-dev-plan-audit-edge-"));
  const repo = await fs.realpath(dir);
  const db = new PolySwarmDB(path.join(repo, ".fixture-data"));
  const registry = new LocalRegistry();
  const config = loadPolySwarmConfig(path.join(repo, ".fixture-config.json"));
  config.maxConcurrency = 6;
  const engine = new PolySwarmEngine({ db, config, registry });
  const git = async (cwd: string, ...args: string[]) => (await runGit(cwd, args)).stdout.trim();
  const head = (cwd: string) => git(cwd, "rev-parse", "HEAD");
  const origReadEntry = engine.workspace.readSnapshotEntry.bind(engine.workspace);
  const origDetect = engine.workspace.detectAndRollbackUnauthorizedWrites.bind(engine.workspace);
  try {
    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.name", "Poly Fixture");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await fs.writeFile(path.join(repo, ".gitignore"), ".fixture-data/\n.poly-swarm/\n");
    await fs.writeFile(path.join(repo, "base.txt"), "base\n");
    await git(repo, "add", ".gitignore", "base.txt");
    await git(repo, "commit", "-m", "fixture");
    for (const [backend, id, model, vendor, role] of [
      ["codex", "author-a", "gpt-6.2-sol", "openai", "author"],
      ["grok", "review-a", "grok-4.7", "xai", "verifier"],
    ] as const) {
      const profileDir = path.join(repo, ".fixture-data", id);
      await fs.mkdir(profileDir);
      db.upsertCompany({ id, backend, name: id, default_model: model, vendor_family: vendor, profile_dir: profileDir });
      db.upsertBackendHealth(await registry.get(backend).checkHealth());
      engine.upsertStaffMember({ id, company_id: id, name: id, backend, model, role, capability: role });
    }
    const plan = {
      title: "Audit edge guard",
      goal: "Verify unreadable dirty snapshots and post-snapshot writer blocking",
      acceptance: ["task.txt created"],
      tasks: [
        {
          id: "t1",
          title: "Task One",
          objective: "Create task.txt",
          paths: ["task.txt"],
          author_staff_id: "author-a",
          depends_on: [],
          reviews: [{ id: "t1-rev", staff_id: "review-a", scope: "verify task.txt", required: true }],
        },
      ],
      integration_reviews: [{ id: "integ-rev", staff_id: "review-a", scope: "verify integration", required: true }],
    };
    const call = (op: string, extras: Record<string, unknown> = {}) =>
      developmentPlanAction(engine, { op, conversation_id: "dev-audit-edge-conv", repo_root: repo, ...extras });
    const calibrationSwarm = await engine.createSwarm({ title: "Git commit qualification", repo_root: repo,
      conversation_id: "dev-audit-edge-calibration" });
    await qualifyAuthor(engine, registry, config, repo, calibrationSwarm.id, "author-a");
    const preview = await call("preview", { plan }) as { preview_id: string };
    await call("start", { plan, preview_id: preview.preview_id, request_id: "dev-audit-edge-req" });
    const status = async () => {
      const value = await call("status");
      if (!("swarm_id" in value)) throw new Error("Missing run");
      return value;
    };
    const take = async (needle: string, index = 0) => {
      try {
        return await waitFor(
          () => registry.calls.filter(c => c.input.prompt.includes("Current Trigger Message") &&
            c.input.prompt.split("Current Trigger Message").at(-1)!.includes(needle))[index],
          `Expected assignment: ${needle} / ${index}`,
        );
      } catch (error) {
        const current = await status();
        const tasks = current.tasks.map(task => `${task.id}:${task.state}${task.error ? ` (${task.error.slice(0, 160)})` : ""}`);
        throw new Error(`${String(error)}; calls=${registry.calls.length}; state=${current.state}; tasks=${tasks.join(", ")}`);
      }
    };

    // 1. Pre-turn unreadable dirty file blocks task review BEFORE invoking verifier model, preserving user file.
    const unreadableFile = path.join(repo, "unreadable-dp.txt");
    await fs.writeFile(unreadableFile, "user dp secret\n");
    let unreadableMode: "pre" | "post" | "off" = "pre";
    let postSnapTriggered = false;
    engine.workspace.readSnapshotEntry = (absPath, xy, remainingBudget) => {
      if (path.basename(absPath) === "unreadable-dp.txt") {
        if (unreadableMode === "pre") {
          return { state: "unreadable", sha256: null, unreadableReason: "EACCES", bytesUsed: 0 };
        }
        if (unreadableMode === "post" && postSnapTriggered) {
          return { state: "unreadable", sha256: null, unreadableReason: "EACCES", bytesUsed: 0 };
        }
      }
      return origReadEntry(absPath, xy, remainingBudget);
    };

    const authorTurn = await take("执行子任务：Task One");
    const taskSha = await commitWorkerFile(authorTurn.input, "task.txt", "task v1\n");
    const callsBeforePreBlock = registry.calls.length;
    authorTurn.release("[done] task v1");

    const preBlockedTaskRev = await waitFor(
      async () => (await status()).tasks[0]?.reviews.find((r) => r.state === "blocked"),
      "Expected task review to block on pre-turn unreadable dirty file",
    );
    assert.equal(preBlockedTaskRev.state, "blocked");
    assert.equal(registry.calls.length, callsBeforePreBlock);
    assert.equal(await fs.readFile(unreadableFile, "utf8"), "user dp secret\n");

    // 2. Post-turn unreadable dirty file blocks task review even when verifier replies [review_pass], preserving user file.
    unreadableMode = "post";
    await waitFor(async () => {
      try { return await call("advance", { task_id: "t1", review_id: "t1-rev" }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected task review retry for post-turn unreadable check");
    const taskRevPost = await take(`核对固定提交 ${taskSha}`, 0);
    postSnapTriggered = true;
    taskRevPost.release(`[review_pass] commit: ${taskSha}\nLooks fine`);
    await waitFor(
      async () => {
        const rev = (await status()).tasks[0]?.reviews[0];
        return rev?.state === "blocked" && rev.attempt === 1 ? rev : undefined;
      },
      "Expected task review retry 1 to block on post-turn unreadable dirty file",
    );
    assert.equal(await fs.readFile(unreadableFile, "utf8"), "user dp secret\n");

    // 3. Remove unreadable file and leave a legitimate unstaged deletion (' D base.txt') -> task review passes cleanly.
    unreadableMode = "off";
    engine.workspace.readSnapshotEntry = origReadEntry;
    await fs.unlink(unreadableFile);
    await fs.unlink(path.join(repo, "base.txt"));
    await waitFor(async () => {
      try { return await call("advance", { task_id: "t1", review_id: "t1-rev" }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected task review retry with deleted tracked path");
    (await take(`核对固定提交 ${taskSha}`, 1)).release(`[review_pass] commit: ${taskSha}\nVerified task.txt`);
    const candidate = await waitFor(async () => (await status()).candidate_sha, "Expected candidate SHA");
    await git(repo, "checkout", "--", "base.txt");

    // 4. AUDIT-WRITER-DURING-POST-SNAPSHOT on integration required review:
    //    internal inherit writer runs and finishes while awaiting post-turn snapshot (touching only gitignored file -> zero git diff).
    let triggerIntegPostSnapWriter = true;
    engine.workspace.detectAndRollbackUnauthorizedWrites = async (...args) => {
      if (triggerIntegPostSnapWriter) {
        triggerIntegPostSnapWriter = false;
        const helperSwarm = await engine.createSwarm({ repo_root: repo, title: "DP Post-Snapshot Writer" });
        await engine.addWorker({
          swarm_id: helperSwarm.id,
          name: "dp-post-snap-writer",
          backend: "codex",
          model: "gpt-6.2-sol",
          role: "author",
          workspace_mode: "inherit",
          brief: "touch ignored artifact during dp post-snapshot",
        });
        const writerTurn = await take("touch ignored artifact during dp post-snapshot");
        await fs.writeFile(path.join(repo, ".fixture-data", "post-snap-dp.tmp"), "ignored internal write\n");
        writerTurn.release("[done] wrote ignored artifact");
        await waitFor(
          async () => (db.getWorker(helperSwarm.id, "dp-post-snap-writer")?.state === "waiting" ? true : undefined),
          "Expected helper writer turn to complete before post-snapshot finishes",
        );
      }
      return origDetect(...args);
    };
    const integRev1 = await take("范围：verify integration", 0);
    integRev1.release(`[review_pass] commit: ${candidate}\nVerified integration`);
    await waitFor(
      async () => (await status()).integration_reviews[0]?.state === "blocked" || undefined,
      "Expected integration review to block on writer during post-snapshot",
    );
    await assert.rejects(call("confirm", { expected_sha: candidate }), /必需审核|正在更新/);
    engine.workspace.detectAndRollbackUnauthorizedWrites = origDetect;

    // 4b. AUDIT-SYMLINK-TARGET-CONTENT on integration required review:
    //     untracked symlink pointing to gitignored file blocks required review before model invocation and preserves symlink/target.
    const symlinkTargetPath = path.join(repo, ".fixture-data", "symlink-target.txt");
    const symlinkPath = path.join(repo, "ignored-link.txt");
    await fs.writeFile(symlinkTargetPath, "ignored target v1\n");
    await fs.symlink(".fixture-data/symlink-target.txt", symlinkPath);
    try {
      const callsBeforeSymlink = registry.calls.length;
      await waitFor(async () => {
        try { return await call("advance", { review_id: "integ-rev" }); }
        catch (err) { if (String(err).includes("正在更新")) return; throw err; }
      }, "Expected integration review retry for symlink check");
      await waitFor(
        async () => {
          const rev = (await status()).integration_reviews[0];
          return rev?.state === "blocked" && rev.attempt === 1 ? rev : undefined;
        },
        "Expected integration review attempt 1 to block on unverified symlink",
      );
      assert.equal(registry.calls.length, callsBeforeSymlink);
      await assert.rejects(call("confirm", { expected_sha: candidate }), /必需审核|正在更新/);
      assert.equal((await fs.lstat(symlinkPath)).isSymbolicLink(), true);
      assert.equal(await fs.readFile(symlinkTargetPath, "utf8"), "ignored target v1\n");
    } finally {
      await fs.rm(symlinkPath, { force: true });
      await fs.rm(symlinkTargetPath, { force: true });
    }

    // 5. Clean integration review retry passes, verifies, and confirms merge onto main.
    await waitFor(async () => {
      try { return await call("advance", { review_id: "integ-rev" }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected clean integration review retry");
    (await take("范围：verify integration", 1)).release(`[review_pass] commit: ${candidate}\nVerified clean integration`);
    await waitFor(
      async () => (await status()).integration_reviews[0]?.state === "passed" || undefined,
      "Expected clean integration review to pass",
    );
    await waitFor(async () => {
      try { return await call("verify", { expected_sha: candidate, evidence: "verified task.txt blob" }); }
      catch (err) { if (String(err).includes("正在更新")) return; throw err; }
    }, "Expected verify receipt");
    const wave = (await status()).swarm_id;
    const extra = db.addWorker({ swarm_id: wave, name: "other", role: "verifier", capability: "verifier",
      backend: "mock", workspace_mode: "inherit", workspace_path: repo, worktree_branch: null });
    db.enqueuePendingDispatch(wave, extra.name, 123);
    const merged = await call("confirm", { expected_sha: candidate });
    assert.equal(merged.state, "merged");
    assert.equal(db.getSwarm(wave)?.status, "active", "must not abort someone else's work on confirm");
    assert.equal(db.getPendingDispatch(wave, extra.name)?.trigger_seq, 123);
    assert.equal((merged as { cleanup?: string }).cleanup, "finish_required");
    await fs.access(db.getWorker(wave, "dev-1")!.workspace_path);
    assert.equal(await head(repo), candidate);
    assert.equal(await fs.readFile(path.join(repo, "task.txt"), "utf8"), "task v1\n");
  } finally {
    engine.workspace.readSnapshotEntry = origReadEntry;
    engine.workspace.detectAndRollbackUnauthorizedWrites = origDetect;
    for (const fixture of registry.calls) fixture.release("[blocked] fixture concluded");
    engine.shutdown();
    await delay(80);
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
