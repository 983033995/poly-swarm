import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AdapterRegistry } from "../src/core/adapters/registry.js";
import type { AdapterRunInput, WorkerAdapter } from "../src/core/adapters/base.js";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { runGit } from "../src/core/worktree.js";
import { createBuiltinWorkflowDraft } from "../src/shared/deliverable_workflows.js";
import {
  getBusinessRun,
  reassignBusinessStep,
  returnBusinessStep,
  startBusinessRun,
} from "../src/core/business_workflow.js";
import type { BackendId } from "../src/shared/types.js";

function waitUntil(predicate: () => boolean, timeoutMs = 8_000, label = "local workflow fixture"): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started >= timeoutMs) return reject(new Error(`Timed out waiting for ${label}.`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

async function tempRepo(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-business-workflow-"));
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Poly Test"]);
  await runGit(dir, ["config", "user.email", "poly@example.com"]);
  fs.writeFileSync(path.join(dir, "brief.md"), "Customer interviews are linked to source S1.\n");
  await runGit(dir, ["add", "."]);
  await runGit(dir, ["commit", "-m", "fixture"]);
  return dir;
}

class WorkflowFixtureRegistry extends AdapterRegistry {
  readonly calls: Array<{ backend: BackendId; model: string | null | undefined; companyId: string | undefined; prompt: string }> = [];
  readonly actualModels = new Map<string, string>();
  failOptionsOnce = true;
  failChallengeOnce = false;
  emptyMemoOnce = false;

  override get(id: BackendId): WorkerAdapter {
    const base = super.get(id);
    const fixture = super.get("mock");
    const copy = Object.create(Object.getPrototypeOf(base), Object.getOwnPropertyDescriptors(base)) as WorkerAdapter;
    copy.checkHealth = async () => {
      const mockHealth = await fixture.checkHealth();
      return { ...mockHealth, backend: id };
    };
    if (id === "codex" || id === "grok" || id === "trae") {
      copy.runTurn = async (input: AdapterRunInput) => {
        const stepId = input.prompt.match(/\((decision_brief|evidence_scan|options_analysis|market_estimate|independent_challenge|decision_memo)\)/)?.[1] ?? "unknown";
        this.calls.push({
          backend: id,
          model: input.model,
          companyId: input.companyProfile?.companyId,
          prompt: input.prompt,
        });
        if (stepId === "options_analysis" && this.failOptionsOnce) {
          this.failOptionsOnce = false;
          return fixture.runTurn({
            ...input,
            prompt: `[MOCK:{"errorKind":"unknown","errorMessage":"fixture failure"}]`,
          });
        }
        if (stepId === "independent_challenge" && this.failChallengeOnce) {
          this.failChallengeOnce = false;
          return fixture.runTurn({
            ...input,
            prompt: `[MOCK:{"errorKind":"unknown","errorMessage":"challenge fixture failure"}]`,
          });
        }
        const structured = stepId === "decision_memo" ? {
          facts_and_sources: "S1: supplied customer interview evidence.",
          assumptions_and_gaps: "Market conversion is unknown.",
          options_comparison: "Pilot versus defer; compare cost and reversibility.",
          counterarguments: "The interview sample may be unrepresentative.",
          recommendation_and_experiment: "Run a bounded pilot with a stop condition.",
          decision_owner: "Business owner; no approval is implied.",
        } : undefined;
        if (stepId === "decision_memo" && this.emptyMemoOnce && structured) {
          this.emptyMemoOnce = false;
          structured.counterarguments = " ";
        }
        return fixture.runTurn({
          ...input,
          prompt: `[MOCK:${JSON.stringify({
            text: `${stepId} result`,
            actualModel: this.actualModels.get(stepId),
            ...(structured ? { structured } : {}),
          })}]`,
        });
      };
    }
    return copy;
  }
}

describe("business deliverable workflow", () => {
  it("pins real staff accounts, keeps the failed phase settled, and returns only dependent phases", async () => {
    const repo = await tempRepo();
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "poly-business-data-"));
    const config = loadPolySwarmConfig("/nonexistent-poly-business-config");
    const registry = new WorkflowFixtureRegistry();
    const db = new PolySwarmDB(data);
    const engine = new PolySwarmEngine({ db, config, registry });
    try {
      db.upsertCompany({ id: "codex-review-co", backend: "codex", name: "OpenAI reviewer", vendor_family: "openai", default_model: "gpt-6.1-terra" });
      db.upsertCompany({ id: "grok-research-co", backend: "grok", name: "xAI research", vendor_family: "xai", default_model: "grok-4.7" });
      engine.upsertStaffMember({ id: "research-grok", name: "Research", backend: "grok", model: "grok-4.7", role: "researcher", capability: "research", company_id: "grok-research-co" });
      engine.upsertStaffMember({ id: "architect-grok", name: "Analyst", backend: "grok", model: "grok-4.7", role: "researcher", capability: "architect", company_id: "grok-research-co" });
      engine.upsertStaffMember({ id: "challenge-codex", name: "Challenger", backend: "codex", model: "gpt-6.1-terra", role: "researcher", capability: "verifier", company_id: "codex-review-co" });
      engine.upsertStaffMember({ id: "architect-codex", name: "Decision lead", backend: "codex", model: "gpt-6.1-terra", role: "researcher", capability: "architect", company_id: "codex-review-co" });
      const swarm = await engine.createSwarm({ title: "Business workflow fixture", repo_root: repo });
      const draft = createBuiltinWorkflowDraft("business_decision", "Bounded channel pilot");
      draft.objective = "Decide whether to run a small channel pilot.";
      draft.audience = "Business owner";
      draft.materials = [{ label: "S1", content: "Customer interviews support interest, without conversion data." }];
      draft.acceptance = ["Separate evidence and assumptions.", "Do not imply approval."];
      draft.steps.find((step) => step.id === "independent_challenge")!.staff_id = "challenge-codex";
      db.setAppKv(`deliverable_draft:${swarm.id}`, { draft, revision: 4 });

      const first = startBusinessRun(engine, swarm.id, draft, "request-1", 4);
      assert.equal(first.steps.find((step) => step.id === "independent_challenge")?.staff_id, "challenge-codex");
      assert.equal(first.steps.find((step) => step.id === "market_estimate")?.status, "skipped");
      await waitUntil(() => getBusinessRun(engine, swarm.id)?.status === "failed");
      let run = getBusinessRun(engine, swarm.id)!;
      assert.equal(run.steps.find((step) => step.id === "evidence_scan")?.status, "completed");
      assert.equal(run.steps.find((step) => step.id === "options_analysis")?.status, "failed");
      assert.equal(run.steps.find((step) => step.id === "independent_challenge")?.status, "queued");
      assert.equal(registry.calls.some((call) => call.backend === "grok" && call.companyId === "grok-research-co" && call.model === "grok-4.7"), true);

      const returned = returnBusinessStep(engine, swarm.id, run.id, "options_analysis", "Show the calculation inputs.", run.revision);
      assert.equal(returned.steps.find((step) => step.id === "evidence_scan")?.status, "completed");
      assert.equal(returned.steps.find((step) => step.id === "evidence_scan")?.stale, false);
      await waitUntil(() => getBusinessRun(engine, swarm.id)?.status === "completed");
      run = getBusinessRun(engine, swarm.id)!;
      assert.equal(run.steps.find((step) => step.id === "decision_memo")?.status, "completed");
      assert.match(registry.calls.find((call) => call.prompt.includes("Return request to address"))?.prompt ?? "", /Show the calculation inputs/);

      const staleRevision = run.revision - 1;
      assert.throws(() => returnBusinessStep(engine, swarm.id, run.id, "evidence_scan", "stale", staleRevision), /changed/);
      db.setAppKv(`deliverable_draft:${swarm.id}`, { draft: { ...draft, title: "New draft, not this run" }, revision: 5 });
      const secondReturn = returnBusinessStep(engine, swarm.id, run.id, "evidence_scan", "Use only S1.", run.revision);
      assert.equal(secondReturn.steps.find((step) => step.id === "options_analysis")?.status, "completed");
      assert.equal(secondReturn.steps.find((step) => step.id === "options_analysis")?.stale, false);
      assert.equal(secondReturn.steps.find((step) => step.id === "independent_challenge")?.status, "queued");
      await waitUntil(() => getBusinessRun(engine, swarm.id)?.status === "completed");
      run = getBusinessRun(engine, swarm.id)!;
      assert.equal(run.draft_revision, 4);
      assert.equal(run.steps.find((step) => step.id === "options_analysis")?.attempt, 2);
      assert.equal(run.steps.find((step) => step.id === "evidence_scan")?.attempt, 2);
      assert.equal(run.steps.find((step) => step.id === "independent_challenge")?.attempt, 2);
      assert.equal(run.steps.find((step) => step.id === "decision_memo")?.output_history.length, 2);

      registry.emptyMemoOnce = true;
      const changedDraft = { ...draft, title: "New draft, not this run" };
      const invalidMemo = startBusinessRun(engine, swarm.id, changedDraft, "request-2", 5);
      await waitUntil(() => getBusinessRun(engine, swarm.id)?.status === "failed");
      run = getBusinessRun(engine, swarm.id)!;
      assert.equal(run.id, invalidMemo.id);
      assert.match(run.steps.find((step) => step.id === "decision_memo")?.error ?? "", /section 'counterarguments' is empty/);
    } finally {
      engine.shutdown();
      db.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(data, { recursive: true, force: true });
    }
  });

  it("reassigns one step using actual completed vendors when its other seats cool down", async () => {
    const repo = await tempRepo();
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "poly-business-reassign-"));
    const config = loadPolySwarmConfig("/nonexistent-poly-business-reassign-config");
    const registry = new WorkflowFixtureRegistry();
    registry.actualModels.set("evidence_scan", "grok-4.7");
    registry.actualModels.set("options_analysis", "grok-4.7");
    registry.failOptionsOnce = false;
    registry.failChallengeOnce = true;
    const db = new PolySwarmDB(data);
    const engine = new PolySwarmEngine({ db, config, registry });
    try {
      db.upsertCompany({ id: "codex-co", backend: "codex", name: "OpenAI", vendor_family: "openai", default_model: "gpt-6.1-terra" });
      db.upsertCompany({ id: "grok-co", backend: "grok", name: "xAI", vendor_family: "xai", default_model: "grok-4.7" });
      db.upsertCompany({ id: "trae-co", backend: "trae", name: "ByteDance", vendor_family: "bytedance", default_model: "trae-auto" });
      engine.upsertStaffMember({ id: "research-grok", name: "Research", backend: "grok", model: "grok-4.7", role: "researcher", capability: "research", company_id: "grok-co" });
      engine.upsertStaffMember({ id: "analyst-grok", name: "Analyst", backend: "grok", model: "grok-4.7", role: "researcher", capability: "architect", company_id: "grok-co" });
      engine.upsertStaffMember({ id: "challenge-codex", name: "OpenAI verifier", backend: "codex", model: "gpt-6.1-terra", role: "verifier", capability: "verifier", company_id: "codex-co" });
      engine.upsertStaffMember({ id: "challenge-trae", name: "ByteDance verifier", backend: "trae", model: "trae-auto", role: "verifier", capability: "verifier", company_id: "trae-co" });
      engine.upsertStaffMember({ id: "challenge-grok", name: "xAI verifier", backend: "grok", model: "grok-4.7", role: "verifier", capability: "verifier", company_id: "grok-co" });
      engine.upsertStaffMember({ id: "architect-codex", name: "Decision lead", backend: "codex", model: "gpt-6.1-terra", role: "researcher", capability: "architect", company_id: "codex-co" });
      const swarm = await engine.createSwarm({ title: "Actual vendor reassignment fixture", repo_root: repo });
      const draft = createBuiltinWorkflowDraft("business_decision", "Reassign the challenge step");
      draft.objective = "Select a bounded pilot based only on supplied evidence.";
      draft.materials = [{ label: "S1", content: "Customer interviews show interest; conversion data is absent." }];
      draft.acceptance = ["Separate fact from assumption."];
      draft.steps.find((step) => step.id === "independent_challenge")!.staff_id = "challenge-codex";
      db.setAppKv(`deliverable_draft:${swarm.id}`, { draft, revision: 1 });

      startBusinessRun(engine, swarm.id, draft, "actual-vendor-request", 1);
      await waitUntil(() => getBusinessRun(engine, swarm.id)?.status === "failed", 8_000, "actual-vendor run failure");
      let run = getBusinessRun(engine, swarm.id)!;
      assert.equal(db.getLatestWorkerTurn(swarm.id, "wf:evidence_scan")?.actual_model, "grok-4.7");
      assert.equal(run.steps.find((step) => step.id === "evidence_scan")?.actual_model, "grok-4.7");
      assert.equal(run.steps.find((step) => step.id === "evidence_scan")?.vendor_family, "xai");
      assert.equal(run.steps.find((step) => step.id === "options_analysis")?.vendor_family, "xai");
      assert.equal(run.steps.find((step) => step.id === "independent_challenge")?.status, "failed");

      engine.upsertStaffMember({ id: "research-grok", name: "Research moved after the run", backend: "codex", model: "gpt-6.1-terra", role: "researcher", capability: "research", company_id: "codex-co" });
      engine.upsertStaffMember({ id: "analyst-grok", name: "Analyst moved after the run", backend: "codex", model: "gpt-6.1-terra", role: "researcher", capability: "architect", company_id: "codex-co" });
      db.updateCompany("grok-co", { cooldown_until: Date.now() + 60_000 });
      run = reassignBusinessStep(engine, swarm.id, run.id, "decision_memo", "architect-codex", run.revision);
      assert.throws(
        () => {
          const latest = getBusinessRun(engine, swarm.id)!;
          reassignBusinessStep(engine, swarm.id, latest.id, "independent_challenge", "challenge-grok", latest.revision);
        },
        (error: unknown) => error instanceof Error && "status" in error && error.status === 409,
      );
      const reassigned = reassignBusinessStep(engine, swarm.id, run.id, "independent_challenge", null, run.revision);
      assert.equal(reassigned.steps.find((step) => step.id === "independent_challenge")?.staff_id, "challenge-codex");
      assert.equal(reassigned.steps.find((step) => step.id === "evidence_scan")?.staff_id, "research-grok");
      assert.equal(reassigned.steps.find((step) => step.id === "options_analysis")?.staff_id, "analyst-grok");

      returnBusinessStep(engine, swarm.id, run.id, "independent_challenge", "Use an available independent seat.", reassigned.revision);
      await waitUntil(() => {
        const status = getBusinessRun(engine, swarm.id)?.status;
        return status !== "running";
      }, 8_000, "reassigned run settlement");
      run = getBusinessRun(engine, swarm.id)!;
      assert.equal(run.status, "completed", JSON.stringify(run));
      assert.equal(run.steps.find((step) => step.id === "independent_challenge")?.staff_id, "challenge-codex");
      assert.equal(run.steps.find((step) => step.id === "independent_challenge")?.vendor_family, "openai");
    } finally {
      engine.shutdown();
      db.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(data, { recursive: true, force: true });
    }
  });
});
