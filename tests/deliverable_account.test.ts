import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import type { AgyAccounts, AgyLaunchProfile } from "../src/core/agy_accounts.js";
import { AdapterRegistry } from "../src/core/adapters/registry.js";
import { MockAdapter } from "../src/core/adapters/mock.js";
import type { AdapterRunInput, AdapterRunResult, WorkerAdapter } from "../src/core/adapters/base.js";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { WorkflowRunner } from "../src/core/workflow.js";

it("runs a mirrored AGY company with its isolated profile and company-bound ledger, and rejects disabled or changed bindings", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poly-deliverable-agy-account-"));
  fs.mkdirSync(path.join(root, ".poly-swarm"), { recursive: true });
  const db = new PolySwarmDB(root);
  const configPath = path.join(root, "backends.json");
  const config = loadPolySwarmConfig(configPath);
  const accountId = createHash("sha256").update("workflow-test@example.invalid").digest("hex").slice(0, 24);
  const companyId = `agy-${accountId}`;
  const otherAccountId = createHash("sha256").update("other-workflow-test@example.invalid").digest("hex").slice(0, 24);
  const otherCompanyId = `agy-${otherAccountId}`;

  // addAgyCompany is the production mirror path: the company is AGY-bound by its
  // stable id, while the generic companies row intentionally has account_id=null.
  db.addAgyCompany(companyId, "Fake isolated workflow account");
  db.addAgyCompany(otherCompanyId, "Other fake account");
  assert.equal(db.getCompany(companyId)?.account_id, null);

  const profile: AgyLaunchProfile = { home: "/fixture/private-agy-home", sandbox: "(version 1)(allow default)" };
  const preparedAccountIds: string[] = [];
  const fakeAccounts = {
    list: () => [],
    assertAvailable(id: string) {
      if (id !== accountId && id !== otherAccountId) throw new Error("Unknown fake account.");
    },
    prepare(id: string) {
      if (id !== accountId && id !== otherAccountId) throw new Error("Unknown fake account.");
      preparedAccountIds.push(id);
      return profile;
    },
  } as unknown as AgyAccounts;

  const registry = new AdapterRegistry();
  const mock = new MockAdapter();
  const captured: AdapterRunInput[] = [];
  const agyAdapter: WorkerAdapter = {
    id: "agy",
    capabilities: mock.capabilities,
    buildCommand: (input) => mock.buildCommand(input),
    checkHealth: async () => ({
      ...(await mock.checkHealth()),
      backend: "agy",
      binary_path: "fixture://mock-agy",
    }),
    runTurn: async (input): Promise<AdapterRunResult> => {
      captured.push(input);
      return mock.runTurn(input);
    },
  };
  const originalGet = registry.get.bind(registry);
  registry.get = ((id) => id === "agy" ? agyAdapter : originalGet(id)) as typeof registry.get;

  const engine = new PolySwarmEngine({ db, config, registry, agyAccounts: fakeAccounts });
  try {
    const staffId = "fake-agy-workflow-seat";
    engine.upsertStaffMember({
      id: staffId,
      name: "Fake isolated AGY reviewer",
      backend: "agy",
      model: "gemini-2.5-pro",
      role: "verifier",
      capability: "verifier",
      company_id: companyId,
    });
    const swarm = await engine.createSwarm({ title: "AGY account attribution fixture", repo_root: root });
    assert.ok(engine.listReadonlyWorkflowStaff(swarm.id).some((seat) => seat.id === staffId));

    const resolved = engine.resolveReadonlyWorkflowStaff(staffId, swarm.id, true);
    assert.equal(resolved.company_id, companyId);
    assert.equal(resolved.agy_profile, profile);
    assert.deepEqual(preparedAccountIds, [accountId]);

    const runner = new WorkflowRunner(engine);
    const definition = (expectedCompany: string) => ({
      description: "AGY account-bound workflow fixture",
      swarm_id: swarm.id,
      phases: [{
        name: "readonly",
        mode: "pipeline" as const,
        steps: [{
          id: "account-check",
          staff_id: staffId,
          expected_company_id: expectedCompany,
          expected_vendor_family: "google",
          prompt: '[MOCK:{"text":"fixture output","actualModel":"gemini-2.5-pro"}]',
        }],
      }],
    });

    const completed = await runner.run(definition(companyId));
    assert.equal(completed.status, "completed", completed.error ?? "workflow did not complete");
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.agyProfile, profile, "the resolved AGY isolation profile reaches AdapterRunInput");
    assert.equal(captured[0]?.companyProfile?.companyId, companyId);
    const turn = db.listWorkerTurns(swarm.id, "wf:account-check")[0];
    assert.equal(turn?.company_id, companyId);
    const usage = db.listSwarmUsageWithTurns(swarm.id)[0];
    assert.equal(usage?.company_id, companyId, "the usage ledger remains attributed to the mirrored AGY company");

    const changedBinding = await runner.run(definition(otherCompanyId));
    assert.equal(changedBinding.status, "failed");
    assert.match(changedBinding.error ?? "", /changed company|Selected AGY/i);
    assert.equal(captured.length, 1, "a changed company binding must fail before invoking the adapter");

    fs.writeFileSync(
      path.join(root, ".poly-swarm", "config.json"),
      JSON.stringify({ backends: { agy: { enabled: false } } }),
      "utf8",
    );
    assert.equal(engine.resolvePolicy({ swarmId: swarm.id, repoRoot: root }).backends.agy?.enabled, false);
    assert.throws(
      () => engine.resolveReadonlyWorkflowStaff(staffId, swarm.id),
      /disabled by the project policy/i,
    );
    const projectDisabled = await runner.run(definition(companyId));
    assert.equal(projectDisabled.status, "failed");
    assert.match(projectDisabled.error ?? "", /disabled by the project policy/i);
    assert.equal(captured.length, 1, "a project-disabled backend must fail before an adapter call");
  } finally {
    engine.shutdown();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
