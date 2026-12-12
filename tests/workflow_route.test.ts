import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { it } from "node:test";
import { MockAdapter } from "../src/core/adapters/mock.js";
import { AdapterRegistry } from "../src/core/adapters/registry.js";
import type { AdapterRunInput, WorkerAdapter } from "../src/core/adapters/base.js";
import { hasLiveDeliverableRun } from "../src/core/business_workflow.js";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { deliverableTaskDraftKey } from "../src/core/deliverable_defaults.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { decideWorkflowRoute, type WorkflowIntent } from "../src/core/workflow_intent.js";
import { runGit } from "../src/core/worktree.js";
import { createCommitCalibrationExecutor, makeTestCliBinary, qualifyTestAuthorCommit, runTestGitAddCommit } from "./helpers/commit_qualification.js";
import { workflowRouteWaveKey } from "../src/shared/workflow_route.js";
import { deliverableAction, teamWorkflowDefaultAction } from "../src/server/deliverable_actions.js";
import { WORKFLOW_ROUTE_REQUEST, workflowRouteAction } from "../src/server/workflow_route_actions.js";
import type { BackendId } from "../src/shared/types.js";

const intent = (kind: WorkflowIntent["kind"], scope: WorkflowIntent["scope"], overrides: Partial<WorkflowIntent> = {}): WorkflowIntent => ({
  kind, scope, reason: "The stated deliverable is the routing evidence.", deliverable: "Expected artifact", risk: "normal", ...overrides,
});

it("validates structured intent for diagnosis, explicit changes, user decisions, and content", () => {
  const edit = { quote: "直接修复接口", source: "direct_request" as const };
  const cases = [
    ["调查 API 慢的原因", intent("research", "read_only"), { workflow_id: "analysis_research" }],
    ["分析代码，不要做改动", intent("research", "read_only"), { workflow_id: "analysis_research" }],
    ["技术选型报告", intent("research", "read_only"), { workflow_id: "analysis_research" }],
    ["给出商业试点建议", intent("business_decision", "read_only"), { workflow_id: "business_decision" }],
    ["直接修复接口", intent("software_change", "repository_edit", { write_evidence: edit }), { workflow_id: "reviewed_change" }],
    ["查清病因后直接修复接口", intent("software_change", "repository_edit", { write_evidence: edit }), { workflow_id: "reviewed_change" }],
    ["比较完后等我定，再改", intent("software_change", "after_decision"), { workflow_id: "analysis_research", next_workflow_id: "reviewed_change" }],
    ["拿不准是否要改", intent("unclear", "unclear"), { workflow_id: null, blocker: "clarify" }],
    ["看看这个接口", intent("software_change", "read_only"), { workflow_id: null, blocker: "clarify" }],
    ["看看这个接口", intent("software_change", "repository_edit", { write_evidence: edit }), { workflow_id: "reviewed_change", blocker: "confirm_write" }],
    ["带代码示例的文章", intent("article", "read_only"), { workflow_id: "article_writing" }],
    ["拍短视频，先做分镜", intent("short_video", "read_only"), { workflow_id: "short_video_plan" }],
    ["直接修复接口", intent("software_change", "repository_edit", { risk: "high", write_evidence: edit }), { workflow_id: "reviewed_change", blocker: "confirm_write" }],
    ["确认直接修复接口", intent("software_change", "repository_edit", { risk: "high", write_evidence: { ...edit, source: "confirmation" } }), { workflow_id: "reviewed_change" }],
  ] as const;
  for (const [request, structured, expected] of cases) assert.deepEqual(decideWorkflowRoute(request, structured), expected, request);
});

class RouteFixtureRegistry extends AdapterRegistry {
  calls: AdapterRunInput[] = [];
  probes = 0;
  holdResearch?: Promise<void>;
  constructor(
    readonly adapter = new MockAdapter(),
    readonly binaryPath = process.execPath,
    readonly calibrator = createCommitCalibrationExecutor(),
  ) { super(); }
  override get(id: BackendId): WorkerAdapter {
    if (id !== "codex" && id !== "grok") return super.get(id);
    return {
      id, capabilities: this.adapter.capabilities, buildCommand: (input) => this.adapter.buildCommand(input),
      checkHealth: async () => { this.probes++; return { ...await this.adapter.checkHealth(), backend: id,
        installed: 1, binary_path: this.binaryPath, version: "route-fixture-cli 1.0", active_protocol: "headless_cli" }; },
      runTurn: async (input) => {
        this.calls.push(input);
        if (input.mode === "readonly") await this.holdResearch;
        if (input.mode === "write" && id === "codex") {
          const probe = input.prompt.match(/\b(poly-swarm-capability-[0-9a-f]{24}\.txt)\b/)?.[1];
          if (probe) {
            const calibrationText = await this.calibrator.execute(input);
            const calibrationResult = `[MOCK:${JSON.stringify({ text: calibrationText, sessionId: this.calibrator.sessionId })}]`;
            return { ...await this.adapter.runTurn({ ...input, prompt: calibrationResult }), toolCallsCount: 4 };
          }
          fs.mkdirSync(path.dirname(path.join(input.cwd, "src", "route-implementation.txt")), { recursive: true });
          fs.writeFileSync(path.join(input.cwd, "src", "route-implementation.txt"), "synthetic route fixture\n", "utf8");
          await runTestGitAddCommit(input, "src/route-implementation.txt", "route fixture implementation", "route-author");
          return { ...await this.adapter.runTurn({ ...input, prompt: '[MOCK:{"text":"[done] committed"}]' }), toolCallsCount: 2 };
        }
        if (input.mode === "write") return this.adapter.runTurn({ ...input, prompt: '[MOCK:{"text":"[blocked] fixture intentionally stops at isolated dispatch."}]' });
        const keys = (input.jsonSchema?.required ?? []) as string[];
        const structured = keys.length ? Object.fromEntries(keys.map(key => [key, `fixture sourced evidence for ${key}`])) : undefined;
        return this.adapter.runTurn({ ...input, prompt: `[MOCK:${JSON.stringify({ text: "fixture evidence", structured })}]` });
      },
    };
  }
}

async function until(predicate: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error("Timed out waiting for mock workflow");
}

it("runs readonly research then isolated development on the same team, with preview, ownership and replay gates", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "poly-workflow-route-"));
  const repo = path.join(scratch, "repo");
  const plain = path.join(scratch, "plain");
  fs.mkdirSync(repo); fs.mkdirSync(plain);
  await runGit(repo, ["init", "-b", "main"]);
  await runGit(repo, ["-c", "user.name=Poly Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "fixture"]);
  fs.mkdirSync(path.join(repo, "src"));
  const privateMarker = "WORKFLOW-PRIVATE-EVIDENCE-" + Math.random().toString(36).slice(2);
  fs.writeFileSync(path.join(repo, "src", "route-evidence.txt"), privateMarker + "\n");
  await runGit(repo, ["add", "src/route-evidence.txt"]);
  await runGit(repo, ["-c", "user.name=Poly Test", "-c", "user.email=test@example.invalid", "commit", "-m", "evidence fixture"]);
  const evidenceCommit = (await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim();
  const db = new PolySwarmDB(path.join(scratch, "data"));
  const fakeCli = makeTestCliBinary(scratch);
  const calibrator = createCommitCalibrationExecutor();
  const registry = new RouteFixtureRegistry(new MockAdapter(), fakeCli, calibrator);
  const config = loadPolySwarmConfig(path.join(scratch, "backends.json"));
  config.backends.codex = { ...config.backends.codex, enabled: false };
  const engine = new PolySwarmEngine({ db, config, registry });
  let release = () => {};
  try {
    for (const [backend, company, model, vendor] of [
      ["codex", "codex-fixture", "gpt-6.2-sol", "openai"], ["grok", "grok-fixture", "grok-4.7", "xai"],
    ] as const) {
      const profileDir = path.join(scratch, "isolated-codex");
      if (backend === "codex") fs.mkdirSync(profileDir);
      db.upsertCompany({ id: company, backend, name: company, default_model: model, vendor_family: vendor,
        ...(backend === "codex" ? { profile_dir: profileDir } : {}) });
      db.upsertBackendHealth({ ...await registry.adapter.checkHealth(), backend,
        installed: 1, binary_path: fakeCli, version: "route-fixture-cli 1.0", active_protocol: "headless_cli" });
    }
    engine.upsertStaffMember({ id: "fixture-writer", name: "Writer", backend: "codex", model: "gpt-6.2-sol", company_id: "codex-fixture", role: "author", capability: "author" });
    db.upsertCompany({ id: "codex-shared", backend: "codex", name: "Shared routing fixture", account_id: "account-only",
      default_model: "gpt-6.2-sol", vendor_family: "openai" });
    engine.upsertStaffMember({ id: "fixture-writer-shared", name: "Writer without an isolated directory", backend: "codex",
      model: "gpt-6.2-sol", company_id: "codex-shared", role: "author", capability: "author" });
    const available = await engine.developmentStaff(repo);
    assert.ok(available.some(seat => seat.staff_id === "fixture-writer"));
    assert.ok(!available.some(seat => seat.staff_id === "fixture-writer-shared"),
      "a shared seat cannot inherit a preceding isolated company's cached eligibility");
    // Keep company-isolation coverage above, then make the selected local Codex available
    // so the following blocked preview is specifically missing commit qualification.
    config.backends.codex = { ...config.backends.codex, enabled: true };
    engine.upsertStaffMember({ id: "fixture-review", name: "Reviewer", backend: "grok", model: "grok-4.7", company_id: "grok-fixture", role: "verifier", capability: "verifier" });
    engine.upsertStaffMember({ id: "fixture-research", name: "Researcher", backend: "grok", model: "grok-4.7", company_id: "grok-fixture", role: "researcher", capability: "research" });
    const original = await engine.createSwarm({ title: "Existing conversation", repo_root: repo, conversation_id: "fixture-chat" });
    const teamId = original.team_id!;
    const invoke = (args: Record<string, unknown>) => workflowRouteAction(engine, WORKFLOW_ROUTE_REQUEST.parse(args));
    const base = { conversation_id: "fixture-chat", team_id: teamId, title: "Investigate the interface", repo_root: repo,
      request: "为什么接口慢？给出处和现有证据。", intent: { ...intent("research", "read_only"), confidence: "high" },
    };
    const write = { ...base, title: "Fix the interface", request: "直接修复接口并测试",
      intent: { ...intent("software_change", "repository_edit", {
        write_evidence: { quote: "直接修复接口", source: "direct_request" },
      }), confidence: "high" }, acceptance: ["Interface test covers the observed behavior."],
    };
    const unsupported = await invoke({
      ...base, op: "preview", step_staff: { evidence_scan: "fixture-researcher" },
      worker_inputs: { steps: { evidence_scan: { requires: ["git_read"] } } },
    });
    assert.equal(unsupported.status, "blocked", JSON.stringify(unsupported));
    assert.equal(db.listTeamSwarms(teamId).length, 1, "an incompatible pinned workflow seat must not create a wave");

    const scopedInputs = { steps: { evidence_scan: { sources: [{
      repo: "route-fixture", commit: evidenceCommit, path: "src/route-evidence.txt", first_line: 1, text: privateMarker,
    }] } } };
    const pre = await invoke({ ...base, op: "preview", worker_inputs: scopedInputs });
    assert.ok("preview_id" in pre, JSON.stringify(pre));
    assert.ok(JSON.stringify(pre).includes("suppliedExcerpts"), "preview explains the private evidence without returning its contents");
    assert.ok(!JSON.stringify(pre).includes(privateMarker), "preview receipts never expose private source text");
    assert.equal(pre.workflow_id, "analysis_research");
    assert.equal(registry.probes, 0);
    assert.equal(db.listTeamSwarms(teamId).length, 1);
    assert.equal(db.getSessionBinding("fixture-chat")?.active_swarm_id, original.id);
    assert.deepEqual(db.listWorkers(original.id), []);
    await assert.rejects(invoke({ ...write, op: "preview", repo_root: plain }), /differs/);
    assert.equal((await invoke({ ...base, team_id: undefined, conversation_id: "fresh", op: "preview", repo_root: plain })).status, "ready");
    assert.equal((await invoke({ ...write, team_id: undefined, conversation_id: "fresh", op: "preview", repo_root: plain })).status, "blocked");
    assert.equal((await invoke({ ...write, op: "start", preview_id: "a".repeat(64), request_id: "unconfirmed", intent: { ...write.intent, write_evidence: undefined } })).status, "needs_confirmation");
    assert.equal((await invoke({ ...write, op: "start", preview_id: "a".repeat(64), request_id: "unclear", intent: { ...write.intent, confidence: "low" } })).status, "needs_clarification");
    assert.equal((await invoke({ ...base, op: "start", preview_id: "a".repeat(64), request_id: "article", intent: { ...intent("article", "read_only"), confidence: "high" } })).status, "preview_only");
    assert.equal(db.listTeamSwarms(teamId).length, 1);
    assert.equal(registry.calls.length, 0);

    registry.holdResearch = new Promise<void>(resolve => { release = resolve; });
    const input = { ...base, op: "start", preview_id: pre.preview_id, request_id: "research-round", worker_inputs: scopedInputs };
    const concurrent = await Promise.all([invoke(input), invoke(input)]);
    const res = concurrent.find(r => r.status === "started");
    assert.ok(res, JSON.stringify(concurrent));
    assert.ok("swarm_id" in res && typeof res.swarm_id === "string", JSON.stringify(res));
    assert.ok(concurrent.every(r => r.status === "starting" || ("swarm_id" in r && r.swarm_id === res.swarm_id)));
    const readId = res.swarm_id;
    assert.equal(db.getSwarm(readId)?.team_id, teamId);
    assert.equal(db.listTeamSwarms(teamId).length, 2);
    assert.equal((await invoke({ ...write, op: "preview" })).status, "blocked");
    release();
    const statusInput = { op: "status", request_id: "research-round", conversation_id: "fixture-chat" };
    let status = await invoke(statusInput);
    await until(() => !db.listWorkflows(readId).some(r => r.status === "running") && registry.calls.length >= 3);
    for (let i = 0; i < 100 && !("output" in status); i++) {
      await delay(10); status = await invoke(statusInput);
    }
    assert.ok("output" in status && status.run_status === "completed", JSON.stringify(status));
    assert.ok("run_id" in res && res.run_id);
    assert.equal(status.run_id, res.run_id, "the chat receipt follows the run that this request started");
    assert.match(status.output ?? "", /limitations/);
    assert.ok(registry.calls.every(call => call.mode === "readonly"));
    const privatePrompts = registry.calls.filter(call => call.prompt.includes(privateMarker));
    assert.equal(privatePrompts.length, 1, "private evidence reaches only the assigned evidence_scan step");
    assert.ok(!JSON.stringify(status).includes(privateMarker), "status and run receipts never echo private source contents");
    await assert.rejects(invoke({ ...statusInput, conversation_id: "other-chat" }), /not found/);
    await assert.rejects(invoke({ ...input, title: "Changed idempotent launch" }), /different launch/);
    await engine.finishSwarm(readId);
    assert.equal(db.getTeam(teamId)?.status, "paused");

    const techPreview = await invoke({ ...write, op: "preview" });
    assert.equal(techPreview.status, "blocked", JSON.stringify(techPreview));
    assert.equal(registry.probes, 0, "missing qualification blocks preview without probing a provider");
    assert.equal(db.listTeamSwarms(teamId).length, 2, "missing qualification does not create a work wave");
    const calibration = await qualifyTestAuthorCommit(engine, {
      swarmId: original.id,
      staffId: "fixture-writer",
      workspaceMode: "branch",
    });
    assert.equal(calibration.backend, "codex");
    assert.deepEqual(calibrator.observedSessionIds, [null, calibrator.sessionId]);

    const qualifiedTechPreview = await invoke({ ...write, op: "preview" });
    assert.ok("preview_id" in qualifiedTechPreview, JSON.stringify(qualifiedTechPreview));
    const blocked = teamWorkflowDefaultAction(engine, { op: "save", team_id: teamId, workflow_id: "reviewed_change", enabled: false, expected_revision: 0 });
    assert.equal(blocked.enabled, false);
    const techInput = { ...write, op: "start", request_id: "write-round", preview_id: qualifiedTechPreview.preview_id };
    assert.equal((await invoke(techInput)).status, "blocked");
    assert.equal(db.listTeamSwarms(teamId).length, 2);
    teamWorkflowDefaultAction(engine, { op: "save", team_id: teamId, workflow_id: "reviewed_change", enabled: true, expected_revision: 1 });
    await assert.rejects(invoke(techInput), /Preview the request again/);
    const stale = await invoke({ ...write, op: "preview" });
    assert.ok("preview_id" in stale && "workspace_sha" in stale);
    assert.match(String(stale.workspace_sha), /^[a-f0-9]{40}$/);
    fs.writeFileSync(path.join(repo, "src", "route-evidence.txt"), privateMarker + "\nupdated-after-preview\n");
    await runGit(repo, ["add", "src/route-evidence.txt"]);
    await runGit(repo, ["-c", "user.name=Poly Test", "-c", "user.email=test@example.invalid", "commit", "-m", "move reviewed base"]);
    await assert.rejects(invoke({ ...techInput, preview_id: stale.preview_id }), /Preview the request again|workspace commit changed/i);
    const fresh = await invoke({ ...write, op: "preview" });
    assert.ok("preview_id" in fresh && "workspace_sha" in fresh);
    const tech = await invoke({ ...techInput, preview_id: fresh.preview_id });
    assert.ok("swarm_id" in tech && typeof tech.swarm_id === "string" && tech.status === "started", JSON.stringify(tech));
    assert.equal(db.getSwarm(tech.swarm_id)?.team_id, teamId);
    assert.notEqual(tech.swarm_id, readId);
    assert.equal(db.getAppKv(deliverableTaskDraftKey(tech.swarm_id)), null);
    assert.equal(db.getAppKv<{ workflow_id: string }>(workflowRouteWaveKey(tech.swarm_id))?.workflow_id, "reviewed_change");
    assert.equal((await deliverableAction(engine, { op: "get", swarm_id: tech.swarm_id })).route?.workflow_id, "reviewed_change");
    assert.equal(db.getAppKv(deliverableTaskDraftKey(tech.swarm_id)), null);
    const seats = db.listWorkers(tech.swarm_id);
    const writer = seats.find(seat => seat.role === "author");
    assert.ok(writer && writer.workspace_mode !== "inherit" && writer.workspace_path !== repo && writer.worktree_branch);
    assert.ok(seats.some(seat => seat.role === "verifier" && seat.workspace_mode === "inherit"));
    const workflowWriteCalls = () => registry.calls.filter(call => call.mode === "write" && !/poly-swarm-capability-[0-9a-f]{24}\.txt/.test(call.prompt));
    await until(() => workflowWriteCalls().length > 0 &&
      !db.listWorkers(tech.swarm_id!).some(worker => worker.state === "working"));
    assert.ok(workflowWriteCalls()[0]?.cwd.includes(".poly-swarm"));
    assert.ok(registry.probes > 0, "the controlled capability calibration verified the selected test CLI before dispatch");
    assert.equal((await invoke(statusInput)).status, "started");
  } finally {
    release();
    try {
      await until(() => db.listSwarms().every(wave => !hasLiveDeliverableRun(engine, wave.id) &&
        !db.listWorkers(wave.id).some(worker => worker.state === "working")));
    } finally { engine.shutdown(); db.close(); fs.rmSync(scratch, { recursive: true, force: true }); }
  }
});
