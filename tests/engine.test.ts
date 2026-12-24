import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { AdapterRunInput, AdapterRunResult, WorkerAdapter } from "../src/core/adapters/base.js";
import { AdapterRegistry, REAL_BACKEND_IDS } from "../src/core/adapters/registry.js";
import { AgyAccounts } from "../src/core/agy_accounts.js";
import { buildTerminalTakeover, shellSingleQuote } from "../src/core/terminal_takeover.js";
import type { ApprovalOptionItem, BackendId, SwarmRecord, WorkerRecord } from "../src/shared/types.js";
import { loadPolySwarmConfig, type PolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine, WORKBENCH_HEARTBEAT_TTL_MS, truncateUtf8Bytes } from "../src/core/engine.js";
import { resolveDispatchPolicy, resolveWorkerDispatch } from "../src/core/policy.js";
import { EAST_ASIAN_AVATAR_IDS } from "../src/shared/avatars.js";
import { StallWatchdog } from "../src/core/watchdog.js";
import { WorkflowRunner } from "../src/core/workflow.js";
import { runGit, WorkspaceManager } from "../src/core/worktree.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function initTempRepo(prefix = "poly-eng-repo-"): Promise<string> {
  const dir = makeTempDir(prefix);
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Poly Test"]);
  await runGit(dir, ["config", "user.email", "poly@example.com"]);
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

interface MockApprovalDirective {
  approvals?: Array<{
    title: string;
    actionKind?: string;
    preview?: string;
    toolName?: string;
    rawTargetPaths?: string[];
    options?: ApprovalOptionItem[];
  }>;
}

function stripApprovalsFromPrompt(prompt: string, directive: MockApprovalDirective): string {
  const rest: MockApprovalDirective = { ...directive };
  delete rest.approvals;
  const json = JSON.stringify(rest);
  const marker = "[MOCK:";
  const idx = prompt.lastIndexOf(marker);
  if (idx < 0) return json;
  const start = prompt.indexOf("{", idx);
  if (start < 0) return json;
  let depth = 0;
  let end = -1;
  for (let i = start; i < prompt.length; i += 1) {
    if (prompt[i] === "{") depth += 1;
    else if (prompt[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) return json;
  return `${prompt.slice(0, start)}${json}${prompt.slice(end)}`;
}

function parseMockJson(prompt: string): MockApprovalDirective {
  const marker = "[MOCK:";
  const idx = prompt.lastIndexOf(marker);
  if (idx < 0) return {};
  const start = prompt.indexOf("{", idx);
  if (start < 0) return {};
  let depth = 0;
  let end = -1;
  for (let i = start; i < prompt.length; i += 1) {
    if (prompt[i] === "{") depth += 1;
    else if (prompt[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) return {};
  try {
    return JSON.parse(prompt.slice(start, end)) as MockApprovalDirective;
  } catch {
    return {};
  }
}

function installApprovalMock(engine: PolySwarmEngine): void {
  const registry = (engine as unknown as { registry: AdapterRegistry }).registry;
  const orig = registry.get.bind(registry);
  registry.get = ((id: BackendId): WorkerAdapter => {
    const real = orig(id);
    if (id !== "mock") return real;
    return {
      ...real,
      async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
        const directive = parseMockJson(input.prompt);
        if (directive.approvals?.length && input.approvalBridge) {
          for (const item of directive.approvals) {
            const options = item.options ?? [
              { option_id: "allow-once", label: "Allow once", kind: "allow_once" },
              { option_id: "reject-once", label: "Reject", kind: "reject_once" },
            ];
            const resolution = await input.approvalBridge.requestApproval({
              rpcId: `rpc-${item.title}`,
              connectionId: "mock-conn",
              toolName: item.toolName ?? "Bash",
              actionKind: item.actionKind ?? "execute",
              title: item.title,
              preview: item.preview ?? item.title,
              rawTargetPaths: item.rawTargetPaths,
              options,
            }, input.signal);
            input.onEvent({ kind: "tool_result", title: item.title, content: resolution.decision });
            if (resolution.decision !== "allow_once") {
              return {
                ok: false,
                outputText: "",
                sessionId: input.sessionId ?? "mock-denied",
                errorKind: resolution.decision === "cancelled" ? "cancelled" : "permission_denied",
                errorMessage: `approval ${resolution.decision}`,
                usage: { accuracy: "exact", input_tokens: 1, output_tokens: 0, total_tokens: 1, cost_usd: 0 },
                durationMs: 1,
                toolCallsCount: 1,
                exitCode: 1,
              };
            }
            input.approvalBridge.markDelivery?.(resolution.approvalId, "sent");
          }
          return real.runTurn({
            ...input,
            approvalBridge: undefined,
            prompt: stripApprovalsFromPrompt(input.prompt, directive),
          });
        }
        return real.runTurn(input);
      },
    };
  }) as AdapterRegistry["get"];
}

function takeoverSwarm(repo: string): SwarmRecord {
  return {
    id: "swarm-takeover",
    title: "takeover",
    repo_root: repo,
    base_branch: "main",
    status: "active",
    plan_json: null,
    created_at: 1,
    updated_at: 1,
  };
}

function takeoverWorker(repo: string, patch: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    id: "worker-takeover",
    swarm_id: "swarm-takeover",
    name: "dev",
    role: "author",
    capability: "author",
    backend: "codex",
    model: null,
    effort: null,
    state: "waiting",
    workspace_mode: "share",
    workspace_path: repo,
    worktree_branch: null,
    session_id: "ses-1",
    needs_handoff: 0,
    auto_fallback: 0,
    review_of: null,
    channels_json: "[]",
    last_read_seq: 0,
    last_post_seq: 0,
    last_error: null,
    created_at: 1,
    updated_at: 1,
    ...patch,
  };
}

async function waitForCondition(fn: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("PolySwarmEngine, StallWatchdog, and WorkflowRunner", () => {
  it("binds only the four default AGY employees to an enabled main company", () => {
    const dir = makeTempDir("poly-staff-defaults-");
    const db = new PolySwarmDB(dir);
    const first = "agy-" + "a".repeat(24);
    const main = "agy-" + "b".repeat(24);
    db.addAgyCompany(first, "主账号 · 已停用");
    db.disableAgyCompany(first);
    db.addAgyCompany(main, "主号 · 默认");
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(path.join(dir, "backends.json")) });
    try {
      const roster = engine.getStaffRoster();
      assert.equal(roster.length, 13);
      assert.ok(roster.every((member) => member.builtin && member.enabled));
      assert.deepEqual(roster.filter((member) => member.company_id).map(({ id, company_id }) => [id, company_id]), [
        ["agy-orch-neon", main], ["agy-orch-carbon", main], ["agy-neon", main], ["agy-carbon", main],
      ]);
      const tara = roster.find((member) => member.id === "trae-auto");
      assert.ok(tara);
      assert.equal(tara.backend, "trae");
      assert.equal(tara.model, "auto");
      assert.equal(tara.effort, null);
      assert.equal(tara.identity_id, "devops-sre");
      assert.equal(tara.capability, "enterprise");
      db.disableAgyCompany(main);
      assert.ok(engine.resetStaffRoster().every((member) => member.company_id === null));
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("falls back to the employee's execution role for stale templates but rejects invalid explicit identity", async () => {
    const dir = makeTempDir("poly-staff-stale-identity-");
    const repo = await initTempRepo();
    const fake = path.join(dir, "fake-trae");
    fs.writeFileSync(fake, `#!/bin/sh
if [ "$1" = --version ]; then echo fixture; exit 0; fi
[ "$1" = exec ] && [ "$2" = --json ] && [ "$6" = -s ] && [ "$7" = read-only ] || exit 2
cat >/dev/null
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Fixture review."}}'
`, { mode: 0o700 });
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { command: fake, enabled: id === "trae" }]));
    config.identities = { "disabled-review": { base_role: "verifier", enabled: false } };
    const db = new PolySwarmDB(dir);
    const engine = new PolySwarmEngine({ db, config });
    const missing = "missing-review";
    try {
      const swarm = await engine.createSwarm({ title: "Stale staff templates", repo_root: repo });
      for (const [name, identity] of [["stale", missing], ["disabled", "disabled-review"]] as const) {
        const staffId = "staff-" + name;
        engine.upsertStaffMember({
          id: staffId, name, backend: "trae", model: "auto", role: "verifier", identity_id: identity,
        });
        const { worker } = await engine.addWorker({ swarm_id: swarm.id, name, staff_id: staffId, brief: "Review fixture." });
        assert.equal(worker.staff_id, staffId);
        assert.equal(worker.identity_id, "verifier");
        assert.equal(worker.role, "verifier");
        assert.equal(worker.workspace_mode, "inherit");
        await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, name)?.status === "completed");
        assert.equal(db.listStaffPerformance().find((item) => item.staff_id === staffId)?.completed_turns, 1);
      }
      await assert.rejects(() => engine.addWorker({
        swarm_id: swarm.id, name: "explicit", staff_id: "staff-stale", identity: missing, brief: "Invalid identity fixture.",
      }), /Unknown dispatch identity/);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("does not impose a Git verdict on an unbound verifier assessing supplied scenarios", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-advisory-"));
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig("/nonexistent-path") });
    try {
      const swarm = await engine.createSwarm({ title: "Scenario analysis", repo_root: repo });
      const { worker, brief_message } = await engine.addWorker({
        swarm_id: swarm.id, name: "observer", backend: "mock", role: "verifier", workspace_mode: "inherit",
        brief: "Assess temporal sampling from the supplied examples only. Do not open files.",
      });
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, worker.name)?.status === "completed");
      const { prompt } = (engine as unknown as { buildWorkerPrompt(s: typeof swarm, w: typeof worker, t: typeof brief_message): {prompt: string} })
        .buildWorkerPrompt(swarm, worker, brief_message);
      assert.match(prompt, /STRICT READONLY VERIFIER RULE/);
      assert.match(prompt, /no Git commit is required.*\[done\]/);
      assert.match(prompt, /formal verdict is requested without a bound target.*\[blocked\]/);
      assert.doesNotMatch(prompt, /FIRST-ROUND REVIEW|Bind your review to the single/);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("warns in an isolated worker brief when the main workspace has uncommitted changes", async () => {
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-dirty-isolation-");
    const db = new PolySwarmDB(dir);
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
    const engine = new PolySwarmEngine({ db, config });
    try {
      const swarm = await engine.createSwarm({ title: "Dirty isolation warning", repo_root: repo });
      fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
      const { worker, brief_message } = await engine.addWorker({
        swarm_id: swarm.id, name: "isolated", backend: "mock", role: "author", workspace_mode: "share",
        brief: "Check the committed fixture.",
      });
      assert.match(brief_message.text, /【工作区提示】[^\n]*HEAD/);
      assert.match(brief_message.text, /^@isolated Check the committed fixture\./);
      assert.equal(fs.readFileSync(path.join(worker.workspace_path, "app.ts"), "utf8"), "export const v = 1;\n");
      assert.equal(fs.readFileSync(path.join(repo, "app.ts"), "utf8"), "export const v = 2;\n");
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, "isolated")?.status === "completed");
      // Cold recovery after intervening board traffic still gets the original assigned scope.
      for (let n = 0; n < 45; n++) db.postBoardMessage({ swarm_id: swarm.id, sender: "coordinator", text: `context-${n} ${"多".repeat(1500)}` });
      const trigger = db.postBoardMessage({ swarm_id: swarm.id, sender: "coordinator", text: "Resume from checked state." }).message;
      const cold = { ...db.getWorker(swarm.id, worker.name)!, session_id: null, needs_handoff: 1, last_read_seq: trigger.seq - 1 };
      const prompt = (engine as unknown as { buildWorkerPrompt(s: typeof swarm, w: typeof cold, t: typeof trigger): {prompt: string} })
        .buildWorkerPrompt(swarm, cold, trigger).prompt;
      assert.match(prompt, /Original assignment .*Check the committed fixture/s);
      assert.match(prompt, /Current Trigger Message .*Resume from checked state/s);
      assert.equal(prompt.split("Resume from checked state.").length, 2);
      assert.match(prompt, /Recent visible history: 3\/39 .*omitted/);
      assert.match(prompt, /context-44 .*\[truncated\]/);
      assert.doesNotMatch(prompt, /context-41 |�/);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("uses the optional account helper before seeding a bound AGY profile", { skip: process.platform !== "darwin" }, async () => {
    const dataDir = makeTempDir("agy-managed-profile-");
    const source = path.join(dataDir, "real-accounts");
    fs.mkdirSync(source, { mode: 0o700 });
    const email = "managed@example.invalid";
    const id = createHash("sha256").update(email).digest("hex").slice(0, 24);
    const saved = path.join(source, id + ".json");
    fs.writeFileSync(saved, JSON.stringify({ id, email, verifiedAt: "2026-01-01T00:00:00Z", credential: { refresh_token: "fixture-original" } }), { mode: 0o600 });
    const standalone = new AgyAccounts(dataDir, source, "off");
    const getToken = (home: string) => JSON.parse(fs.readFileSync(path.join(home, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8"));
    assert.equal(getToken((await standalone.prepareForLaunch(id)).home).token.refresh_token, "fixture-original");
    const helper = path.join(dataDir, "auth-helper.cjs");
    fs.writeFileSync(helper, `
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const [action,id] = process.argv.slice(2);
assert.equal(action,"refresh");
assert.equal(id,${JSON.stringify(id)});
assert.equal(process.env.HTTPS_PROXY,"http://example.invalid:4567");
const file=path.join(process.env.PLUGIN_DATA,"real-accounts",id+".json");
const a=JSON.parse(fs.readFileSync(file));
a.credential.refresh_token="fixture-rotated";
a.verifiedAt="2026-01-02T00:00:00Z";
fs.writeFileSync(file,JSON.stringify(a));
`, { mode: 0o600 });
    const managed = new AgyAccounts(dataDir, source, helper);
    assert.equal(getToken((await managed.prepareForLaunch(id, { HTTPS_PROXY: "http://example.invalid:4567" })).home).token.refresh_token, "fixture-rotated");
    fs.writeFileSync(helper, 'process.stderr.write("reauthorization_required\\n");process.exit(1);');
    await assert.rejects(managed.prepareForLaunch(id), /Authorize this account again/);
  });

  it("returns the other model catalogs while a single backend stalls", async (t) => {
    const dir = makeTempDir("poly-catalog-timeout-");
    const db = new PolySwarmDB(dir);
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(path.join(dir, "config.json")) });
    try {
      // Model discovery is local-fixture only; no installed vendor binary is invoked.
      t.mock.method(engine.registry, "get", (id: string) => ({
        listAvailableModels: () => id === "agy" ? new Promise(() => {})
          : Promise.resolve([{ id: "fixture-model", label: "fixture model", source: "detected" }]),
      }));
      const catalogs = await engine.listAllBackendModels(true);
      assert.ok(catalogs.agy?.some(m => m.source === "fallback"));
      assert.ok(catalogs.codex?.some(m => m.id === "fixture-model" && m.source === "detected"));
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("migrates legacy seats and keeps AGY company settings, execution and usage separate", { skip: process.platform !== "darwin" }, async () => {
    const dataDir = makeTempDir("poly-agy-");
    const source = fs.realpathSync(makeTempDir("poly-agy-vault-"));
    const repo = await initTempRepo();
    const ids = ["fixture-a", "fixture-b"].map((name) => {
      const email = `${name}@example.invalid`;
      const id = createHash("sha256").update(email).digest("hex").slice(0, 24);
      fs.writeFileSync(path.join(source, id + ".json"), JSON.stringify({
        id, email, verifiedAt: "2026-01-01T00:00:00Z", credential: { refresh_token: name },
      }), { mode: 0o600 });
      return id;
    });
    const fake = path.join(dataDir, "fake-agy.mjs");
    fs.writeFileSync(fake, `#!${process.execPath}
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const file = ".gemini/antigravity-cli/antigravity-oauth-token";
const token = JSON.parse(fs.readFileSync(path.join(process.env.HOME, file)));
const login = token.token.refresh_token;
const args = process.argv.slice(2);
const i = args.indexOf("--conversation");
assert.equal(process.env.GEMINI_API_KEY, undefined);
assert(!args.includes("--inherited-fixture"));
assert.throws(() => fs.readFileSync(${JSON.stringify(path.join(source, ids[0]! + ".json"))}));
const otherId = login === "fixture-a" ? ${JSON.stringify(ids[1])} : ${JSON.stringify(ids[0])};
assert.throws(() => fs.readFileSync(path.join(process.env.HOME, "..", otherId, file)));
if (args[0] === "models") {
  assert.deepEqual(args, ["models"]);
  assert.equal(process.env.HTTPS_PROXY, "http://example.invalid:4567");
  if (fs.existsSync(path.join(process.env.HOME, "catalog-auth-error"))) {
    console.error("Please sign in to view available models");
    process.exit(1);
  }
  console.error("foreign-model\tShould not parse stderr");
  console.log(login + "-model\tAccount model");
  process.exit(0);
}
if (i >= 0) assert.equal(args[i + 1], login);
const prompt = args[args.indexOf("-p") + 1] ?? "";
if (prompt.includes("test-quota")) {
  console.error("429 quota exhausted");
  process.exit(1);
}
if (prompt.includes("test-disabled")) {
  console.error("403 PERMISSION_DENIED: This service has been disabled in this account.");
  process.exit(1);
}
console.log(JSON.stringify({type:"result", conversation_id:login, result: "@coordinator [done] " + login + (i >= 0 ? " resumed" : " started")}));
`, { mode: 0o700 });
    const config = loadPolySwarmConfig(path.join(dataDir, "backends.json"));
    config.backends.agy = { command: fake, enabled: false, defaultModel: "legacy-model", env: { GEMINI_API_KEY: "fake-inherited-key", HTTPS_PROXY: "http://example.invalid:4567" }, extraArgs: ["--inherited-fixture"] };
    const db = new PolySwarmDB(dataDir);
    db.setAppKv("staff_roster", [
      { id: "person-0", name: "person-0", backend: "agy", role: "worker", agy_account_id: ids[0] },
      { id: "legacy", name: "legacy-employee", backend: "agy", role: "worker" },
    ]);
    const accounts = new AgyAccounts(dataDir, source);
    const engine = new PolySwarmEngine({ db, config, agyAccounts: accounts });
    try {
      assert.deepEqual(engine.listAgyAccounts(), ids.map((id, index) => ({
        id, email: `fixture-${index === 0 ? "a" : "b"}@example.invalid`,
      })));
      const [companyA, companyB] = ids.map((id) => `agy-${id}`) as [string, string];
      assert.deepEqual(engine.getAgyCompanies().map((entry) => entry.id), [companyA]);
      assert.equal(engine.getStaffRoster().find((entry) => entry.id === "person-0")?.company_id, companyA);
      assert.equal(engine.getStaffRoster().find((entry) => entry.id === "legacy")?.company_id, null);
      engine.addAgyCompanies([ids[0]!, ids[1]!, ids[1]!]);
      assert.deepEqual(engine.getAgyCompanies().map((entry) => entry.id), [companyA, companyB]);
      const models = (list: Awaited<ReturnType<typeof engine.listAgyCompanyModels>>) => list.map((item) => item.id);
      const catalogs = await Promise.all([engine.listAgyCompanyModels(companyA), engine.listAgyCompanyModels(companyB)]);
      assert.deepEqual(catalogs.map(models), [["fixture-a-model"], ["fixture-b-model"]]);
      fs.writeFileSync(path.join(accounts.prepare(ids[1]!).home, "catalog-auth-error"), "");
      await assert.rejects(engine.listAgyCompanyModels(companyB, true), /登录验证/);
      await assert.rejects(engine.listAgyCompanyModels(companyB), /登录验证/);
      assert.deepEqual(models(await engine.listAgyCompanyModels(companyA)), ["fixture-a-model"]);
      const companySettings = { name: "Studio B", default_model: "company-b-model", default_effort: "low" };
      engine.updateAgyCompany(companyB, { ...companySettings, enabled: false });
      engine.upsertStaffMember({
        id: "person-1", name: "person-1", backend: "agy", role: "worker", company_id: companyB,
      });
      const swarm = await engine.createSwarm({ title: "Two isolated logins", repo_root: repo });
      await assert.rejects(engine.addWorker({
        swarm_id: swarm.id, name: "disabled-seat", company_id: companyB, brief: "Start", workspace_mode: "inherit",
      }), /company is disabled/);
      engine.updateAgyCompany(companyB, { ...companySettings, enabled: true });
      const first = await engine.addWorker({
        swarm_id: swarm.id, name: "seat-a", staff_id: "person-0", workspace_mode: "inherit", brief: "Start",
      });
      const second = await engine.addWorker({
        swarm_id: swarm.id, name: "person-1", backend: "agy", workspace_mode: "inherit", brief: "Start",
      });
      assert.equal(first.worker.agy_account_id, ids[0]);
      assert.equal(second.worker.agy_account_id, ids[1]);
      assert.equal(second.worker.model, "company-b-model");
      assert.equal(second.worker.effort, "low");
      assert.equal(first.worker.auto_fallback, 0);
      const posted = (message: string) => db.readBoardTail(swarm.id).some((item) => item.text.includes(message));
      await waitForCondition(() => posted("fixture-a started") && posted("fixture-b started"));
      assert.deepEqual(db.aggregateAgyCompanyUsage().map((row) => [row.key, row.turns]).sort(), [[companyA, 1], [companyB, 1]].sort());
      engine.upsertStaffMember({
        id: "person-0", name: "person-0", backend: "agy", role: "worker", company_id: companyB,
      });
      await engine.postMessage({ swarm_id: swarm.id, sender: "coordinator", text: "@seat-a Resume" });
      await waitForCondition(() => posted("fixture-a resumed"));
      await assert.rejects(engine.switchWorkerBackend({ swarm_id: swarm.id, name: "seat-a", backend: "codex" }), /bound/);
      fs.unlinkSync(path.join(source, ids[0]! + ".json"));
      await engine.postMessage({ swarm_id: swarm.id, sender: "coordinator", text: "@seat-a Try again" });
      await waitForCondition(() => db.getWorker(swarm.id, "seat-a")?.last_error?.includes("bound AGY account is unavailable") === true);
      assert.equal(db.getWorker(swarm.id, "seat-a")?.backend, "agy");
      await engine.addWorker({
        swarm_id: swarm.id, name: "blocked-seat", company_id: companyB, workspace_mode: "inherit", brief: "test-disabled",
      });
      await waitForCondition(() => db.getWorker(swarm.id, "blocked-seat")?.state === "error");
      assert.equal(db.listAgyCompanies().find((entry) => entry.id === companyA)?.enabled, true);
      assert.equal(db.listAgyCompanies().find((entry) => entry.id === companyB)?.enabled, false);
      await assert.rejects(engine.addWorker({
        swarm_id: swarm.id, name: "another-seat", company_id: companyB, brief: "Start",
      }), /company is disabled/);
      engine.updateAgyCompany(companyB, { ...companySettings, enabled: true });
      const quotaWorker = await engine.addWorker({
        swarm_id: swarm.id, name: "quota-seat", company_id: companyB, workspace_mode: "inherit", brief: "test-quota",
      });
      assert.equal(quotaWorker.worker.agy_account_id, ids[1]);
      await waitForCondition(() => (db.listAgyCompanies().find((entry) => entry.id === companyB)?.cooldown_until ?? 0) > Date.now());
      assert.equal(db.listAgyCompanies().find((entry) => entry.id === companyA)?.cooldown_until, null);
      assert.equal(db.listBackendHealth().find((entry) => entry.backend === "agy")?.cooldown_until ?? null, null);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("rechecks a bound AGY company after renewal before launching write and readonly turns", async (t) => {
    const repo = await initTempRepo();
    const accountId = "a".repeat(24);
    const companyId = "agy-" + accountId;
    const outcomes = [
      { change: "none", status: "completed", error: "none" },
      { change: "disable", status: "failed", error: "config_error", message: /company is disabled/ },
      { change: "cooldown", status: "failed", error: "config_error", message: /company is cooling down/ },
      { change: "sandbox", status: "failed", error: "config_error", message: /Strict OS sandbox policy/ },
      { change: "cancel", status: "cancelled", error: "cancelled" },
      { change: "finish", status: "cancelled", error: "cancelled" },
    ] as const;

    for (const role of ["author", "researcher", "verifier"] as const) {
      for (const outcome of outcomes) {
        if (outcome.change === "sandbox" && role !== "verifier") continue;
        await t.test(role + ": " + outcome.change, async (fixture) => {
          const dir = makeTempDir("poly-agy-renewal-gate-");
          const db = new PolySwarmDB(dir);
          const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
          config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
          const accounts = new AgyAccounts(dir, dir, "off");
          const registry = new AdapterRegistry();
          const profile = { home: dir, sandbox: path.join(dir, "fixture.sb") };
          let releaseRenewal!: () => void;
          const renewal = new Promise<void>((resolve) => { releaseRenewal = resolve; });
          fixture.mock.method(accounts, "assertAvailable", (id: string) => assert.equal(id, accountId));
          const prepare = fixture.mock.method(accounts, "prepareForLaunch", async () => {
            await renewal;
            return profile;
          });
          const launch = fixture.mock.method(registry.get("agy"), "runTurn", (input: AdapterRunInput) =>
            registry.get("mock").runTurn({ ...input, prompt: '[MOCK:{"text":"Fixture launched."}]' }));
          const engine = new PolySwarmEngine({ db, config, registry, agyAccounts: accounts });
          try {
            engine.addAgyCompanies([accountId]);
            const swarm = await engine.createSwarm({ title: "AGY renewal guard", repo_root: repo });
            const { worker } = await engine.addWorker({
              swarm_id: swarm.id, name: "seat", company_id: companyId, role, workspace_mode: "inherit", brief: "Start",
            });
            await waitForCondition(() => prepare.mock.callCount() === 1);
            assert.equal(db.getPendingDispatch(swarm.id, worker.name)?.status, "claimed");
            assert.equal(launch.mock.callCount(), 0);

            if (outcome.change === "disable") {
              engine.handleCompaniesRequest({ op: "update", id: companyId, config: { enabled: false } });
            }
            if (outcome.change === "cooldown") db.setAgyCompanyCooldown(companyId, Date.now() + 60_000);
            if (outcome.change === "sandbox") {
              engine.updateDispatchPolicy({
                scope: "session", swarm_id: swarm.id, patch: { require_os_sandbox_for_formal_merge: true },
              });
            }
            if (outcome.change === "cancel") {
              db.disableAgyCompany(companyId);
              assert.equal(engine.cancelWorkerTurn(swarm.id, worker.name), true);
            }
            const finished = outcome.change === "finish" ? engine.finishSwarm(swarm.id) : null;
            releaseRenewal();
            await finished;
            await waitForCondition(() => !db.getPendingDispatch(swarm.id, worker.name) &&
              db.getLatestWorkerTurn(swarm.id, worker.name)?.status !== "running");

            const turn = db.getLatestWorkerTurn(swarm.id, worker.name);
            assert.equal(launch.mock.callCount(), outcome.change === "none" ? 1 : 0);
            assert.equal(turn?.status, outcome.status);
            assert.equal(turn?.error_kind, outcome.error);
            if ("message" in outcome) assert.match(turn?.error_message ?? "", outcome.message);
            if (outcome.change === "none") {
              assert.equal(launch.mock.calls[0]?.arguments[0].agyProfile, profile);
              assert.equal(launch.mock.calls[0]?.arguments[0].mode, role === "author" ? "write" : "readonly");
            }
          } finally {
            releaseRenewal();
            engine.shutdown();
            db.close();
          }
        });
      }
    }
  });

  it("resolves explicit, conversation, repo, workbench focus, and latest targets in priority order", async () => {
    const dataDir = makeTempDir("poly-eng-match-");
    const repoA = makeTempDir("poly-eng-match-a-");
    const repoB = makeTempDir("poly-eng-match-b-");
    const repoC = makeTempDir("poly-eng-match-c-");
    const db = new PolySwarmDB(dataDir);
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(path.join(dataDir, "backends.json")) });
    try {
      assert.equal(engine.resolveSessionTarget().matchReason, "none");
      const a = await engine.createSwarm({ title: "Conversation A", repo_root: repoA, conversation_id: "chat-a" });
      const b = await engine.createSwarm({ title: "Repository B", repo_root: repoB });
      const workflow = await engine.createSwarm({
        title: "Workflow: Temporary", repo_root: repoC, auto_created_by_workflow: true,
      });
      const expectTarget = (
        opts: Parameters<PolySwarmEngine["resolveSessionTarget"]>[0],
        id: string | null,
        reason: ReturnType<PolySwarmEngine["resolveSessionTarget"]>["matchReason"],
      ) => {
        const target = engine.resolveSessionTarget(opts);
        assert.equal(target.swarm?.id ?? null, id);
        assert.equal(target.matchReason, reason);
      };

      // Strict session isolation by default; explicit autoSelect: true preserves fallback hierarchy
      expectTarget({}, null, "none");
      expectTarget({ repoRoot: repoC }, null, "none");
      expectTarget({ conversationId: "new-chat", repoRoot: repoA }, null, "none");
      expectTarget({ conversationId: "new-chat", repoRoot: repoB }, null, "none");
      expectTarget({ repoRoot: repoC, autoSelect: true }, b.id, "recent_active_team");
      engine.setUiFocus({ swarm_id: a.id, tab: "detail" });
      expectTarget({}, null, "none");
      expectTarget({ autoSelect: true }, a.id, "recent_workbench_focus");
      engine.setUiFocus({ swarm_id: workflow.id, tab: "detail" });
      expectTarget({ autoSelect: true }, a.id, "recent_workbench_focus");
      expectTarget({ conversationId: "new-chat", repoRoot: repoB, autoSelect: true }, b.id, "repo_match");
      assert.equal(db.getSessionBinding("new-chat"), null);
      // Bound conversation ignores unrelated repo/focus overrides
      engine.setUiFocus({ swarm_id: b.id, tab: "board" });
      expectTarget({ conversationId: "chat-a", repoRoot: repoB }, a.id, "conversation_binding");
      expectTarget({ teamId: b.team_id, conversationId: "chat-a", repoRoot: repoA }, b.id, "explicit_team");
      expectTarget({ swarmId: workflow.id, teamId: b.team_id, conversationId: "chat-a" }, workflow.id, "explicit_swarm");
      expectTarget({ swarmId: "missing", repoRoot: repoB }, null, "none");
      expectTarget({ autoSelect: false }, null, "none");
      expectTarget({ surface: "global" }, null, "none");
      expectTarget({ surface: "global", autoSelect: true }, b.id, "recent_workbench_focus");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("attaches a second window to the same team, reopens a wave, and starts a new wave independently", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-eng-team-");
    const db = new PolySwarmDB(dataDir);
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(path.join(dataDir, "backends.json")) });
    try {
      const first = await engine.createSwarm({
        title: "First release", team_name: "Release team", repo_root: repo, conversation_id: "chat-1",
      });
      const teamId = first.team_id!;
      db.addWorker({
        swarm_id: first.id, name: "dev", role: "author", capability: "author",
        backend: "mock", workspace_mode: "inherit", workspace_path: repo,
      });
      await engine.finishSwarm(first.id, "First wave accepted");
      const readOnly = await engine.attachSessionToTeam({
        team_id: teamId, conversation_id: "chat-2", reopen: false,
      });
      assert.equal(readOnly.swarm?.status, "done");
      assert.equal(readOnly.team.status, "paused");
      assert.equal(readOnly.snapshot.workers[0]?.name, "dev");
      assert.match(readOnly.handoff_context, /First wave accepted/);
      assert.equal(readOnly.binding?.active_swarm_id, first.id);
      assert.equal(db.listSessionBindingsByTeam(teamId).length, 2);

      assert.equal((await engine.reopenSwarm(first.id)).status, "active");
      assert.equal((await engine.reopenSwarm(first.id)).status, "active");
      const reopenPosts = db.readBoardTail(first.id).filter((msg) => msg.text.includes("已重新打开"));
      assert.equal(reopenPosts.length, 1);
      assert.equal(reopenPosts[0]?.suppress_wake, 1);
      await engine.finishSwarm(first.id, "Ready for a new wave");
      const second = await engine.startNewWave({ team_id: teamId, title: "Second release", conversation_id: "chat-2" });
      assert.equal(second.team_id, teamId);
      assert.equal(second.wave_index, 2);
      assert.equal(db.getTeam(teamId)?.active_swarm_id, second.id);
      assert.equal(engine.resolveSessionTarget({ conversationId: "chat-1" }).swarm?.id, first.id);
      assert.equal(engine.resolveSessionTarget({ conversationId: "chat-2" }).swarm?.id, second.id);
      assert.equal(engine.resolveSessionTarget({ teamId }).swarm?.id, second.id);
      assert.deepEqual(db.listWorkers(second.id), []);
      assert.deepEqual(db.readBoardTail(second.id), []);

      const historical = await engine.attachSessionToTeam({
        team_id: teamId, swarm_id: first.id, conversation_id: "chat-3", reopen: false,
      });
      assert.equal(historical.binding?.active_swarm_id, first.id);
      assert.equal(engine.resolveSessionTarget({ teamId }).swarm?.id, second.id);

      db.updateSwarmStatus(first.id, "archived");
      await assert.rejects(() => engine.reopenSwarm(first.id), /archived/);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("orchestrates multi-turn mock workers, enforces readonly verifier rollback, and merges", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-eng-data-");
    const db = new PolySwarmDB(dataDir);
    const config = { ...loadPolySwarmConfig("/nonexistent-path"), requireIndependentReviewForMerge: false };
    const engine = new PolySwarmEngine({ db, config });

    try {
      const swarm = await engine.createSwarm({ title: "Feature X", repo_root: repo });
      const { worker: author } = await engine.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        backend: "mock",
        workspace_mode: "share",
        brief:
          'Implement greet.ts [MOCK:{"thought":"planning greet.ts","tool":{"name":"read_file","args":"app.ts"},"writeFile":{"path":"greet.ts","content":"export const hi = 1;\\n"},"text":"@coordinator [done] created greet.ts","sessionId":"ses-dev-1"}]',
      });

      await waitForCondition(() => {
        const w = db.getWorker(swarm.id, "dev");
        return Boolean(w && w.state === "waiting" && w.last_post_seq > 1);
      });

      const updatedAuthor = db.getWorker(swarm.id, "dev")!;
      assert.equal(updatedAuthor.session_id, "ses-dev-1");
      assert.ok(fs.existsSync(path.join(author.workspace_path, "greet.ts")));

      // Second turn resumes session_id
      await engine.postMessage({
        swarm_id: swarm.id,
        sender: "coordinator",
        text: '@dev follow up [MOCK:{"text":"@coordinator I will use `[done]` once verified."}]',
      });
      await waitForCondition(() => db.readBoardTail(swarm.id).some((m) => m.sender === "dev" && m.text.includes("once verified")));
      const turns = db.listWorkerTurns(swarm.id, "dev");
      assert.equal(turns[0]!.session_id_used, "ses-dev-1");
      assert.equal(db.readBoardTail(swarm.id).find((m) => m.sender === "dev" && m.text.includes("once verified"))?.tag, "update");

      // Verifier attempting unauthorized write in its private worktree must be rolled back
      const { worker: reviewer } = await engine.addWorker({
        swarm_id: swarm.id,
        name: "rev",
        role: "verifier",
        backend: "mock",
        workspace_mode: "share",
        brief:
          'Review repo [MOCK:{"writeFile":{"path":"rogue.txt","content":"bad"},"text":"[review_pass]"}]',
      });

      await waitForCondition(() => db.getWorker(swarm.id, "rev")?.state === "error");
      assert.equal(fs.existsSync(path.join(reviewer.workspace_path, "rogue.txt")), false);
      const revTurn = db.getLatestWorkerTurn(swarm.id, "rev")!;
      assert.equal(revTurn.error_kind, "unauthorized_write");

      // Merge author branch cleanly
      const merge = await engine.mergeWorker(swarm.id, "dev");
      assert.equal(merge.ok, true);
      assert.ok(fs.existsSync(path.join(repo, "greet.ts")));
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("requires real, independent, commit-bound verifier evidence at the engine merge boundary", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-reviewed-merge-");
    const db = new PolySwarmDB(dataDir);
    const wm = new WorkspaceManager();
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(path.join(dataDir, "backends.json")) });
    try {
      const swarm = db.createSwarm({ title: "reviewed merge", repo_root: repo, base_branch: "main" });
      const work = await wm.prepareWorkspace(repo, swarm.id, "dev", "share");
      const worker = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        model: "gpt-test", workspace_mode: "share", workspace_path: work.workspacePath, worktree_branch: work.worktreeBranch,
      });
      db.addWorker({
        swarm_id: swarm.id, name: "reviewer", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: repo, review_of: worker.name,
      });
      const base = (await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim();
      fs.writeFileSync(path.join(work.workspacePath, "change.txt"), "reviewed");
      await wm.commitAllIfDirty(work.workspacePath, "change");
      const sha = (await runGit(work.workspacePath, ["rev-parse", "HEAD"])).stdout.trim();
      const merge = () => engine.mergeWorker(swarm.id, worker.name);
      const say = (tag: "review_pass" | "review_fail", text: string, turn_id?: string) =>
        db.postBoardMessage({ swarm_id: swarm.id, sender: "reviewer", tag, text, turn_id });
      const review = (backend: BackendId, model: string, tag: "review_pass" | "review_fail", commit: string, actual_model?: string) => {
        const turn = db.createTurn({
          swarm_id: swarm.id, worker_name: "reviewer", backend, model, mode: "readonly", prompt_preview: "review",
        });
        const text = `[${tag}] commit: ${commit}`;
        db.completeTurn(turn.id, { status: "completed", error_kind: "none", duration_ms: 10, tool_calls_count: 0, output_text: text, actual_model });
        say(tag, text, turn.id);
      };
      assert.match((await merge()).message, /review_pass required/);
      say("review_pass", `[review_pass] commit: ${sha}`); // spoofed board post, no turn
      assert.match((await merge()).message, /completed strict-readonly/);
      review("cursor", "gpt-test", "review_pass", sha); // same actual model family as author
      assert.match((await merge()).message, /independent/);
      review("cursor", "claude-test", "review_pass", sha, "gpt-test");
      assert.match((await merge()).message, /independent/);
      assert.equal((await engine.getDashboardSnapshot(swarm.id)).deliverables?.dev?.needs_independent_reviewer, true,
        "workbench must reject the same reported vendor as the merge boundary");
      const write = db.createTurn({ swarm_id: swarm.id, worker_name: worker.name, backend: "codebuddy",
        model: "deepseek-test", mode: "write", prompt_preview: "earlier author backend" });
      db.completeTurn(write.id, { status: "completed", error_kind: "none", duration_ms: 1, tool_calls_count: 0 });
      review("cursor", "deepseek-test", "review_pass", sha);
      assert.match((await merge()).message, /independent/);
      assert.equal((await engine.getDashboardSnapshot(swarm.id)).deliverables?.dev?.needs_independent_reviewer, true,
        "workbench must account for previous write backends after handoff");
      review("qoder", "dfmodel", "review_pass", sha);
      assert.match((await merge()).message, /independent/);
      for (const model of ["auto", "Ultimate", "Fast", "Efficient", "unknown-model"]) {
        review("cursor", model, "review_pass", sha);
        assert.match((await merge()).message, /independent/, model);
      }
      review("grok", "grok-test", "review_pass", sha.slice(0, 7));
      assert.match((await merge()).message, /full commit SHA/);
      assert.equal((await engine.getDashboardSnapshot(swarm.id)).deliverables?.dev?.sha_matches, false);
      review("grok", "grok-test", "review_pass", base);
      assert.match((await merge()).message, /stale/);
      review("grok", "grok-test", "review_fail", sha);
      assert.match((await merge()).message, /review_pass required/);
      review("grok", "grok-test", "review_pass", sha);
      fs.writeFileSync(path.join(work.workspacePath, "dirty.txt"), "unreviewed");
      assert.match((await merge()).message, /dirty/);
      fs.unlinkSync(path.join(work.workspacePath, "dirty.txt"));
      assert.equal((await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim(), base);
      assert.match((await engine.mergeWorker(swarm.id, worker.name, { expectedSha: base })).message, /Requested expected SHA/);
      const mergeBranch = engine.workspace.mergeWorkerBranch.bind(engine.workspace);
      engine.workspace.mergeWorkerBranch = async (...args) => {
        review("grok", "grok-test", "review_fail", sha);
        return mergeBranch(...args);
      };
      assert.match((await merge()).message, /state changed/);
      assert.equal((await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim(), base);
      engine.workspace.mergeWorkerBranch = mergeBranch;
      review("grok", "grok-test", "review_pass", sha);
      assert.equal((await merge()).ok, true);
      assert.equal((await runGit(repo, ["rev-parse", "HEAD^2"])).stdout.trim(), sha);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("preserves files changed outside the engine during readonly review in a shared checkout", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-readonly-shared-"));
    const registry = new AdapterRegistry();
    const mock = registry.get("mock");
    let started = false;
    let finish!: () => void;
    const allowFinish = new Promise<void>((resolve) => { finish = resolve; });
    class ReadonlyRegistry extends AdapterRegistry {
      override get(id: BackendId): WorkerAdapter {
        if (id !== "mock") return super.get(id);
        return {
          id: mock.id, capabilities: mock.capabilities,
          buildCommand: mock.buildCommand.bind(mock), checkHealth: mock.checkHealth.bind(mock),
          async runTurn(input) {
            started = true;
            await allowFinish;
            return mock.runTurn(input);
          },
        };
      }
    }
    const engine = new PolySwarmEngine({
      db, config: loadPolySwarmConfig("/nonexistent-path"), registry: new ReadonlyRegistry(),
    });
    try {
      const swarm = await engine.createSwarm({ title: "Concurrent coordinator edits", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id, name: "reviewer", backend: "mock", role: "verifier", workspace_mode: "inherit",
        brief: '[MOCK:{"text":"@coordinator [review_fail] check A"}]',
      });
      await waitForCondition(() => started);
      fs.writeFileSync(path.join(repo, "handoff.md"), "created by coordinator");
      fs.writeFileSync(path.join(repo, "app.ts"), "edited by coordinator");
      finish();
      await waitForCondition(() => db.getWorker(swarm.id, "reviewer")?.state === "waiting");
      assert.equal(fs.readFileSync(path.join(repo, "handoff.md"), "utf8"), "created by coordinator");
      assert.equal(fs.readFileSync(path.join(repo, "app.ts"), "utf8"), "edited by coordinator");
      const turn = db.getLatestWorkerTurn(swarm.id, "reviewer")!;
      assert.equal(turn.status, "completed");
      assert.ok(db.listTurnEvents(turn.id).some((event) =>
        event.title === "Concurrent Workspace Edits Observed (Preserved)" && event.content?.includes("handoff.md")));
    } finally {
      finish();
      engine.shutdown();
      db.close();
    }
  });

  it("keeps Codex credential errors blocked on peer mentions but accepts an explicit coordinator retry", async () => {
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-codex-credential-block-");
    const cli = path.join(dir, "fake-codex");
    fs.writeFileSync(cli, `#!${process.execPath}
import fs from "node:fs";
if (process.argv.includes("--version")) { process.stdout.write("test\u005cn"); process.exit(0); }
const input = fs.readFileSync(0, "utf8");
if (input.includes("explicit retry after fix")) {
  process.stdout.write(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"recovered"}}) + "\u005cn");
} else {
  process.stderr.write("Missing environment variable: POLY_TEST_KEY.\u005cn");
  process.exit(1);
}
`, { mode: 0o700 });
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends.codex = { command: cli };
    const db = new PolySwarmDB(dir);
    const engine = new PolySwarmEngine({ db, config });
    try {
      const swarm = await engine.createSwarm({ title: "Missing credential", repo_root: repo });
      await engine.addWorker({ swarm_id: swarm.id, name: "leo", backend: "codex", brief: "start" });
      await waitForCondition(() => db.getWorker(swarm.id, "leo")?.state === "error");
      assert.equal(db.getLatestWorkerTurn(swarm.id, "leo")?.error_kind, "config_error");
      const peer = await engine.postMessage({ swarm_id: swarm.id, sender: "peer", text: "For @leo" });
      assert.deepEqual(peer.woken, []);
      const retry = await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: "@leo explicit retry after fix",
      });
      assert.deepEqual(retry.woken, ["leo"]);
      await waitForCondition(() => db.getWorker(swarm.id, "leo")?.state === "waiting");
      assert.equal(db.listWorkerTurns(swarm.id, "leo").length, 2);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("retries Cursor reconnect failure once with a fresh readonly session and never replays writes", async () => {
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-cursor-reconnect-");
    const cli = path.join(dir, "fake-cursor");
    fs.writeFileSync(cli, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("--version")) { process.stdout.write("test\u005cn"); process.exit(0); }
const fs = require("node:fs");
const startupMarker = require("node:path").join(__dirname, "cursor-retried");
if (args.some((arg) => arg.includes("synthetic unavailable")) && !fs.existsSync(startupMarker)) {
  fs.writeFileSync(startupMarker, "");
  process.stderr.write("Error: [unavailable]\u005cn");
  process.exit(1);
}
if (args.includes("--resume") || !args.includes("--mode")) {
  process.stderr.write("RetriableError: Agent turn stopped after repeated resume attempts made no progress\u005cn");
  process.exit(1);
}
process.stdout.write(JSON.stringify({type:"result",session_id:"cursor-session",result:"connected"}) + "\u005cn");
`, { mode: 0o700 });
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends.cursor = { command: cli };
    const db = new PolySwarmDB(dir);
    const engine = new PolySwarmEngine({ db, config });
    try {
      const swarm = await engine.createSwarm({ title: "Cursor connection", repo_root: repo });
      await engine.addWorker({ swarm_id: swarm.id, name: "read", backend: "cursor", role: "researcher", brief: "start with synthetic unavailable", auto_fallback: false });
      await waitForCondition(() => db.getWorker(swarm.id, "read")?.session_id === "cursor-session");
      const [startupRecovered, startupFailure] = db.listWorkerTurns(swarm.id, "read");
      assert.equal(startupFailure?.error_kind, "connection_error");
      assert.equal(startupRecovered?.trigger_seq, startupFailure?.trigger_seq);
      assert.equal(startupRecovered?.backend, "cursor");
      await engine.postMessage({ swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: "@read follow up" });
      await waitForCondition(() => {
        const t = db.listWorkerTurns(swarm.id, "read");
        return t.length === 4 && t[0]?.status === "completed";
      });
      const [fresh, failed] = db.listWorkerTurns(swarm.id, "read");
      assert.equal(failed?.session_id_used, "cursor-session");
      assert.equal(failed?.error_kind, "connection_error");
      assert.equal(fresh?.session_id_used, null);
      assert.equal(fresh?.trigger_seq, failed?.trigger_seq);

      await engine.addWorker({ swarm_id: swarm.id, name: "write", backend: "cursor", role: "author", brief: "start", auto_fallback: true });
      await waitForCondition(() => db.getWorker(swarm.id, "write")?.state === "error");
      assert.equal(db.listWorkerTurns(swarm.id, "write").length, 1);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("routes reviews independently and snapshots write-seat WIP before 429 fallback runs", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-fb-data-");
    const binDir = makeTempDir("poly-fb-bin-");

    // Create two fake CLIs: cursor (returns 429 quota error) and grok (succeeds)
    const fakeCursor = path.join(binDir, "fake-cursor.mjs");
    fs.writeFileSync(
      fakeCursor,
      `#!/usr/bin/env node
import fs from "node:fs";
if (process.argv[2] === "--version") {
  console.log("test 1.0");
  process.exit(0);
}
if (process.argv.includes("--mode")) {
  console.log(JSON.stringify({ type: "result", result: "@coordinator [review_pass] clean" }));
  process.exit(0);
}
fs.writeFileSync("wip.ts", "export const saved = true;\\n");
console.error("HTTP 429 rate limit exceeded / quota exhausted");
process.exit(1);
`,
      { mode: 0o755 },
    );

    const fakeGrok = path.join(binDir, "fake-grok.mjs");
    fs.writeFileSync(
      fakeGrok,
      `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
if (fs.existsSync("wip.ts")) {
  const committed = execFileSync("git", ["show", "HEAD:wip.ts"], { encoding: "utf8" });
  if (committed !== fs.readFileSync("wip.ts", "utf8")) throw new Error("WIP was not committed before takeover");
}
console.log(JSON.stringify({ type: "step_start", session_id: "grok-ses-1" }));
console.log(JSON.stringify({ type: "text", text: "@coordinator [done] rescued by grok" }));
console.log(JSON.stringify({ type: "step_finish", usage: { input_tokens: 50, output_tokens: 20 }, cost_usd: 0.001 }));
console.log(JSON.stringify({ type: "end", stopReason: "end_turn" }));
`,
      { mode: 0o755 },
    );

    const fakeAgy = path.join(binDir, "fake-agy.mjs");
    fs.writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
console.log(JSON.stringify({ type: "result", conversation_id: "agy-ses-1", result: "@coordinator [review_pass] clean" }));
`,
      { mode: 0o755 },
    );

    const config: PolySwarmConfig = {
      ...loadPolySwarmConfig("/nonexistent-path"),
      routes: {
        architect: ["agy", "grok", "cursor"],
        author: ["cursor", "grok", "agy"],
        verifier: ["cursor", "agy", "grok"], // Intentionally put cursor first to test exclusion
        research: ["grok", "agy"],
        enterprise: ["agy"],
        fanout: ["grok", "agy"],
      },
      backends: {
        cursor: { command: fakeCursor, defaultEffort: "high" },
        grok: { command: fakeGrok },
        agy: { command: fakeAgy },
        opencode: { enabled: false },
        codex: { enabled: false },
        qoder: { enabled: false },
        codebuddy: { enabled: false },
      },
    };

    const db = new PolySwarmDB(dataDir);
    const engine = new PolySwarmEngine({ db, config });
    try {
      await engine.refreshBackends();
      const swarm = await engine.createSwarm({ title: "Fallback Swarm", repo_root: repo });

      // Cross-vendor verifier check: if author uses 'agy', verifier must NOT pick 'agy' when 'grok' is healthy
      const { worker: a1 } = await engine.addWorker({
        swarm_id: swarm.id,
        name: "author-agy",
        role: "author",
        backend: "agy",
        brief: "do work",
      });
      await waitForCondition(() => db.getWorker(swarm.id, "author-agy")?.state === "waiting");

      const { worker: v1 } = await engine.addWorker({
        swarm_id: swarm.id,
        name: "rev-cross",
        role: "verifier",
        review_of: a1.name,
        brief: "review author-agy",
      });
      assert.notEqual(v1.backend, "agy");
      await waitForCondition(() => db.getWorker(swarm.id, "rev-cross")?.state === "waiting");

      // 429 quota_exhausted on cursor -> auto-fallback to grok
      const { worker: coder } = await engine.addWorker({
        swarm_id: swarm.id,
        name: "coder",
        role: "author",
        backend: "cursor",
        auto_fallback: true,
        brief: "write module",
      });

      await waitForCondition(() => {
        const w = db.getWorker(swarm.id, "coder");
        return w?.state === "error" || (w?.backend === "grok" && w.state === "waiting" &&
          db.getLatestWorkerTurn(swarm.id, "coder")?.status === "completed");
      });

      assert.equal(db.getWorker(swarm.id, "coder")?.state, "waiting", db.getWorker(swarm.id, "coder")?.last_error ?? undefined);
      assert.equal(db.isCoolingDown("cursor"), true);
      const { stdout: saved } = await runGit(coder.workspace_path, ["show", "HEAD:wip.ts"]);
      assert.equal(saved, "export const saved = true;\n");
      assert.equal(fs.existsSync(path.join(repo, "wip.ts")), false);
      assert.equal((await runGit(coder.workspace_path, ["status", "--porcelain"])).stdout, "");
      assert.match((await runGit(coder.workspace_path, ["log", "-1", "--format=%s"])).stdout, /wip handoff snapshot/);
      assert.deepEqual(db.listWorkerTurns(swarm.id, "coder").map((turn) =>
        [turn.backend, turn.effort, turn.error_kind]), [
        ["grok", null, "none"], ["cursor", "high", "quota_exhausted"],
      ]);
      const boardMsgs = db.readBoardMessages({ swarm_id: swarm.id, since: 0 });
      assert.ok(boardMsgs.some((m) => m.text.includes("rescued by grok")));
      assert.ok(boardMsgs.some((m) => m.text.includes("auto-switched to 'grok'")));
      const dash = await engine.getDashboardSnapshot(swarm.id);
      assert.deepEqual(dash.secondment_history?.map((r) =>
        [r.worker_name, r.from_backend, r.to_backend, r.auto, r.reason]), [
        ["coder", "cursor", "grok", true, "quota_exhausted"],
      ]);
      assert.equal(dash.deliverables?.coder?.dirty, false);
      assert.equal(dash.deliverables?.coder?.target_branch, "main");
      assert.ok(dash.blackboard_messages?.some((m) => m.tag === "done" && m.sender === "coder"));
      assert.ok(!dash.blackboard_messages?.some((m) => m.tag === "system"));
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("reports G1/G2/G4/G6 and blocks same-vendor reviewer dispatch, manual switch and 429 fallback", async () => {
    const dir = makeTempDir("poly-g6-");
    const quota = path.join(dir, "quota");
    fs.writeFileSync(quota, '#!/bin/sh\nif [ "$1" = --version ]; then echo "test 1.0"; exit 0; fi\necho "HTTP 429 quota exhausted" >&2\nexit 1\n', {
      mode: 0o700,
    });
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.routes.verifier = ["cursor", "codex", "opencode", "agy", "grok", "codebuddy"];
    config.backends = {
      ...Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])),
      codex: { command: quota, defaultModel: "gpt-6.2-sol" },
      cursor: { command: quota, defaultModel: "openai/gpt-6.2-sol" },
      opencode: { command: quota, defaultModel: "deepseek-v4-pro" },
      agy: { command: quota, defaultModel: "gemini-3.8-flash" },
      grok: { command: quota, defaultModel: "grok-4", defaultEffort: "high" },
      codebuddy: { enabled: false, defaultModel: "kimi-k3.1-pro" },
    };
    const db = new PolySwarmDB(dir);
    const engine = new PolySwarmEngine({ db, config });
    try {
      await engine.refreshBackends();
      const swarm = await engine.createSwarm({ title: "G6", repo_root: dir });
      db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author",
        backend: "codex", model: "gpt-6.2-sol", workspace_mode: "inherit", workspace_path: dir,
      });
      const input = { swarmId: swarm.id, capability: "verifier", reviewOf: "@DEV" } as const;
      const review = { swarm_id: swarm.id, name: "reviewer", role: "verifier", review_of: "dev", brief: "review" } as const;
      db.setBackendCooldown("agy", Date.now() + 60_000, "test");

      const candidates = await engine.evaluateCandidates(input);
      assert.deepEqual(candidates.map((c) => [c.backend, c.gate_failures.map((g) => g.gate)]), [
        ["cursor", ["G6"]], ["codex", ["G6"]], ["opencode", ["G4"]], ["agy", ["G2"]],
        ["grok", []], ["codebuddy", ["G1"]],
      ]);
      assert.deepEqual(candidates.filter((c) => c.recommended).map((c) =>
        [c.backend, c.model, c.effort, c.vendor_family]), [["grok", "grok-4", "high", "xai"]]);
      assert.equal(candidates[0]?.vendor_family, "openai");
      assert.equal(candidates[0]?.eligible, false);
      assert.ok(candidates[0]?.reasons[0]?.includes("@dev"));
      assert.equal(db.listWorkers(swarm.id).length, 1);
      await assert.rejects(engine.addWorker({ ...review, backend: "cursor" }), /G6.*@dev/);
      assert.equal(db.getWorker(swarm.id, review.name), null);

      const { worker } = await engine.addWorker(review);
      assert.equal(worker.backend, "grok");
      await waitForCondition(() => db.getWorker(swarm.id, review.name)?.state === "error");
      const turns = db.listWorkerTurns(swarm.id, review.name);
      assert.deepEqual(turns.map((turn) => [turn.backend, turn.mode, turn.error_kind]), [
        ["grok", "readonly", "quota_exhausted"],
      ]);
      assert.match(db.getWorker(swarm.id, review.name)?.last_error ?? "", /No independent cross-vendor/);
      assert.ok(db.readBoardTail(swarm.id).some((m) => m.tag === "blocked" && m.suppress_wake === 1));
      const exhausted = await engine.evaluateCandidates(input);
      assert.ok(exhausted.every((c) => !c.eligible && !c.recommended));
      await assert.rejects(engine.addWorker({ ...review, name: "second-review" }), /No independent cross-vendor/);
      await assert.rejects(engine.switchWorkerBackend({
        swarm_id: swarm.id, name: review.name, backend: "cursor",
      }), /G6.*@dev/);
      assert.equal(db.getWorker(swarm.id, review.name)?.backend, "grok");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("rejects swarm mutations and scheduling after finishing while keeping the board readable", async () => {
    const dir = makeTempDir("poly-readonly-");
    const db = new PolySwarmDB(dir);
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(path.join(dir, "backends.json")) });
    try {
      const swarm = await engine.createSwarm({ title: "Finished", repo_root: dir });
      const id = swarm.id;
      const name = "dev";
      assert.equal(engine.assertSwarmWritable(id).id, id);
      assert.throws(() => engine.assertSwarmWritable("missing"), /not found/);
      db.addWorker({
        swarm_id: id, name, role: "author", capability: "author",
        backend: "mock", workspace_mode: "inherit", workspace_path: dir,
      });
      await engine.finishSwarm(id, "finished @dev");
      const [finished] = db.readBoardTail(id);
      assert.equal(db.getSwarm(id)?.status, "done");
      assert.equal(finished?.tag, "done");
      assert.equal(finished?.suppress_wake, 1);
      assert.throws(() => engine.assertSwarmWritable(id), /done and read-only/);
      assert.throws(() => engine.cancelWorkerTurn(id, name), /read-only/);
      for (const mutate of [
        () => engine.postMessage({ swarm_id: id, sender: "coordinator", text: "@dev wake" }),
        () => engine.addWorker({ swarm_id: id, name: "second", backend: "mock", brief: "work" }),
        () => engine.switchWorkerBackend({ swarm_id: id, name, backend: "grok" }),
        () => engine.mergeWorker(id, name),
        () => engine.killWorker(id, name),
        () => engine.updateDispatchPolicy({ scope: "session", swarm_id: id, reset: true }),
        () => engine.finishSwarm(id),
      ]) {
        await assert.rejects(mutate, /read-only/);
      }
      engine.scheduleWorkerRun(id, name, finished!.seq);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(db.listWorkerTurns(id, name), []);
      assert.deepEqual(db.readBoardTail(id), [finished]);
      assert.equal(db.getWorker(id, name)?.state, "waiting");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("lets claimed dispatches wait for a global slot without reporting an unanswered mention", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-watchdog-queue-"));
    const engine = new PolySwarmEngine({
      db,
      config: { ...loadPolySwarmConfig("/nonexistent-path"), maxConcurrency: 1, stallThresholdMs: 50 },
    });
    const watchdog = new StallWatchdog(engine);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const inFlight = engine.runWithConcurrencySlot(() => hold);
    try {
      const swarm = await engine.createSwarm({ title: "Queued dispatch", repo_root: repo });
      db.addWorker({
        swarm_id: swarm.id, name: "queued", role: "researcher", capability: "research",
        backend: "mock", workspace_mode: "inherit", workspace_path: repo,
      });
      const { message } = await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", tag: "brief",
        text: '@queued [MOCK:{"text":"[done] answered after a slot opened"}]',
      });
      assert.equal(db.getWorker(swarm.id, "queued")?.state, "waiting");
      assert.equal(db.getPendingDispatch(swarm.id, "queued")?.status, "claimed");
      assert.equal(db.listWorkerTurns(swarm.id, "queued").length, 0);
      await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", tag: "update", text: "The dispatch is waiting for a slot.",
      });
      assert.deepEqual(await watchdog.tick(Date.now() + 100), []);
      release();
      await inFlight;
      await waitForCondition(() => db.listWorkerTurns(swarm.id, "queued").some((turn) => turn.status === "completed"));
      assert.equal(db.listWorkerTurns(swarm.id, "queued")[0]?.trigger_seq, message.seq);
      assert.equal(db.readBoardTail(swarm.id, 10).some((item) => item.sender === "watchdog"), false);
    } finally {
      release();
      await inFlight;
      engine.shutdown();
      db.close();
    }
  });

  it("alerts once on stalled swarm via StallWatchdog and executes multi-phase WorkflowRunner", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-wf-data-");
    const db = new PolySwarmDB(dataDir);
    const config: PolySwarmConfig = {
      ...loadPolySwarmConfig("/nonexistent-path"),
      stallThresholdMs: 50,
    };
    const engine = new PolySwarmEngine({ db, config });
    const watchdog = new StallWatchdog(engine);

    try {
      const swarm = await engine.createSwarm({ title: "Stall & Workflow", repo_root: repo });
      db.addWorker({
        swarm_id: swarm.id,
        name: "w1",
        role: "author",
        capability: "author",
        backend: "mock",
        workspace_mode: "inherit",
        workspace_path: repo,
      });
      // Post an unaddressed message that nobody owns and backdate it past stallThresholdMs
      const { message } = db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "w1",
        tag: "update",
        text: "Finished step without tagging anyone",
      });
      db.db
        .prepare("UPDATE board_messages SET created_at = ? WHERE seq = ?")
        .run(Date.now() - 5000, message.seq);

      const alerts1 = await watchdog.tick();
      assert.equal(alerts1.length, 1);
      assert.ok(alerts1[0]!.reason.includes("[stall]"));

      // Second tick on same board head must deduplicate
      const alerts2 = await watchdog.tick();
      assert.equal(alerts2.length, 0);

      // Run 2-phase workflow with template interpolation and JSON Schema validation
      const runner = new WorkflowRunner(engine);
      const wfOk = await runner.run({
        description: "Parallel reviews then JSON summary",
        swarm_id: swarm.id,
        phases: [
          {
            name: "Parallel Review",
            mode: "parallel",
            steps: [
              { id: "r1", backend: "mock", prompt: '[MOCK:{"text":"issue A"}]' },
              { id: "r2", backend: "mock", prompt: '[MOCK:{"text":"issue B"}]' },
            ],
          },
          {
            name: "Synthesize",
            mode: "pipeline",
            steps: [
              {
                id: "summary",
                backend: "mock",
                prompt:
                  'Combine {{r1}} and {{r2}} [MOCK:{"text":"{\\"issues\\": [\\"issue A\\", \\"issue B\\"], \\"count\\": 2}"}]',
                json_schema: {
                  type: "object",
                  required: ["issues", "count"],
                  properties: {
                    issues: { type: "array", items: { type: "string" } },
                    count: { type: "integer" },
                  },
                },
              },
            ],
          },
        ],
      });
      assert.equal(wfOk.status, "completed");
      const parsed = JSON.parse(wfOk.results_json || "{}") as { summary: { count: number } };
      assert.equal(parsed.summary.count, 2);

      // Failing schema validation must mark workflow as failed
      const wfBad = await runner.run({
        description: "Bad schema test",
        swarm_id: swarm.id,
        phases: [
          {
            name: "Single",
            mode: "pipeline",
            steps: [
              {
                id: "bad",
                backend: "mock",
                prompt: '[MOCK:{"text":"{\\"count\\": \\"not-an-int\\"}"}]',
                json_schema: {
                  type: "object",
                  required: ["count"],
                  properties: { count: { type: "integer" } },
                },
              },
            ],
          },
        ],
      });
      assert.equal(wfBad.status, "failed");
      assert.ok(wfBad.error?.includes("schema validation failed"));
      assert.equal(db.getSwarm(swarm.id)?.status, "active");

      const standalone = await runner.run({
        description: "Run a team review without a wave ID",
        team_id: swarm.team_id!,
        repo_root: repo,
        phases: [{
          name: "Review", mode: "pipeline",
          steps: [{ id: "r1", backend: "mock", prompt: '[MOCK:{"text":"Reviewed"}]' }],
        }],
      });
      const workflowSwarm = db.getSwarm(standalone.swarm_id!);
      assert.equal(standalone.status, "completed");
      assert.equal(workflowSwarm?.auto_created_by_workflow, 1);
      assert.equal(workflowSwarm?.status, "done");
      assert.equal(db.getTeam(swarm.team_id!)?.active_swarm_id, swarm.id);
      assert.equal(engine.resolveSessionTarget({ repoRoot: repo }).swarm?.id, swarm.id);
    } finally {
      watchdog.stop();
      engine.shutdown();
      db.close();
    }
  });

  it("enforces readonly mode for researcher, persists backend config updates, and gates workbench_alive by surface", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-cfg-data-");
    const cfgPath = path.join(dataDir, "backends.json");
    const db = new PolySwarmDB(dataDir);
    const config = loadPolySwarmConfig(cfgPath);
    const engine = new PolySwarmEngine({ db, config });

    try {
      const swarm = await engine.createSwarm({ title: "Cfg & Readonly", repo_root: repo });
      // Researcher attempting write must be caught and rolled back
      const { worker: researcher } = await engine.addWorker({
        swarm_id: swarm.id,
        name: "res1",
        role: "researcher",
        backend: "mock",
        workspace_mode: "share",
        brief: 'Inspect [MOCK:{"writeFile":{"path":"bad.txt","content":"nope"},"text":"done"}]',
      });
      await waitForCondition(() => db.getWorker(swarm.id, "res1")?.state === "error");
      assert.equal(fs.existsSync(path.join(researcher.workspace_path, "bad.txt")), false);

      // Update backend config & persist
      const updated = await engine.updateBackendConfigs([
        { backend: "codebuddy", enabled: true, defaultModel: "hy4flash-free", defaultEffort: "high" },
        { backend: "qoder", enabled: false },
      ]);
      assert.equal(updated.codebuddy?.defaultModel, "hy4flash-free");
      assert.equal(updated.codebuddy?.defaultEffort, "high");
      assert.equal(updated.qoder?.enabled, false);
      assert.ok(fs.existsSync(cfgPath));

      const reloaded = loadPolySwarmConfig(cfgPath);
      assert.equal(reloaded.backends.codebuddy?.defaultModel, "hy4flash-free");
      assert.equal(reloaded.backends.codebuddy?.defaultEffort, "high");
      assert.equal(reloaded.backends.qoder?.enabled, false);

      await assert.rejects(
        () =>
          engine.addWorker({
            swarm_id: swarm.id,
            name: "q1",
            backend: "qoder",
            brief: "test disabled",
          }),
        /disabled/,
      );

      // global surface should NOT mark workbench_alive
      const globalSnap = await engine.getDashboardSnapshot(swarm.id, { surface: "global" });
      assert.equal(globalSnap.ui_focus.workbench_alive, false);
      assert.equal(globalSnap.backend_configs.codebuddy?.defaultModel, "hy4flash-free");

      const wbSnap = await engine.getDashboardSnapshot(swarm.id, { surface: "workbench" });
      assert.equal(wbSnap.ui_focus.workbench_alive, true);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("keeps in-memory backend config clean and removes temp files when atomic config save fails", async () => {
    const dataDir = makeTempDir("poly-cfg-fail-data-");
    const cfgDir = makeTempDir("poly-cfg-fail-dir-");
    const cfgAsDirPath = path.join(cfgDir, "backends.json");
    // Create a directory at target file path so writeFileSync succeeds and renameSync fails
    fs.mkdirSync(cfgAsDirPath);

    const db = new PolySwarmDB(dataDir);
    const config = loadPolySwarmConfig(path.join(cfgDir, "initial-missing.json"));
    config.configPath = cfgAsDirPath;
    config.backends.codebuddy = { enabled: true, defaultModel: "hy4flash-free" };
    const engine = new PolySwarmEngine({ db, config });

    try {
      await assert.rejects(
        () =>
          engine.updateBackendConfigs([
            { backend: "codebuddy", enabled: false, defaultModel: "wrong-model" },
          ]),
      );
      assert.equal(engine.config.backends.codebuddy?.enabled, true);
      assert.equal(engine.config.backends.codebuddy?.defaultModel, "hy4flash-free");
      const leftoverTmp = fs.readdirSync(cfgDir).filter((f) => f.endsWith(".tmp"));
      assert.deepEqual(leftoverTmp, []);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("isolates uiFocus per swarm_id, suppresses wake on suppressWake system posts, and detects waiting stall per worker", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-iso-data-");
    const db = new PolySwarmDB(dataDir);
    const config: PolySwarmConfig = {
      ...loadPolySwarmConfig("/nonexistent-path"),
      stallThresholdMs: 30,
    };
    const engine = new PolySwarmEngine({ db, config });
    const watchdog = new StallWatchdog(engine);

    try {
      const swA = await engine.createSwarm({ title: "Swarm A", repo_root: repo });
      const swB = await engine.createSwarm({ title: "Swarm B", repo_root: repo });

      // Default snapshot without swarm_id MUST NOT auto-select Swarm A or Swarm B
      const blankSnap = await engine.getDashboardSnapshot(null, { surface: "workbench" });
      assert.equal(blankSnap.swarm, null);
      assert.equal(blankSnap.swarms.length, 2);

      // With autoSelectLatest: true, returns latest swarm
      const latestSnap = await engine.getDashboardSnapshot(null, { autoSelectLatest: true });
      assert.equal(latestSnap.swarm?.id, swB.id);

      // Cross-swarm focus & heartbeat isolation
      engine.recordWorkbenchHeartbeat(swA.id);
      engine.setUiFocus({ swarm_id: swA.id, worker_name: "w-a", tab: "board" });
      const focusA = engine.getUiFocus(swA.id);
      const focusB = engine.getUiFocus(swB.id);
      assert.equal(focusA.worker_name, "w-a");
      assert.equal(focusA.workbench_alive, true);
      assert.equal(focusB.worker_name, null);
      assert.equal(focusB.workbench_alive, false);

      // suppressWake prevents triggering worker runs
      db.addWorker({
        swarm_id: swA.id,
        name: "w-a",
        role: "author",
        capability: "author",
        backend: "mock",
        workspace_mode: "inherit",
        workspace_path: repo,
      });
      const sysRes = await engine.postMessage({
        swarm_id: swA.id,
        sender: "coordinator",
        tag: "system",
        text: "[switch] @w-a switched",
        suppressWake: true,
      });
      assert.deepEqual(sysRes.woken, []);
      assert.equal(db.listWorkerTurns(swA.id, "w-a").length, 0);

      // Watchdog: even if w-busy is working, waiting worker w-a with unanswered aged @w-a triggers alert without erroring
      db.addWorker({
        swarm_id: swA.id,
        name: "w-busy",
        role: "author",
        capability: "author",
        backend: "mock",
        workspace_mode: "inherit",
        workspace_path: repo,
      });
      db.updateWorkerState(swA.id, "w-busy", "working", null);
      const mPing = db.postBoardMessage({
        swarm_id: swA.id,
        sender: "coordinator",
        tag: "update",
        text: "@w-a please respond",
      });
      db.db
        .prepare("UPDATE board_messages SET created_at = ? WHERE seq = ?")
        .run(Date.now() - 5000, mPing.message.seq);

      const alerts = await watchdog.tick();
      assert.equal(alerts.length, 1);
      assert.ok(alerts[0]!.reason.includes("w-a"));
      assert.equal(db.listWorkerTurns(swA.id, "w-a").length, 0);

      // Aged suppressWake post must NOT trigger false stall alert
      const supPost = await engine.postMessage({
        swarm_id: swA.id,
        sender: "coordinator",
        tag: "system",
        text: "[switch] @w-a switched silently",
        suppressWake: true,
      });
      db.db
        .prepare("UPDATE board_messages SET created_at = ? WHERE seq = ?")
        .run(Date.now() - 5000, supPost.message.seq);
      const alertsAfterSup = await watchdog.tick();
      assert.equal(alertsAfterSup.length, 0);
    } finally {
      watchdog.stop();
      engine.shutdown();
      db.close();
    }
  });

  it("enforces UTF-8 byte cap, rejects non-strict-readonly backends for readonly roles, and enforces workflow pool & cancel", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-p0-data-");
    const db = new PolySwarmDB(dataDir);
    const config: PolySwarmConfig = {
      ...loadPolySwarmConfig("/nonexistent-path"),
      maxConcurrency: 1,
    };
    const engine = new PolySwarmEngine({ db, config });

    try {
      const swarm = await engine.createSwarm({ title: "P0 Guard", repo_root: repo });

      // UTF-8 byte truncation never exceeds byte budget on 3-byte CJK chars
      const cjkSample = "中文边界测试".repeat(5000);
      const cut = truncateUtf8Bytes(cjkSample, 1024, "...[cut]");
      assert.ok(Buffer.byteLength(cut, "utf8") <= 1024);

      const longMsg = "汉".repeat(50_000);
      const { prompt } = (
        engine as unknown as {
          buildWorkerPrompt: (
            s: typeof swarm,
            w: ReturnType<typeof db.addWorker>,
            t?: ReturnType<typeof db.postBoardMessage>["message"],
          ) => { prompt: string; maxSeqSeen: number };
        }
      ).buildWorkerPrompt(
        swarm,
        db.addWorker({
          swarm_id: swarm.id,
          name: "w-cjk",
          role: "author",
          capability: "author",
          backend: "mock",
          workspace_mode: "inherit",
          workspace_path: repo,
        }),
        db.postBoardMessage({
          swarm_id: swarm.id,
          sender: "coordinator",
          text: longMsg,
        }).message,
      );
      assert.ok(Buffer.byteLength(prompt, "utf8") <= 96 * 1024);

      // opencode lacks strict readonly enforcement -> rejected for researcher/verifier
      await assert.rejects(
        () =>
          engine.addWorker({
            swarm_id: swarm.id,
            name: "ro-oc",
            role: "researcher",
            backend: "opencode",
            brief: "inspect",
          }),
        /strict readonly/,
      );

      const runner = new WorkflowRunner(engine);
      // Workflow write steps disabled in v0.5
      await assert.rejects(
        () =>
          runner.run({
            description: "Write step blocked",
            swarm_id: swarm.id,
            phases: [
              {
                name: "Write",
                mode: "pipeline",
                steps: [{ id: "w1", backend: "mock", readonly: false, prompt: "edit" }],
              },
            ],
          }),
        /disabled in v0\.5/,
      );

      // Parallel phase failure cancels sibling running steps and retains succeeded step output
      const startedAt = Date.now();
      const wfCancel = await runner.run({
        description: "Parallel cancel test",
        swarm_id: swarm.id,
        phases: [
          {
            name: "Parallel",
            mode: "parallel",
            steps: [
              { id: "fast-ok", backend: "mock", prompt: '[MOCK:{"text":"ok1"}]' },
              {
                id: "fast-fail",
                backend: "mock",
                prompt: '[MOCK:{"errorKind":"unknown","errorMessage":"boom"}]',
              },
              {
                id: "slow-cancel",
                backend: "mock",
                prompt: '[MOCK:{"sleepMs":4000,"text":"too slow"}]',
              },
            ],
          },
        ],
      });
      const elapsed = Date.now() - startedAt;
      assert.equal(wfCancel.status, "failed");
      assert.ok(elapsed < 3000, `Expected aborted slow step quickly, took ${elapsed}ms`);
      const partial = JSON.parse(wfCancel.results_json || "{}") as Record<string, unknown>;
      assert.equal(partial["fast-ok"], "ok1");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("applies four-layer weighted policy (project disable + session identity prompt append) inside engine execution", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-pol-eng-");
    const db = new PolySwarmDB(dataDir);
    const cfgPath = path.join(dataDir, "backends.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        backends: {
          agy: { enabled: false },
          cursor: { enabled: false },
          grok: { enabled: false },
          opencode: { enabled: false },
          codex: { enabled: false },
          codebuddy: { enabled: false },
        },
        identities: {
          "sec-audit": {
            label: "安全审计",
            base_role: "verifier",
            capability: "verifier",
            system_prompt: "L2 base security rule.",
          },
        },
      }),
      "utf8",
    );
    const config = loadPolySwarmConfig(cfgPath);
    const engine = new PolySwarmEngine({ db, config });

    try {
      await engine.refreshBackends(true);
      const swarm = await engine.createSwarm({ title: "Policy Execution", repo_root: repo });
      // Project layer disables mock? No, disable qoder & append prompt on sec-audit
      await engine.updateDispatchPolicy({
        scope: "project",
        repo_root: repo,
        patch: {
          backends: { qoder: { enabled: false } },
          identities: {
            "sec-audit": {
              prompt_mode: "append",
              system_prompt: "L3 project checklist.",
            },
          },
        },
      });
      await engine.updateDispatchPolicy({
        scope: "session",
        swarm_id: swarm.id,
        patch: {
          identities: {
            "sec-audit": {
              preferred_backends: ["mock"],
              model: "mock-sec-v2",
              skill_paths: [".agents/skills/code-review/SKILL.md"],
            },
          },
        },
      });

      // Adding worker using disabled backend in project layer fails
      await assert.rejects(
        () =>
          engine.addWorker({
            swarm_id: swarm.id,
            name: "blocked-qoder",
            role: "author",
            backend: "qoder",
            brief: "test",
          }),
        /disabled in Poly Swarm policy \(project\)/,
      );

      // Adding worker with custom identity picks preferred backend/model and injects merged prompt
      const { worker } = await engine.addWorker({
        swarm_id: swarm.id,
        name: "auditor",
        identity: "sec-audit",
        brief: '[MOCK:{"text":"@coordinator [review_pass] ok"}]',
      });
      assert.equal(worker.backend, "mock");
      assert.equal(worker.model, "mock-sec-v2");
      assert.equal(worker.identity_id, "sec-audit");
      assert.equal(worker.role, "verifier");
      assert.equal(worker.policy_source, "session");

      await waitForCondition(() => db.getWorker(swarm.id, "auditor")?.state === "waiting");
      const turn = db.getLatestWorkerTurn(swarm.id, "auditor")!;
      assert.ok(turn.prompt_preview.includes("L2 base security rule."));
      assert.ok(turn.prompt_preview.includes("L3 project checklist."));
      assert.ok(turn.prompt_preview.includes(".agents/skills/code-review/SKILL.md"));
      assert.ok(turn.prompt_preview.includes("STRICT READONLY VERIFIER RULE"));

      await engine.addWorker({ swarm_id: swarm.id, name: "researcher", role: "researcher", backend: "mock", brief: "Summarize the code." });
      await waitForCondition(() => db.getWorker(swarm.id, "researcher")?.state === "waiting");
      assert.equal(db.getLatestWorkerTurn(swarm.id, "researcher")?.prompt_preview.includes("code-review/SKILL.md"), false);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("preserves readonly codex researcher output and committed files when git HEAD advances mid-turn", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-eng-head-data-");
    const binDir = makeTempDir("poly-eng-head-bin-");
    const startedFile = path.join(dataDir, "worker-started.flag");
    const releaseFile = path.join(dataDir, "worker-release.flag");

    const fakeCodex = path.join(binDir, "fake-codex.mjs");
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.171.0-mock");
  process.exit(0);
}
if (!process.argv.includes('approval_policy="never"')) {
  console.error("missing approval_policy=never");
  process.exit(2);
}
fs.writeFileSync(process.env.POLY_TEST_STARTED_FILE, "1", "utf8");
const deadline = Date.now() + 4000;
while (!fs.existsSync(process.env.POLY_TEST_RELEASE_FILE) && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 15));
}
console.log(JSON.stringify({ type: "thread.started", thread_id: "th-ro-1" }));
console.log(JSON.stringify({
  type: "item.completed",
  item: { type: "agent_message", text: "@coordinator [done] readonly audit completed" },
}));
console.log(JSON.stringify({
  type: "turn.completed",
  usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 },
}));
`,
      { mode: 0o755 },
    );

    const db = new PolySwarmDB(dataDir);
    const config: PolySwarmConfig = {
      ...loadPolySwarmConfig("/nonexistent-path"),
      backends: {
        codex: {
          command: fakeCodex,
          env: {
            POLY_TEST_STARTED_FILE: startedFile,
            POLY_TEST_RELEASE_FILE: releaseFile,
          },
        },
      },
    };
    const engine = new PolySwarmEngine({ db, config });

    try {
      await engine.refreshBackends(true);
      const swarm = await engine.createSwarm({ title: "Concurrent Commit Guard", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "codex-researcher",
        role: "researcher",
        backend: "codex",
        workspace_mode: "inherit",
        brief: "Inspect repository while external commits happen",
      });

      await waitForCondition(() => fs.existsSync(startedFile));
      fs.writeFileSync(path.join(repo, "committed.ts"), "export const ok = true;\n", "utf8");
      await runGit(repo, ["add", "committed.ts"]);
      await runGit(repo, ["commit", "-m", "external concurrent commit"]);
      fs.writeFileSync(releaseFile, "go", "utf8");

      await waitForCondition(() => db.getWorker(swarm.id, "codex-researcher")?.state === "waiting");
      const turn = db.getLatestWorkerTurn(swarm.id, "codex-researcher")!;
      assert.equal(turn.status, "completed");
      assert.equal(turn.error_kind, "none");
      assert.equal(fs.readFileSync(path.join(repo, "committed.ts"), "utf8"), "export const ok = true;\n");

      const events = db.listTurnEvents(turn.id);
      assert.ok(events.some((ev) => ev.kind === "system" && ev.title === "Concurrent Git HEAD Changed — Rollback Skipped"));
      const msgs = db.readBoardTail(swarm.id);
      assert.ok(msgs.some((m) => m.tag === "done" && m.text.includes("readonly audit completed")));
      assert.equal(msgs.some((m) => m.text.includes("unauthorized_write")), false);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("uses only the terminal Codex author reply to recognize a formal delivery", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-delivery-output-data-"));
    const fakeCodex = path.join(makeTempDir("poly-delivery-output-bin-"), "fake-codex.mjs");
    fs.writeFileSync(fakeCodex, `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli fixture");
  process.exit(0);
}
readFileSync(0, "utf8");
const replyMode = readFileSync("app.ts", "utf8");
const premature = replyMode.includes("author-progress");
const terminalBlocked = replyMode.includes("author-progress-blocked");
const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const message = (text, phase) =>
  emit({ type: "item.completed", item: { type: "agent_message", text, phase } });
message(premature ? "[done] commit: " + sha + "\\n" : "[update] Inspecting the revision.", "commentary");
message(terminalBlocked ? "[blocked] Input needed before delivery." : premature ? "Still checking the revision." : "[done] commit: " + sha, "final_answer");
emit({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } });
`, { mode: 0o755 });
    const config: PolySwarmConfig = {
      ...loadPolySwarmConfig("/nonexistent-path"),
      backends: { codex: { command: fakeCodex } },
    };
    const engine = new PolySwarmEngine({ db, config });
    try {
      await engine.refreshBackends();
      const swarm = await engine.createSwarm({ title: "Author delivery framing", repo_root: repo, base_branch: "main" });
      for (const [name, brief, tag] of [
        ["author-terminal", "fixture-terminal-done", "done"],
        ["author-progress", "fixture-progress-only", "update"],
        ["author-progress-blocked", "fixture-terminal-blocked", "blocked"],
      ] as const) {
        const { worker } = await engine.addWorker({
          swarm_id: swarm.id, name, role: "author", backend: "codex", workspace_mode: "share", brief: "",
        });
        fs.writeFileSync(path.join(worker.workspace_path, "app.ts"), `export const author = ${JSON.stringify(name)};\n`);
        await runGit(worker.workspace_path, ["add", "app.ts"]);
        await runGit(worker.workspace_path, ["commit", "-m", "Deliver fixture revision"]);
        const sha = (await runGit(worker.workspace_path, ["rev-parse", "HEAD"])).stdout.trim();
        await engine.postMessage({ swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: `@${name} ${brief}` });
        const deliveryMessage = () => db.readBoardTail(swarm.id).find((message) => message.sender === name && message.turn_id);
        await waitForCondition(() => Boolean(deliveryMessage()));
        const message = deliveryMessage()!;
        assert.equal(message.tag, tag, message.text);
        const revision = db.getOpenDeliverable(worker.id);
        // This commit predates the worker turn. A terminal refusal preserves
        // it in the checkout without registering it as a submitted delivery.
        assert.equal((await runGit(worker.workspace_path, ["rev-parse", "HEAD"])).stdout.trim(), sha);
        if (tag === "blocked") {
          assert.equal(revision?.state, "draft");
          assert.equal(revision?.source_oid, null);
        } else {
          assert.equal(revision?.source_oid, sha);
        }
        assert.equal(revision?.submit_seq, tag === "done" ? message.seq : null);
        if (tag === "done") assert.equal(message.text, `@coordinator [done] commit: ${sha}`);
        if (tag === "blocked") assert.equal(message.text, "@coordinator [blocked] Input needed before delivery.");
      }
    } finally {
      engine.shutdown();
      const active = (engine as unknown as { activeTurnPromises: Map<string, Promise<unknown>> }).activeTurnPromises;
      await Promise.allSettled([...active.values()]);
      db.close();
    }
  });

  it("resumes pending dispatches on restart while warning instead of re-running uncertain write dispatches", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-eng-resume-data-");
    let swarmId = "";

    const db1 = new PolySwarmDB(dataDir);
    try {
      const swarm = db1.createSwarm({ title: "Restart Recovery", repo_root: repo });
      swarmId = swarm.id;
      db1.addWorker({
        swarm_id: swarm.id,
        name: "ro-resume",
        role: "researcher",
        capability: "research",
        backend: "mock",
        workspace_mode: "inherit",
        workspace_path: repo,
      });
      db1.addWorker({
        swarm_id: swarm.id,
        name: "wr-uncertain",
        role: "author",
        capability: "author",
        backend: "mock",
        workspace_mode: "inherit",
        workspace_path: repo,
      });
      db1.registerInstance("inst-dead-crash", 999999, Date.now() - 10_000);
      db1.postBoardMessageWithWakes(
        {
          swarm_id: swarm.id,
          sender: "coordinator",
          tag: "brief",
          text: '@ro-resume [MOCK:{"text":"@coordinator [done] resumed readonly"}] @wr-uncertain [MOCK:{"text":"should not rerun"}]',
        },
        ["ro-resume", "wr-uncertain"],
      );
      // Mark write task as claimed by crashed instance
      db1.claimPendingDispatch(swarm.id, "wr-uncertain", "inst-dead-crash");
    } finally {
      db1.close();
    }

    const db2 = new PolySwarmDB(dataDir);
    const engine = new PolySwarmEngine({ db: db2, config: loadPolySwarmConfig("/nonexistent-path") });
    try {
      await waitForCondition(
        () =>
          db2.listWorkerTurns(swarmId, "ro-resume").some((t) => t.status === "completed") &&
          db2.readBoardTail(swarmId, 20).some((m) => m.text.includes("[recovery]")),
      );
      assert.equal(db2.listWorkerTurns(swarmId, "wr-uncertain").length, 0);
      assert.equal(db2.getPendingDispatch(swarmId, "ro-resume"), null);
      assert.equal(db2.getPendingDispatch(swarmId, "wr-uncertain"), null);
    } finally {
      engine.shutdown();
      db2.close();
    }
  });

  it("delivers triggerMessage past >80 mixed-channel backlog and holds last_read_seq before omitted visible seqs", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-eng-prompt-");
    const db = new PolySwarmDB(dataDir);
    const capturedPrompts: string[] = [];
    const registry = new AdapterRegistry();
    const baseMock = registry.get("mock");
    const spyMock: WorkerAdapter = {
      id: baseMock.id,
      capabilities: baseMock.capabilities,
      buildCommand: baseMock.buildCommand.bind(baseMock),
      checkHealth: baseMock.checkHealth.bind(baseMock),
      async runTurn(input: AdapterRunInput) {
        capturedPrompts.push(input.prompt);
        return baseMock.runTurn(input);
      },
    };
    class SpyRegistry extends AdapterRegistry {
      override get(id: BackendId): WorkerAdapter {
        return id === "mock" ? spyMock : super.get(id);
      }
    }

    const engine = new PolySwarmEngine({
      db,
      config: loadPolySwarmConfig("/nonexistent-path"),
      registry: new SpyRegistry(),
    });
    try {
      const swarm = await engine.createSwarm({ title: "Backlog Prompt Test", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "fe",
        role: "author",
        backend: "mock",
        workspace_mode: "inherit",
        channels: ["frontend"],
        brief: '[MOCK:{"text":"@coordinator [done] initial ok"}]',
      });
      await waitForCondition(() => db.getWorker(swarm.id, "fe")?.state === "waiting");
      capturedPrompts.length = 0;

      // Flood 50 #backend noise + 45 large #frontend messages (>100 KiB total), silently via DB
      for (let i = 0; i < 50; i++) {
        db.postBoardMessage({
          swarm_id: swarm.id,
          sender: "coordinator",
          channel: "backend",
          tag: "update",
          text: `Noise backend msg ${i}`,
        });
      }
      const frontendSeqs: number[] = [];
      for (let i = 0; i < 45; i++) {
        const msg = db.postBoardMessage({
          swarm_id: swarm.id,
          sender: "coordinator",
          channel: "frontend",
          tag: "update",
          text: `Frontend context #${i}: ` + "详情数据 ".repeat(450),
        }).message;
        frontendSeqs.push(msg.seq);
      }
      const triggerPost = await engine.postMessage({
        swarm_id: swarm.id,
        sender: "coordinator",
        channel: "frontend",
        tag: "brief",
        text: '@fe MUST_DELIVER_TRIGGER [MOCK:{"text":"@coordinator [done] trigger delivered"}]',
      });
      await waitForCondition(() => capturedPrompts.length >= 1 && db.getWorker(swarm.id, "fe")?.state === "waiting");
      const deliveredPrompt = capturedPrompts[0]!;
      assert.ok(deliveredPrompt.includes(`Current Trigger Message (#${triggerPost.message.seq}):`));
      assert.ok(deliveredPrompt.includes("MUST_DELIVER_TRIGGER"));
      assert.ok(deliveredPrompt.includes("Omitted earlier board message seqs"));
      const workerAfter = db.getWorker(swarm.id, "fe")!;
      assert.ok(workerAfter.last_read_seq < frontendSeqs[0]!);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("serializes same-path inherit writes via mutex and skips rollback when internal writer overlaps readonly turn", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-eng-mutex-");
    const db = new PolySwarmDB(dataDir);
    let inFlightWrites = 0;
    let maxConcurrentWrites = 0;
    const registry = new AdapterRegistry();
    const baseMock = registry.get("mock");
    const wrappedMock: WorkerAdapter = {
      id: baseMock.id,
      capabilities: baseMock.capabilities,
      buildCommand: baseMock.buildCommand.bind(baseMock),
      checkHealth: baseMock.checkHealth.bind(baseMock),
      async runTurn(input: AdapterRunInput) {
        if (input.mode === "write") {
          inFlightWrites += 1;
          maxConcurrentWrites = Math.max(maxConcurrentWrites, inFlightWrites);
          try {
            return await baseMock.runTurn(input);
          } finally {
            inFlightWrites -= 1;
          }
        }
        return baseMock.runTurn(input);
      },
    };
    class MutexSpyRegistry extends AdapterRegistry {
      override get(id: BackendId): WorkerAdapter {
        return id === "mock" ? wrappedMock : super.get(id);
      }
    }

    const engine = new PolySwarmEngine({
      db,
      config: loadPolySwarmConfig("/nonexistent-path"),
      registry: new MutexSpyRegistry(),
    });
    try {
      const swarm = await engine.createSwarm({ title: "Inherit Mutex Guard", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "w1",
        role: "author",
        backend: "mock",
        workspace_mode: "inherit",
        brief: '[MOCK:{"writeFile":{"path":"shared-w1.txt","content":"by-w1\\n"},"sleepMs":150,"text":"@coordinator [done] w1"}]',
      });
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "w2",
        role: "author",
        backend: "mock",
        workspace_mode: "inherit",
        brief: '[MOCK:{"writeFile":{"path":"shared-w2.txt","content":"by-w2\\n"},"sleepMs":150,"text":"@coordinator [done] w2"}]',
      });
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "ro-observer",
        role: "verifier",
        backend: "mock",
        workspace_mode: "inherit",
        brief: '[MOCK:{"sleepMs":320,"text":"@coordinator [review_pass] observed"}]',
      });

      await waitForCondition(
        () =>
          db.getWorker(swarm.id, "w1")?.state === "waiting" &&
          db.getWorker(swarm.id, "w2")?.state === "waiting" &&
          db.getWorker(swarm.id, "ro-observer")?.state === "waiting",
        8000,
      );

      assert.equal(maxConcurrentWrites, 1);
      assert.equal(fs.readFileSync(path.join(repo, "shared-w1.txt"), "utf8"), "by-w1\n");
      assert.equal(fs.readFileSync(path.join(repo, "shared-w2.txt"), "utf8"), "by-w2\n");

      const roTurn = db.getLatestWorkerTurn(swarm.id, "ro-observer")!;
      assert.equal(roTurn.status, "completed");
      assert.equal(roTurn.error_kind, "none");
      const roEvents = db.listTurnEvents(roTurn.id);
      assert.ok(
        roEvents.some(
          (ev) => ev.kind === "system" && ev.title === "Concurrent Internal Writer in Shared Workspace",
        ),
      );
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("persists last_workbench_swarm_id across restart and supports curated staff roster CRUD", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-eng-persist-");

    const db1 = new PolySwarmDB(dataDir);
    const engine1 = new PolySwarmEngine({
      db: db1,
      config: loadPolySwarmConfig("/nonexistent-path"),
    });
    let createdId = "";
    try {
      const swarm = await engine1.createSwarm({
        title: "Persistent Studio Team",
        repo_root: repo,
        conversation_id: "win-1",
      });
      createdId = swarm.id;
    } finally {
      engine1.shutdown();
      db1.close();
    }

    const db2 = new PolySwarmDB(dataDir);
    const engine2 = new PolySwarmEngine({
      db: db2,
      config: loadPolySwarmConfig("/nonexistent-path"),
    });
    let novaId = "";
    try {
      assert.equal(engine2.hasRecentWorkbenchFocus(), true);
      const restored = engine2.resolveSessionTarget({ autoSelect: true });
      assert.equal(restored.swarm?.id, createdId);
      assert.equal(restored.matchReason, "recent_workbench_focus");

      const isolated = engine2.resolveSessionTarget({ conversationId: "win-new", repoRoot: repo });
      assert.equal(isolated.swarm, null);
      assert.equal(isolated.matchReason, "none");

      const initialRoster = engine2.getStaffRoster();
      assert.equal(initialRoster.length, 13);
      assert.deepEqual(
        initialRoster.map((m) => m.name),
        ["Orion", "Caelum", "Aria", "Clara", "Astra", "Leo", "Terra", "Luna", "Theo", "Jules", "Tara", "Mia", "Echo"],
      );

      const addedRoster = engine2.upsertStaffMember({
        name: "Nova",
        title: "Motion Lead",
        avatar: "mia",
        backend: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        role: "author",
        capability: "author",
        bio: "Builds studio interactions",
        enabled: true,
      });
      assert.equal(addedRoster.length, 14);
      const nova = addedRoster.find((m) => m.name === "Nova");
      assert.ok(nova);
      novaId = nova.id;

      const updatedRoster = engine2.upsertStaffMember({
        id: initialRoster[0]!.id,
        name: "Aria-V2",
        title: "Chief Architect",
        avatar: "aria",
        backend: initialRoster[0]!.backend,
        model: initialRoster[0]!.model,
        effort: initialRoster[0]!.effort,
        role: "verifier",
        capability: "architect",
        bio: "Updated bio",
        enabled: false,
      });
      assert.equal(updatedRoster.length, 14);
      assert.equal(updatedRoster.find((m) => m.id === initialRoster[0]!.id)?.name, "Aria-V2");
    } finally {
      engine2.shutdown();
      db2.close();
    }

    const db3 = new PolySwarmDB(dataDir);
    const engine3 = new PolySwarmEngine({
      db: db3,
      config: loadPolySwarmConfig("/nonexistent-path"),
    });
    try {
      const loaded = engine3.getStaffRoster();
      assert.equal(loaded.length, 14);
      assert.ok(loaded.some((m) => m.name === "Nova" && m.id === novaId));

      const afterDelete = engine3.deleteStaffMember(novaId);
      assert.equal(afterDelete.length, 13);
      assert.equal(afterDelete.some((m) => m.id === novaId), false);

      const afterReset = engine3.resetStaffRoster();
      assert.equal(afterReset.length, 13);
      assert.deepEqual(
        afterReset.map((m) => m.name),
        ["Orion", "Caelum", "Aria", "Clara", "Astra", "Leo", "Terra", "Luna", "Theo", "Jules", "Tara", "Mia", "Echo"],
      );
    } finally {
      engine3.shutdown();
      db3.close();
    }
  });

  it("recovers once on readonly permission_denied via same-session resume, caps at 1 retry, and never retries write", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-perm-recover-");
    const db = new PolySwarmDB(dataDir);
    const config = loadPolySwarmConfig(path.join(dataDir, "backends.json"));
    config.backends.mock = { enabled: true };
    const engine = new PolySwarmEngine({ db, config });
    try {
      const swarm = await engine.createSwarm({ title: "Permission recovery", repo_root: repo });

      // 1) Researcher gets permission_denied -> auto-resumes once in same session (override prompt has no MOCK error) -> succeeds
      // Also verify an unread message arriving before recovery does NOT get prematurely marked as read by promptOverride.
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "res-once",
        role: "researcher",
        backend: "mock",
        workspace_mode: "inherit",
        brief:
          'Research repo [MOCK:{"sleepMs":150,"errorKind":"permission_denied","errorMessage":"Grok headless readonly run was cancelled: tool approval required for Execute `python3`. Readonly workers have no approval channel; the action was not executed.","sessionId":"ses-ro-1"}]',
      });
      await new Promise((r) => setTimeout(r, 40));
      const { message: midMsg } = await engine.postMessage({
        swarm_id: swarm.id,
        sender: "coordinator",
        channel: "main",
        tag: "update",
        text: "Mid-turn unread context note",
        suppressWake: true,
      });
      await waitForCondition(() => db.getWorker(swarm.id, "res-once")?.state === "waiting");
      const roTurns = db.listWorkerTurns(swarm.id, "res-once");
      assert.equal(roTurns.length, 2);
      assert.equal(roTurns[0]!.status, "completed");
      assert.equal(roTurns[0]!.session_id_used, "ses-ro-1");
      assert.equal(roTurns[1]!.error_kind, "permission_denied");
      const roWorkerAfter = db.getWorker(swarm.id, "res-once")!;
      assert.ok(roWorkerAfter.last_read_seq < midMsg.seq);
      const boardMsgs = db.readBoardTail(swarm.id, 50);
      assert.ok(boardMsgs.some((m) => m.text.includes("[recover]") && m.text.includes("@res-once")));

      // 2) Researcher whose second turn ALSO returns permission_denied must NOT loop (>2 turns)
      const secondEngineDb = new PolySwarmDB(makeTempDir("poly-perm-cap-"));
      const alwaysFailEngine = new PolySwarmEngine({ db: secondEngineDb, config });
      const origGet = (alwaysFailEngine as unknown as { registry: AdapterRegistry }).registry.get.bind(
        (alwaysFailEngine as unknown as { registry: AdapterRegistry }).registry,
      );
      let callCount = 0;
      (alwaysFailEngine as unknown as { registry: AdapterRegistry }).registry.get = (id: BackendId) => {
        const real = origGet(id);
        if (id !== "mock") return real;
        return {
          ...real,
          runTurn: async (input) => {
            callCount += 1;
            const res = await real.runTurn(input);
            return {
              ...res,
              ok: false,
              errorKind: "permission_denied",
              errorMessage: "tool approval required for second-cmd. Readonly workers have no approval channel.",
              sessionId: "ses-ro-loop",
            };
          },
        };
      };
      try {
        const sw2 = await alwaysFailEngine.createSwarm({ title: "Perm cap", repo_root: repo });
        await alwaysFailEngine.addWorker({
          swarm_id: sw2.id,
          name: "res-cap",
          role: "researcher",
          backend: "mock",
          workspace_mode: "inherit",
          brief: "Research with repeated denial",
        });
        await waitForCondition(() => secondEngineDb.getWorker(sw2.id, "res-cap")?.state === "error");
        assert.equal(callCount, 2);
        assert.equal(secondEngineDb.listWorkerTurns(sw2.id, "res-cap").length, 2);
      } finally {
        alwaysFailEngine.shutdown();
        secondEngineDb.close();
      }

      // 3) Author (write mode) getting permission_denied must NOT auto-retry
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "dev-deny",
        role: "author",
        backend: "mock",
        workspace_mode: "share",
        brief:
          'Write code [MOCK:{"errorKind":"permission_denied","errorMessage":"tool approval required for write","sessionId":"ses-wr-1"}]',
      });
      await waitForCondition(() => db.getWorker(swarm.id, "dev-deny")?.state === "error");
      const wrTurns = db.listWorkerTurns(swarm.id, "dev-deny");
      assert.equal(wrTurns.length, 1);
      assert.equal(
        db.readBoardTail(swarm.id, 50).some((m) => m.text.includes("[recover]") && m.text.includes("@dev-deny")),
        false,
      );

      // 4) Cancelling during recovery cancels cleanly without starting a second turn
      const sw3 = await engine.createSwarm({ title: "Perm cancel", repo_root: repo });
      await engine.addWorker({
        swarm_id: sw3.id,
        name: "res-cancel",
        role: "researcher",
        backend: "mock",
        workspace_mode: "inherit",
        brief:
          'Cancel test [MOCK:{"sleepMs":120,"errorKind":"permission_denied","errorMessage":"tool approval required for cmd","sessionId":"ses-ro-cancel"}]',
      });
      await waitForCondition(() => db.listWorkerTurns(sw3.id, "res-cancel").length === 1);
      assert.equal(engine.cancelWorkerTurn(sw3.id, "res-cancel"), true);
      await waitForCondition(() => db.getWorker(sw3.id, "res-cancel")?.state === "stopped");
      assert.equal(db.listWorkerTurns(sw3.id, "res-cancel").length, 1);

      // 5) Cancelling during post-turn readonly audit cancels cleanly without starting recovery
      const auditDb = new PolySwarmDB(makeTempDir("poly-perm-audit-cancel-"));
      const auditEngine = new PolySwarmEngine({ db: auditDb, config });
      const auditOrigGet = (auditEngine as unknown as { registry: AdapterRegistry }).registry.get.bind(
        (auditEngine as unknown as { registry: AdapterRegistry }).registry,
      );
      (auditEngine as unknown as { registry: AdapterRegistry }).registry.get = (id: BackendId) => {
        const real = auditOrigGet(id);
        if (id !== "mock") return real;
        return {
          ...real,
          runTurn: async (input) => {
            const res = await real.runTurn(input);
            return {
              ...res,
              ok: false,
              errorKind: "permission_denied",
              errorMessage: "tool approval required for cmd",
              sessionId: "ses-ro-audit-cancel",
            };
          },
        };
      };
      let enterAudit!: () => void;
      const enteredAudit = new Promise<void>((r) => {
        enterAudit = r;
      });
      let releaseAudit!: () => void;
      const waitAudit = new Promise<void>((r) => {
        releaseAudit = r;
      });
      const origDetect = auditEngine.workspace.detectAndRollbackUnauthorizedWrites.bind(auditEngine.workspace);
      auditEngine.workspace.detectAndRollbackUnauthorizedWrites = async (...args) => {
        enterAudit();
        await waitAudit;
        return origDetect(...args);
      };
      try {
        const sw4 = await auditEngine.createSwarm({ title: "Audit cancel", repo_root: repo });
        await auditEngine.addWorker({
          swarm_id: sw4.id,
          name: "res-audit-cancel",
          role: "researcher",
          backend: "mock",
          workspace_mode: "inherit",
          brief: "Cancel during readonly audit",
        });
        await enteredAudit;
        assert.equal(auditEngine.cancelWorkerTurn(sw4.id, "res-audit-cancel"), true);
        releaseAudit();
        await waitForCondition(() => auditDb.getWorker(sw4.id, "res-audit-cancel")?.state === "stopped");
        assert.equal(auditDb.listWorkerTurns(sw4.id, "res-audit-cancel").length, 1);
        assert.equal(
          auditDb.readBoardTail(sw4.id, 50).some((m) => m.text.includes("[recover]") && m.text.includes("@res-audit-cancel")),
          false,
        );
      } finally {
        releaseAudit();
        auditEngine.shutdown();
        auditDb.close();
      }

      // 6) Cancelling during post-turn readonly audit on a successful review prevents publishing [review_pass]
      const okCancelDb = new PolySwarmDB(makeTempDir("poly-perm-audit-ok-cancel-"));
      const okCancelEngine = new PolySwarmEngine({ db: okCancelDb, config });
      const okCancelOrigGet = (okCancelEngine as unknown as { registry: AdapterRegistry }).registry.get.bind(
        (okCancelEngine as unknown as { registry: AdapterRegistry }).registry,
      );
      (okCancelEngine as unknown as { registry: AdapterRegistry }).registry.get = (id: BackendId) => {
        const real = okCancelOrigGet(id);
        if (id !== "mock") return real;
        return {
          ...real,
          runTurn: async (input) => {
            const res = await real.runTurn(input);
            return {
              ...res,
              ok: true,
              errorKind: "none",
              outputText: "@coordinator [review_pass] fixture",
              sessionId: "ses-ro-ok-cancel",
            };
          },
        };
      };
      let enterOkAudit!: () => void;
      const enteredOkAudit = new Promise<void>((r) => {
        enterOkAudit = r;
      });
      let releaseOkAudit!: () => void;
      const waitOkAudit = new Promise<void>((r) => {
        releaseOkAudit = r;
      });
      const origOkDetect = okCancelEngine.workspace.detectAndRollbackUnauthorizedWrites.bind(okCancelEngine.workspace);
      okCancelEngine.workspace.detectAndRollbackUnauthorizedWrites = async (...args) => {
        enterOkAudit();
        await waitOkAudit;
        return origOkDetect(...args);
      };
      try {
        const sw5 = await okCancelEngine.createSwarm({ title: "Audit ok cancel", repo_root: repo });
        await okCancelEngine.addWorker({
          swarm_id: sw5.id,
          name: "rev-audit-cancel",
          role: "verifier",
          backend: "mock",
          workspace_mode: "inherit",
          brief: "Review fixture",
        });
        await enteredOkAudit;
        assert.equal(okCancelEngine.cancelWorkerTurn(sw5.id, "rev-audit-cancel"), true);
        releaseOkAudit();
        await waitForCondition(() => okCancelDb.getWorker(sw5.id, "rev-audit-cancel")?.state === "stopped");
        const turn = okCancelDb.getLatestWorkerTurn(sw5.id, "rev-audit-cancel")!;
        assert.equal(turn.status, "cancelled");
        assert.equal(
          okCancelDb
            .readBoardTail(sw5.id, 50)
            .some((m) => m.sender === "rev-audit-cancel" && m.text.includes("review_pass")),
          false,
        );
      } finally {
        releaseOkAudit();
        okCancelEngine.shutdown();
        okCancelDb.close();
      }
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("suspends a mock write approval until respondApproval, and hides approval text from the model snapshot", async () => {
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-approval-allow-");
    const db = new PolySwarmDB(dir);
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
    const engine = new PolySwarmEngine({ db, config });
    installApprovalMock(engine);
    let approvalRequests = 0;
    let pendingNotice: ReturnType<typeof engine.waitForBoard> | undefined;
    const requestApproval = engine.approvals.requestApproval.bind(engine.approvals);
    engine.approvals.requestApproval = (async (...args: Parameters<typeof engine.approvals.requestApproval>) => {
      approvalRequests += 1;
      const id = args[0].swarmId;
      pendingNotice = engine.waitForBoard({
        swarm_id: id, since: db.readBoardTail(id, 1)[0]?.seq ?? 0,
        mentions_only_for: "coordinator", timeout_ms: 5000,
      });
      return requestApproval(...args);
    }) as typeof engine.approvals.requestApproval;
    try {
      const swarm = await engine.createSwarm({ title: "Approval allow", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        backend: "mock",
        model: "fixture",
        workspace_mode: "inherit",
        brief: '[MOCK:{"approvals":[{"title":"Edit app.ts","actionKind":"write","preview":"patch <script>"}],"text":"@coordinator [done] edited","sessionId":"ses-ok"}]',
      });
      await waitForCondition(() => db.listSwarmApprovals(swarm.id, { status: "pending" }).length === 1);
      const dash = await engine.getDashboardSnapshot(swarm.id);
      assert.equal(dash.pending_approval_count, 1);
      assert.equal(dash.pending_approvals?.[0]?.title, "Edit app.ts");
      assert.equal(dash.ui_focus.worker_name, "dev");
      assert.ok(pendingNotice);
      const notices = await pendingNotice;
      const notice = notices.find(m => m.tag === "system" && m.text.includes("等待工具审批"));
      assert.ok(notice);
      assert.doesNotMatch(notice.text, /Edit app|patch <script>|action_token/);
      assert.equal(dash.ui_action_token, engine.getUiActionToken());
      assert.equal(dash.workers.find((worker) => worker.name === "dev")?.pending_approval_count, 1);
      assert.equal(dash.workers.find((worker) => worker.name === "dev")?.takeover?.supported, false);
      const model = await engine.getModelSnapshot(swarm.id);
      assert.equal(model.pending_approvals, undefined);
      assert.equal(model.ui_action_token, undefined);
      assert.equal(model.pending_approval_count, 1);
      assert.equal(model.workers.find((worker) => worker.name === "dev")?.takeover, undefined);
      assert.equal(model.workers.find((worker) => worker.name === "dev")?.pending_approval_count, 1);
      const serialized = JSON.stringify(model);
      assert.equal(serialized.includes(engine.getUiActionToken()), false);
      assert.equal(serialized.includes("Edit app.ts"), false);
      assert.equal(serialized.includes("patch <script>"), false);
      const detail = await engine.getWorkerDetail(swarm.id, "dev");
      assert.equal(detail.approvals?.length, 1);
      const approvalId = dash.pending_approvals?.[0]?.id;
      assert.ok(approvalId);
      const resolved = engine.respondApproval({
        swarm_id: swarm.id,
        approval_id: approvalId,
        decision: "allow_once",
      });
      assert.equal(resolved.decision, "allow_once");
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, "dev")?.status === "completed");
      const worker = db.getWorker(swarm.id, "dev");
      assert.equal(worker?.session_id, "ses-ok");
      assert.equal(worker?.session_protocol, "headless_cli");
      assert.equal(db.getToolApproval(approvalId)?.delivery_status, "sent");
      assert.equal(
        db.readBoardTail(swarm.id, 20).some((message) => message.sender === "dev" && message.text.includes("[done]")),
        true,
      );
      assert.equal(approvalRequests, 1);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("fails a mock write turn when the approval is rejected", async () => {
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-approval-reject-");
    const db = new PolySwarmDB(dir);
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
    const engine = new PolySwarmEngine({ db, config });
    installApprovalMock(engine);
    try {
      const swarm = await engine.createSwarm({ title: "Approval reject", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        backend: "mock",
        model: "fixture",
        workspace_mode: "inherit",
        brief: '[MOCK:{"approvals":[{"title":"Run tests","actionKind":"execute"}],"text":"@coordinator [done] ran"}]',
      });
      await waitForCondition(() => db.listSwarmApprovals(swarm.id, { status: "pending" }).length === 1);
      const approvalId = db.listSwarmApprovals(swarm.id, { status: "pending" })[0]!.id;
      engine.respondApproval({ swarm_id: swarm.id, approval_id: approvalId, decision: "reject_once" });
      await waitForCondition(() => db.getWorker(swarm.id, "dev")?.state === "error");
      const turn = db.getLatestWorkerTurn(swarm.id, "dev");
      assert.equal(turn?.status, "failed");
      assert.equal(turn?.error_kind, "permission_denied");
      assert.equal(
        db.readBoardTail(swarm.id, 20).some((message) => message.sender === "dev" && message.text.includes("[done] ran")),
        false,
      );
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("marks a readonly turn failed when the write audit throws and does not publish review_pass", async () => {
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-audit-throw-");
    const db = new PolySwarmDB(dir);
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
    const engine = new PolySwarmEngine({ db, config });
    engine.workspace.detectAndRollbackUnauthorizedWrites = async () => {
      throw new Error("audit boom");
    };
    try {
      const swarm = await engine.createSwarm({ title: "Audit throw", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "rev",
        role: "verifier",
        backend: "mock",
        model: "fixture",
        workspace_mode: "inherit",
        brief: '[MOCK:{"text":"@coordinator [review_pass] looks good","sessionId":"ses-audit"}]',
      });
      await waitForCondition(() => db.getWorker(swarm.id, "rev")?.state === "error");
      const turn = db.getLatestWorkerTurn(swarm.id, "rev");
      assert.equal(turn?.status, "failed");
      assert.equal(turn?.error_kind, "config_error");
      assert.match(turn?.error_message ?? "", /audit boom/);
      assert.equal(
        db.readBoardTail(swarm.id, 30).some((message) => message.sender === "rev" && message.text.includes("[review_pass]")),
        false,
      );
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("builds quoted terminal takeover commands and refuses unsafe sessions", async () => {
    const root = makeTempDir("poly-takeover-");
    const cwd = path.join(root, "o'brien");
    fs.mkdirSync(cwd);
    const swarm = takeoverSwarm(cwd);
    assert.equal(shellSingleQuote("a'b"), "'a'\\''b'");
    const quoted = takeoverWorker(cwd, { session_id: "ses'1" });
    assert.deepEqual(buildTerminalTakeover(quoted, swarm), {
      supported: true,
      command: `cd ${shellSingleQuote(cwd)} && codex resume ${shellSingleQuote("ses'1")}`,
      reason: null,
    });
    const templates: Array<[WorkerRecord["backend"], string]> = [
      ["grok", `cd ${shellSingleQuote(cwd)} && grok -r ${shellSingleQuote("ses-1")} --cwd ${shellSingleQuote(cwd)}`],
      ["codebuddy", `cd ${shellSingleQuote(cwd)} && codebuddy -r ${shellSingleQuote("ses-1")}`],
      ["cursor", `cd ${shellSingleQuote(cwd)} && cursor-agent --resume ${shellSingleQuote("ses-1")} --workspace ${shellSingleQuote(cwd)}`],
      ["agy", `cd ${shellSingleQuote(cwd)} && agy --conversation ${shellSingleQuote("ses-1")}`],
    ];
    for (const [backend, command] of templates) {
      const info = buildTerminalTakeover(takeoverWorker(cwd, { backend, session_id: "ses-1" }), swarm);
      assert.equal(info.supported, true);
      assert.equal(info.command, command);
      assert.equal(info.command?.includes("extraArgs"), false);
      assert.equal(info.command?.includes("--last"), false);
    }
    const refused: Array<[Partial<WorkerRecord>, string]> = [
      [{ role: "verifier" }, "只读角色"],
      [{ role: "researcher" }, "只读角色"],
      [{ state: "working" }, "正在运行"],
      [{ state: "killed" }, "已释放"],
      [{ session_protocol: "acp" }, "ACP"],
      [{ agy_account_id: "a".repeat(24) }, "AGY"],
      [{ session_id: "  " }, "会话 ID"],
      [{ session_id: "-rf" }, "'-'"],
      [{ session_id: "bad\nid" }, "控制字符"],
      [{ workspace_path: "bad\npath" }, "工作区路径"],
      [{ workspace_path: path.join(cwd, "missing") }, "不存在"],
      [{ backend: "mock" }, "暂不支持"],
      [{ backend: "opencode" }, "暂不支持"],
    ];
    for (const [patch, reason] of refused) {
      const info = buildTerminalTakeover(takeoverWorker(cwd, patch), swarm);
      assert.equal(info.supported, false);
      assert.equal(info.command, null);
      assert.match(info.reason ?? "", new RegExp(reason));
    }
  });

  it("does not resume an unlabeled legacy session in an ACP turn", async () => {
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-legacy-acp-");
    const db = new PolySwarmDB(dir);
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
    config.backends.codebuddy = { enabled: true, protocol: "acp" };
    const engine = new PolySwarmEngine({ db, config });
    const seen: Array<string | null> = [];
    const registry = (engine as unknown as { registry: AdapterRegistry }).registry;
    const orig = registry.get.bind(registry);
    registry.get = ((id: BackendId): WorkerAdapter => {
      const real = orig(id);
      if (id !== "codebuddy") return real;
      return {
        ...real,
        async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
          seen.push(input.sessionId ?? null);
          return {
            ok: true,
            outputText: "@coordinator [done] acp",
            sessionId: input.sessionId ?? "fresh-acp",
            errorKind: "none",
            errorMessage: null,
            usage: { accuracy: "exact", input_tokens: 1, output_tokens: 1, total_tokens: 2, cost_usd: 0 },
            durationMs: 1,
            toolCallsCount: 0,
            exitCode: 0,
          };
        },
      };
    }) as AdapterRegistry["get"];
    try {
      const swarm = await engine.createSwarm({ title: "Legacy ACP", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "cb",
        role: "author",
        backend: "codebuddy",
        model: "fixture",
        workspace_mode: "inherit",
        brief: "start",
      });
      await waitForCondition(() => seen.length === 1 && db.getWorker(swarm.id, "cb")?.state === "waiting");
      assert.equal(seen[0], null);
      db.updateWorkerSession(swarm.id, "cb", "legacy-cli", false, null);
      await engine.postMessage({ swarm_id: swarm.id, sender: "coordinator", tag: "update", text: "@cb continue unlabeled" });
      await waitForCondition(() => seen.length === 2 && db.getWorker(swarm.id, "cb")?.state === "waiting");
      assert.equal(seen[1], null);
      assert.equal(db.getLatestWorkerTurn(swarm.id, "cb")?.session_id_used, null);
      db.updateWorkerSession(swarm.id, "cb", "keep-acp", false, "acp");
      await engine.postMessage({ swarm_id: swarm.id, sender: "coordinator", tag: "update", text: "@cb continue labeled" });
      await waitForCondition(() => seen.length === 3 && db.getWorker(swarm.id, "cb")?.state === "waiting");
      assert.equal(seen[2], "keep-acp");
      assert.equal(db.getLatestWorkerTurn(swarm.id, "cb")?.session_id_used, "keep-acp");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("starts the approval deadline when the write lock is acquired", async () => {
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-lock-budget-");
    const db = new PolySwarmDB(dir);
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
    config.defaultTurnTimeoutMs = 1000;
    const engine = new PolySwarmEngine({ db, config });
    let holderEntered = false;
    const remainings: number[] = [];
    const timeouts: number[] = [];
    const requestApproval = engine.approvals.requestApproval.bind(engine.approvals);
    engine.approvals.requestApproval = (async (...args: Parameters<typeof engine.approvals.requestApproval>) => {
      remainings.push(args[0].remainingTurnMs ?? -1);
      return requestApproval(...args);
    }) as typeof engine.approvals.requestApproval;
    const registry = (engine as unknown as { registry: AdapterRegistry }).registry;
    const orig = registry.get.bind(registry);
    registry.get = ((id: BackendId): WorkerAdapter => {
      const real = orig(id);
      if (id !== "mock") return real;
      return {
        ...real,
        async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
          const triggerAt = input.prompt.lastIndexOf("Current Trigger Message");
          const trigger = triggerAt >= 0 ? input.prompt.slice(triggerAt) : input.prompt;
          if (trigger.includes("HOLD_LOCK")) {
            holderEntered = true;
            await new Promise((resolve) => setTimeout(resolve, 1500));
            return {
              ok: true, outputText: "held", sessionId: "hold", errorKind: "none", errorMessage: null,
              usage: { accuracy: "exact", input_tokens: 1, output_tokens: 1, total_tokens: 2, cost_usd: 0 },
              durationMs: 1500, toolCallsCount: 0, exitCode: 0,
            };
          }
          timeouts.push(input.timeoutMs);
          const resolution = await input.approvalBridge!.requestApproval({
            rpcId: "queued",
            connectionId: "queued",
            actionKind: "write",
            title: "Queued edit",
            preview: "patch",
            options: [
              { option_id: "allow-once", label: "Allow once", kind: "allow_once" },
              { option_id: "reject-once", label: "Reject", kind: "reject_once" },
            ],
          }, input.signal);
          return {
            ok: resolution.decision === "allow_once",
            outputText: resolution.decision === "allow_once" ? "@coordinator [done] waited" : "",
            sessionId: "waiter",
            errorKind: resolution.decision === "allow_once" ? "none" : "permission_denied",
            errorMessage: resolution.decision === "allow_once" ? null : resolution.decision,
            usage: { accuracy: "exact", input_tokens: 1, output_tokens: 1, total_tokens: 2, cost_usd: 0 },
            durationMs: 1,
            toolCallsCount: 1,
            exitCode: resolution.decision === "allow_once" ? 0 : 1,
          };
        },
      };
    }) as AdapterRegistry["get"];
    try {
      const swarm = await engine.createSwarm({ title: "Lock budget", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id, name: "holder", role: "author", backend: "mock", model: "fixture",
        workspace_mode: "inherit", brief: "HOLD_LOCK",
      });
      await waitForCondition(() => holderEntered);
      await engine.addWorker({
        swarm_id: swarm.id, name: "waiter", role: "author", backend: "mock", model: "fixture",
        workspace_mode: "inherit", brief: "NEED_APPROVAL",
      });
      await waitForCondition(() => db.listSwarmApprovals(swarm.id, { status: "pending" }).some((row) => row.worker_name === "waiter"), 8000);
      assert.equal(timeouts[0], 1000);
      assert.ok((remainings[0] ?? 0) >= 700, `remainingTurnMs=${remainings[0]}`);
      const approvalId = db.listSwarmApprovals(swarm.id, { status: "pending" }).find((row) => row.worker_name === "waiter")!.id;
      engine.respondApproval({ swarm_id: swarm.id, approval_id: approvalId, decision: "allow_once" });
      await waitForCondition(() => db.getWorker(swarm.id, "waiter")?.state === "waiting" && db.getWorker(swarm.id, "holder")?.state === "waiting", 8000);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("releases the shared write lock and settles approvals when a swarm finishes", async () => {
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-finish-lock-");
    const db = new PolySwarmDB(dir);
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
    const engine = new PolySwarmEngine({ db, config });
    let nextEntered = false;
    const registry = (engine as unknown as { registry: AdapterRegistry }).registry;
    const orig = registry.get.bind(registry);
    registry.get = ((id: BackendId): WorkerAdapter => {
      const real = orig(id);
      if (id !== "mock") return real;
      return {
        ...real,
        async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
          const triggerAt = input.prompt.lastIndexOf("Current Trigger Message");
          const trigger = triggerAt >= 0 ? input.prompt.slice(triggerAt) : input.prompt;
          if (!trigger.includes("NEED_APPROVAL")) {
            nextEntered = true;
            return {
              ok: true, outputText: "@coordinator [done] wrote", sessionId: "next", errorKind: "none", errorMessage: null,
              usage: { accuracy: "exact", input_tokens: 1, output_tokens: 1, total_tokens: 2, cost_usd: 0 },
              durationMs: 1, toolCallsCount: 0, exitCode: 0,
            };
          }
          const resolution = await input.approvalBridge!.requestApproval({
            rpcId: "finish-lock",
            connectionId: "finish-lock",
            actionKind: "write",
            title: "Hold the workspace",
            preview: "patch",
            options: [
              { option_id: "allow-once", label: "Allow once", kind: "allow_once" },
              { option_id: "reject-once", label: "Reject", kind: "reject_once" },
            ],
          }, input.signal);
          return {
            ok: false,
            outputText: "",
            sessionId: "held",
            errorKind: resolution.decision === "cancelled" ? "cancelled" : "permission_denied",
            errorMessage: resolution.decision,
            usage: { accuracy: "exact", input_tokens: 1, output_tokens: 0, total_tokens: 1, cost_usd: 0 },
            durationMs: 1,
            toolCallsCount: 1,
            exitCode: 1,
          };
        },
      };
    }) as AdapterRegistry["get"];
    try {
      const swarm = await engine.createSwarm({ title: "Finish lock", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id, name: "holder", role: "author", backend: "mock", model: "fixture",
        workspace_mode: "inherit", brief: "NEED_APPROVAL",
      });
      await waitForCondition(() => db.listSwarmApprovals(swarm.id, { status: "pending" }).length === 1);
      const approvalId = db.listSwarmApprovals(swarm.id, { status: "pending" })[0]!.id;
      const started = Date.now();
      await engine.finishSwarm(swarm.id, "stop the pending write");
      assert.ok(Date.now() - started < 3000, "finishSwarm waited on the approval timeout");
      assert.equal(db.getSwarm(swarm.id)?.status, "done");
      assert.equal(db.listSwarmApprovals(swarm.id, { status: "pending" }).length, 0);
      assert.equal(db.getToolApproval(approvalId)?.status, "resolved");
      assert.equal(db.getToolApproval(approvalId)?.decision, "cancelled");
      assert.notEqual(db.getLatestWorkerTurn(swarm.id, "holder")?.status, "running");

      const next = await engine.createSwarm({ title: "Next writer", repo_root: repo });
      await engine.addWorker({
        swarm_id: next.id, name: "writer", role: "author", backend: "mock", model: "fixture",
        workspace_mode: "inherit", brief: "WRITE_NOW",
      });
      await waitForCondition(() => nextEntered && db.getWorker(next.id, "writer")?.state === "waiting", 3000);
      assert.equal(db.getLatestWorkerTurn(next.id, "writer")?.status, "completed");

      await engine.reopenSwarm(swarm.id);
      assert.equal(db.getSwarm(swarm.id)?.status, "active");
      assert.throws(
        () => engine.respondApproval({ swarm_id: swarm.id, approval_id: approvalId, decision: "allow_once" }),
        /already resolved/i,
      );
      assert.equal(db.getToolApproval(approvalId)?.decision, "cancelled");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("finishes a queued swarm without waiting for another swarm to release its slot or write lock", async () => {
    const quietResult = (sessionId: string): AdapterRunResult => ({
      ok: true,
      outputText: "@coordinator [done] wrote",
      sessionId,
      errorKind: "none",
      errorMessage: null,
      usage: { accuracy: "exact", input_tokens: 1, output_tokens: 1, total_tokens: 2, cost_usd: 0 },
      durationMs: 1,
      toolCallsCount: 0,
      exitCode: 0,
    });
    const repo = await initTempRepo();
    const slotDir = makeTempDir("poly-finish-slot-");
    const slotDb = new PolySwarmDB(slotDir);
    const slotConfig = loadPolySwarmConfig(path.join(slotDir, "backends.json"));
    slotConfig.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
    slotConfig.maxConcurrency = 1;
    const slotEngine = new PolySwarmEngine({ db: slotDb, config: slotConfig });
    let slotEntries = 0;
    let releaseSlot!: () => void;
    let slotReleased = false;
    const slotHold = new Promise<void>((resolve) => {
      releaseSlot = () => {
        slotReleased = true;
        resolve();
      };
    });
    const slotRegistry = (slotEngine as unknown as { registry: AdapterRegistry }).registry;
    const slotOrig = slotRegistry.get.bind(slotRegistry);
    slotRegistry.get = ((id: BackendId): WorkerAdapter => {
      const real = slotOrig(id);
      if (id !== "mock") return real;
      return {
        ...real,
        async runTurn(): Promise<AdapterRunResult> {
          slotEntries += 1;
          return quietResult("slot-a");
        },
      };
    }) as AdapterRegistry["get"];
    const slotFlight = slotEngine.runWithConcurrencySlot(() => slotHold);
    try {
      const queued = await slotEngine.createSwarm({ title: "Queued on slot", repo_root: repo });
      await slotEngine.addWorker({
        swarm_id: queued.id, name: "dev", role: "author", backend: "mock", model: "fixture",
        workspace_mode: "inherit", brief: "OLD_WRITE",
      });
      await waitForCondition(() => slotDb.getPendingDispatch(queued.id, "dev")?.status === "claimed");
      assert.equal(slotEntries, 0);
      const started = Date.now();
      await slotEngine.finishSwarm(queued.id, "stop the queued slot");
      assert.ok(Date.now() - started < 1000, "finishSwarm waited for the concurrency slot");
      assert.equal(slotReleased, false);
      assert.equal(slotDb.getSwarm(queued.id)?.status, "done");
      assert.equal(slotEntries, 0);
    } finally {
      releaseSlot();
      await slotFlight;
      slotEngine.shutdown();
      slotDb.close();
    }

    const lockDir = makeTempDir("poly-finish-lock-queue-");
    const lockDb = new PolySwarmDB(lockDir);
    const lockConfig = loadPolySwarmConfig(path.join(lockDir, "backends.json"));
    lockConfig.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
    const lockEngine = new PolySwarmEngine({ db: lockDb, config: lockConfig });
    let lockEntries = 0;
    let holderEntered = false;
    let releaseLock!: () => void;
    let lockReleased = false;
    const lockHold = new Promise<void>((resolve) => {
      releaseLock = () => {
        lockReleased = true;
        resolve();
      };
    });
    const lockRegistry = (lockEngine as unknown as { registry: AdapterRegistry }).registry;
    const lockOrig = lockRegistry.get.bind(lockRegistry);
    lockRegistry.get = ((id: BackendId): WorkerAdapter => {
      const real = lockOrig(id);
      if (id !== "mock") return real;
      return {
        ...real,
        async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
          const triggerAt = input.prompt.lastIndexOf("Current Trigger Message");
          const trigger = triggerAt >= 0 ? input.prompt.slice(triggerAt) : input.prompt;
          if (trigger.includes("HOLD_LOCK")) {
            holderEntered = true;
            await lockHold;
            return quietResult("holder");
          }
          lockEntries += 1;
          return quietResult("queued");
        },
      };
    }) as AdapterRegistry["get"];
    let holderId = "";
    try {
      const holder = await lockEngine.createSwarm({ title: "Lock holder", repo_root: repo });
      holderId = holder.id;
      await lockEngine.addWorker({
        swarm_id: holder.id, name: "holder", role: "author", backend: "mock", model: "fixture",
        workspace_mode: "inherit", brief: "HOLD_LOCK",
      });
      await waitForCondition(() => holderEntered);
      const queued = await lockEngine.createSwarm({ title: "Queued on lock", repo_root: repo });
      await lockEngine.addWorker({
        swarm_id: queued.id, name: "dev", role: "author", backend: "mock", model: "fixture",
        workspace_mode: "inherit", brief: "OLD_WRITE",
      });
      await waitForCondition(() => lockDb.getLatestWorkerTurn(queued.id, "dev")?.status === "running");
      assert.equal(lockEntries, 0);
      const started = Date.now();
      await lockEngine.finishSwarm(queued.id, "stop the queued lock");
      assert.ok(Date.now() - started < 1000, "finishSwarm waited for the write lock");
      assert.equal(lockReleased, false);
      assert.equal(lockDb.getSwarm(queued.id)?.status, "done");
      assert.equal(lockEntries, 0);
      assert.notEqual(lockDb.getLatestWorkerTurn(queued.id, "dev")?.status, "running");
    } finally {
      releaseLock();
      if (holderId) {
        await waitForCondition(() => lockDb.getWorker(holderId, "holder")?.state === "waiting").catch(() => {});
      }
      lockEngine.shutdown();
      lockDb.close();
    }
  });

  it("does not replay a cleared write dispatch when a queued swarm is reopened", async () => {
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-finish-replay-");
    const db = new PolySwarmDB(dir);
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
    config.maxConcurrency = 1;
    const engine = new PolySwarmEngine({ db, config });
    let entries = 0;
    let releaseHolder!: () => void;
    let holderReleased = false;
    const hold = new Promise<void>((resolve) => {
      releaseHolder = () => {
        holderReleased = true;
        resolve();
      };
    });
    const flight = engine.runWithConcurrencySlot(() => hold);
    const registry = (engine as unknown as { registry: AdapterRegistry }).registry;
    const orig = registry.get.bind(registry);
    registry.get = ((id: BackendId): WorkerAdapter => {
      const real = orig(id);
      if (id !== "mock") return real;
      return {
        ...real,
        async runTurn(): Promise<AdapterRunResult> {
          entries += 1;
          return {
            ok: true,
            outputText: "@coordinator [done] wrote",
            sessionId: "replayed",
            errorKind: "none",
            errorMessage: null,
            usage: { accuracy: "exact", input_tokens: 1, output_tokens: 1, total_tokens: 2, cost_usd: 0 },
            durationMs: 1,
            toolCallsCount: 0,
            exitCode: 0,
          };
        },
      };
    }) as AdapterRegistry["get"];
    try {
      const swarm = await engine.createSwarm({ title: "Replay guard", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", backend: "mock", model: "fixture",
        workspace_mode: "inherit", brief: "OLD_WRITE",
      });
      await waitForCondition(() => db.getPendingDispatch(swarm.id, "dev")?.status === "claimed");
      assert.equal(entries, 0);
      const finishPromise = engine.finishSwarm(swarm.id, "stop before reopen");
      await waitForCondition(() => db.getSwarm(swarm.id)?.status === "done");
      const reopenPromise = engine.reopenSwarm(swarm.id);
      let timer: NodeJS.Timeout | undefined;
      const raced = await Promise.race([
        finishPromise.then(() => "finished" as const),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), 1000);
        }),
      ]);
      clearTimeout(timer);
      assert.equal(raced, "finished");
      await reopenPromise;
      assert.equal(db.getSwarm(swarm.id)?.status, "active");
      assert.equal(holderReleased, false);
      assert.equal(entries, 0);
      releaseHolder();
      await flight;
      await finishPromise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(entries, 0);
      assert.notEqual(db.getLatestWorkerTurn(swarm.id, "dev")?.status, "completed");
    } finally {
      releaseHolder();
      await flight;
      engine.shutdown();
      db.close();
    }
  });

  it("runs a brief posted while finish and reopen overlap, without waiting for it", async () => {
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-finish-reschedule-");
    const db = new PolySwarmDB(dir);
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
    config.maxConcurrency = 1;
    const engine = new PolySwarmEngine({ db, config });
    const seen: string[] = [];
    let releaseHolder!: () => void;
    let holderReleased = false;
    const hold = new Promise<void>((resolve) => {
      releaseHolder = () => {
        holderReleased = true;
        resolve();
      };
    });
    const flight = engine.runWithConcurrencySlot(() => hold);
    const registry = (engine as unknown as { registry: AdapterRegistry }).registry;
    const orig = registry.get.bind(registry);
    registry.get = ((id: BackendId): WorkerAdapter => {
      const real = orig(id);
      if (id !== "mock") return real;
      return {
        ...real,
        async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
          const triggerAt = input.prompt.lastIndexOf("Current Trigger Message");
          const trigger = triggerAt >= 0 ? input.prompt.slice(triggerAt) : input.prompt;
          seen.push(trigger.includes("NEW_WRITE") ? "new" : "old");
          return {
            ok: true,
            outputText: "@coordinator [done] wrote",
            sessionId: "rescheduled",
            errorKind: "none",
            errorMessage: null,
            usage: { accuracy: "exact", input_tokens: 1, output_tokens: 1, total_tokens: 2, cost_usd: 0 },
            durationMs: 1,
            toolCallsCount: 0,
            exitCode: 0,
          };
        },
      };
    }) as AdapterRegistry["get"];
    try {
      const swarm = await engine.createSwarm({ title: "Reschedule", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", backend: "mock", model: "fixture",
        workspace_mode: "inherit", brief: "OLD_WRITE",
      });
      await waitForCondition(() => db.getPendingDispatch(swarm.id, "dev")?.status === "claimed");
      const finishPromise = engine.finishSwarm(swarm.id, "stop before the new brief");
      const interleaved = new Promise<string[]>((resolve, reject) => {
        queueMicrotask(() => {
          try {
            assert.equal(db.getSwarm(swarm.id)?.status, "done");
            const reopenP = engine.reopenSwarm(swarm.id);
            const postP = engine.postMessage({
              swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: "@dev NEW_WRITE",
            });
            void Promise.all([reopenP, postP]).then(([, posted]) => resolve(posted.woken), reject);
          } catch (err) {
            reject(err);
          }
        });
      });
      let timer: NodeJS.Timeout | undefined;
      const raced = await Promise.race([
        finishPromise.then(() => "finished" as const),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), 1000);
        }),
      ]);
      clearTimeout(timer);
      assert.equal(raced, "finished");
      assert.deepEqual(await interleaved, ["dev"]);
      assert.equal(holderReleased, false);
      assert.deepEqual(seen, []);
      releaseHolder();
      await flight;
      await finishPromise;
      await waitForCondition(() => seen.length === 1 && db.getPendingDispatch(swarm.id, "dev") == null);
      assert.deepEqual(seen, ["new"]);
      assert.equal(db.getLatestWorkerTurn(swarm.id, "dev")?.status, "completed");
    } finally {
      releaseHolder();
      await flight;
      engine.shutdown();
      db.close();
    }
  });

  it("reports cancellation of a queued worker and still runs the next brief", async () => {
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-cancel-queued-");
    const db = new PolySwarmDB(dir);
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
    config.maxConcurrency = 1;
    const engine = new PolySwarmEngine({ db, config });
    const seen: string[] = [];
    let releaseHolder!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    const flight = engine.runWithConcurrencySlot(() => hold);
    const registry = (engine as unknown as { registry: AdapterRegistry }).registry;
    const orig = registry.get.bind(registry);
    registry.get = ((id: BackendId): WorkerAdapter => {
      const real = orig(id);
      if (id !== "mock") return real;
      return {
        ...real,
        async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
          const triggerAt = input.prompt.lastIndexOf("Current Trigger Message");
          const trigger = triggerAt >= 0 ? input.prompt.slice(triggerAt) : input.prompt;
          seen.push(trigger.includes("NEW_WRITE") ? "new" : "old");
          return {
            ok: true,
            outputText: "@coordinator [done] wrote",
            sessionId: "after-cancel",
            errorKind: "none",
            errorMessage: null,
            usage: { accuracy: "exact", input_tokens: 1, output_tokens: 1, total_tokens: 2, cost_usd: 0 },
            durationMs: 1,
            toolCallsCount: 0,
            exitCode: 0,
          };
        },
      };
    }) as AdapterRegistry["get"];
    try {
      const swarm = await engine.createSwarm({ title: "Cancel queued", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", backend: "mock", model: "fixture",
        workspace_mode: "inherit", brief: "OLD_WRITE",
      });
      await waitForCondition(() => db.getPendingDispatch(swarm.id, "dev")?.status === "claimed");
      assert.equal(engine.cancelWorkerTurn(swarm.id, "dev"), true);
      const posted = engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: "@dev NEW_WRITE",
      });
      releaseHolder();
      await flight;
      assert.deepEqual((await posted).woken, ["dev"]);
      await waitForCondition(() => seen.length === 1 && db.getPendingDispatch(swarm.id, "dev") == null);
      assert.deepEqual(seen, ["new"]);
      assert.equal(db.getLatestWorkerTurn(swarm.id, "dev")?.status, "completed");
    } finally {
      releaseHolder();
      await flight;
      engine.shutdown();
      db.close();
    }
  });

  it("returns from finish while a reopened write waits behind another swarm's lock", async () => {
    const quiet = (sessionId: string): AdapterRunResult => ({
      ok: true,
      outputText: "@coordinator [done] wrote",
      sessionId,
      errorKind: "none",
      errorMessage: null,
      usage: { accuracy: "exact", input_tokens: 1, output_tokens: 1, total_tokens: 2, cost_usd: 0 },
      durationMs: 1,
      toolCallsCount: 0,
      exitCode: 0,
    });
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-finish-lock-reopen-");
    const db = new PolySwarmDB(dir);
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
    const engine = new PolySwarmEngine({ db, config });
    const seen: string[] = [];
    let holderEntered = false;
    let releaseLock!: () => void;
    let lockReleased = false;
    const lockHold = new Promise<void>((resolve) => {
      releaseLock = () => {
        lockReleased = true;
        resolve();
      };
    });
    const registry = (engine as unknown as { registry: AdapterRegistry }).registry;
    const orig = registry.get.bind(registry);
    registry.get = ((id: BackendId): WorkerAdapter => {
      const real = orig(id);
      if (id !== "mock") return real;
      return {
        ...real,
        async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
          const triggerAt = input.prompt.lastIndexOf("Current Trigger Message");
          const trigger = triggerAt >= 0 ? input.prompt.slice(triggerAt) : input.prompt;
          if (trigger.includes("HOLD_LOCK")) {
            holderEntered = true;
            await lockHold;
            return quiet("holder");
          }
          seen.push(trigger.includes("NEW_WRITE") ? "new" : "old");
          return quiet("writer");
        },
      };
    }) as AdapterRegistry["get"];
    let holderId = "";
    try {
      const holder = await engine.createSwarm({ title: "Lock holder", repo_root: repo });
      holderId = holder.id;
      await engine.addWorker({
        swarm_id: holder.id, name: "holder", role: "author", backend: "mock", model: "fixture",
        workspace_mode: "inherit", brief: "HOLD_LOCK",
      });
      await waitForCondition(() => holderEntered);
      const queued = await engine.createSwarm({ title: "Queued writer", repo_root: repo });
      await engine.addWorker({
        swarm_id: queued.id, name: "dev", role: "author", backend: "mock", model: "fixture",
        workspace_mode: "inherit", brief: "OLD_WRITE",
      });
      await waitForCondition(() => db.getLatestWorkerTurn(queued.id, "dev")?.status === "running");
      assert.deepEqual(seen, []);
      const finishPromise = engine.finishSwarm(queued.id, "stop the queued writer");
      const interleaved = new Promise<string[]>((resolve, reject) => {
        queueMicrotask(() => {
          try {
            assert.equal(db.getSwarm(queued.id)?.status, "done");
            const reopenP = engine.reopenSwarm(queued.id);
            const postP = engine.postMessage({
              swarm_id: queued.id, sender: "coordinator", tag: "brief", text: "@dev NEW_WRITE",
            });
            void Promise.all([reopenP, postP]).then(([, posted]) => resolve(posted.woken), reject);
          } catch (err) {
            reject(err);
          }
        });
      });
      let timer: NodeJS.Timeout | undefined;
      const raced = await Promise.race([
        finishPromise.then(() => "finished" as const),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), 1000);
        }),
      ]);
      clearTimeout(timer);
      assert.equal(raced, "finished");
      assert.deepEqual(await interleaved, ["dev"]);
      assert.equal(lockReleased, false);
      assert.deepEqual(seen, []);
      releaseLock();
      if (holderId) {
        await waitForCondition(() => db.getWorker(holderId, "holder")?.state === "waiting");
      }
      await finishPromise;
      await waitForCondition(() => seen.length === 1 && db.getPendingDispatch(queued.id, "dev") == null);
      assert.deepEqual(seen, ["new"]);
      assert.equal(db.getLatestWorkerTurn(queued.id, "dev")?.status, "completed");
    } finally {
      releaseLock();
      if (holderId) {
        await waitForCondition(() => db.getWorker(holderId, "holder")?.state === "waiting").catch(() => {});
      }
      engine.shutdown();
      db.close();
    }
  });

  it("returns from finish before a reopened approval and drops an empty follow-up", async () => {
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-finish-approval-reopen-");
    const db = new PolySwarmDB(dir);
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
    config.defaultTurnTimeoutMs = 60_000;
    const engine = new PolySwarmEngine({ db, config });
    const seen: string[] = [];
    const registry = (engine as unknown as { registry: AdapterRegistry }).registry;
    const orig = registry.get.bind(registry);
    const approvalOptions = [
      { option_id: "allow-once", label: "Allow once", kind: "allow_once" as const },
      { option_id: "reject-once", label: "Reject", kind: "reject_once" as const },
    ];
    registry.get = ((id: BackendId): WorkerAdapter => {
      const real = orig(id);
      if (id !== "mock") return real;
      return {
        ...real,
        async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
          const triggerAt = input.prompt.lastIndexOf("Current Trigger Message");
          const trigger = triggerAt >= 0 ? input.prompt.slice(triggerAt) : input.prompt;
          const kind = trigger.includes("NEW_APPROVAL") ? "new" : "old";
          seen.push(kind);
          if (!trigger.includes("NEED_APPROVAL") && !trigger.includes("NEW_APPROVAL")) {
            return {
              ok: true, outputText: "@coordinator [done] wrote", sessionId: "plain", errorKind: "none",
              errorMessage: null,
              usage: { accuracy: "exact", input_tokens: 1, output_tokens: 1, total_tokens: 2, cost_usd: 0 },
              durationMs: 1, toolCallsCount: 0, exitCode: 0,
            };
          }
          const resolution = await input.approvalBridge!.requestApproval({
            rpcId: kind,
            connectionId: kind,
            actionKind: "write",
            title: kind === "new" ? "New write" : "Old write",
            preview: "patch",
            options: approvalOptions,
          }, input.signal);
          return {
            ok: false,
            outputText: "",
            sessionId: kind,
            errorKind: resolution.decision === "cancelled" ? "cancelled" : "permission_denied",
            errorMessage: resolution.decision,
            usage: { accuracy: "exact", input_tokens: 1, output_tokens: 0, total_tokens: 1, cost_usd: 0 },
            durationMs: 1,
            toolCallsCount: 1,
            exitCode: 1,
          };
        },
      };
    }) as AdapterRegistry["get"];
    try {
      const swarm = await engine.createSwarm({ title: "Approval reopen", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", backend: "mock", model: "fixture",
        workspace_mode: "inherit", brief: "NEED_APPROVAL",
      });
      await waitForCondition(() => db.listSwarmApprovals(swarm.id, { status: "pending" }).length === 1);
      const oldApprovalId = db.listSwarmApprovals(swarm.id, { status: "pending" })[0]!.id;
      const finishPromise = engine.finishSwarm(swarm.id, "stop the held approval");
      const interleaved = new Promise<void>((resolve, reject) => {
        queueMicrotask(() => {
          try {
            assert.equal(db.getSwarm(swarm.id)?.status, "done");
            const reopenP = engine.reopenSwarm(swarm.id);
            const postP = engine.postMessage({
              swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: "@dev NEW_APPROVAL",
            });
            void Promise.all([reopenP, postP]).then(() => resolve(), reject);
          } catch (err) {
            reject(err);
          }
        });
      });
      let timer: NodeJS.Timeout | undefined;
      const raced = await Promise.race([
        finishPromise.then(() => "finished" as const),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), 1000);
        }),
      ]);
      clearTimeout(timer);
      assert.equal(raced, "finished");
      await interleaved;
      await finishPromise;
      await waitForCondition(() => db.listSwarmApprovals(swarm.id, { status: "pending" }).length === 1);
      const pending = db.listSwarmApprovals(swarm.id, { status: "pending" });
      assert.equal(pending.length, 1);
      assert.notEqual(pending[0]!.id, oldApprovalId);
      assert.equal(db.getToolApproval(oldApprovalId)?.decision, "cancelled");
      assert.deepEqual(seen, ["old", "new"]);
      const live = (engine as unknown as { activeTurnPromises: Map<string, Promise<void>> }).activeTurnPromises;
      assert.equal(live.has(`${swarm.id}::dev`), true);

      const slotDir = makeTempDir("poly-empty-follow-up-");
      const slotDb = new PolySwarmDB(slotDir);
      const slotConfig = loadPolySwarmConfig(path.join(slotDir, "backends.json"));
      slotConfig.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
      slotConfig.maxConcurrency = 1;
      const slotEngine = new PolySwarmEngine({ db: slotDb, config: slotConfig });
      let releaseSlot!: () => void;
      const slotHold = new Promise<void>((resolve) => {
        releaseSlot = resolve;
      });
      const slotFlight = slotEngine.runWithConcurrencySlot(() => slotHold);
      const slotRegistry = (slotEngine as unknown as { registry: AdapterRegistry }).registry;
      const slotOrig = slotRegistry.get.bind(slotRegistry);
      slotRegistry.get = ((id: BackendId): WorkerAdapter => {
        const real = slotOrig(id);
        if (id !== "mock") return real;
        return { ...real, async runTurn(): Promise<AdapterRunResult> {
          return {
            ok: true, outputText: "@coordinator [done] wrote", sessionId: "empty", errorKind: "none",
            errorMessage: null,
            usage: { accuracy: "exact", input_tokens: 1, output_tokens: 1, total_tokens: 2, cost_usd: 0 },
            durationMs: 1, toolCallsCount: 0, exitCode: 0,
          };
        } };
      }) as AdapterRegistry["get"];
      try {
        const queued = await slotEngine.createSwarm({ title: "Empty follow-up", repo_root: repo });
        await slotEngine.addWorker({
          swarm_id: queued.id, name: "dev", role: "author", backend: "mock", model: "fixture",
          workspace_mode: "inherit", brief: "OLD_WRITE",
        });
        await waitForCondition(() => slotDb.getPendingDispatch(queued.id, "dev")?.status === "claimed");
        const posted = slotEngine.postMessage({
          swarm_id: queued.id, sender: "coordinator", tag: "brief", text: "@dev NEW_WRITE",
        });
        assert.equal(slotEngine.cancelWorkerTurn(queued.id, "dev"), true);
        await posted;
        await new Promise<void>((resolve) => setImmediate(resolve));
        const turns = (slotEngine as unknown as { activeTurnPromises: Map<string, Promise<void>> }).activeTurnPromises;
        assert.equal(turns.has(`${queued.id}::dev`), false);
        assert.equal(slotDb.getPendingDispatch(queued.id, "dev") ?? null, null);
      } finally {
        releaseSlot();
        await slotFlight;
        slotEngine.shutdown();
        slotDb.close();
      }
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("tightens default staff dispatch for protected readonly templates, blocks escalation, and persists East Asian avatars", async () => {
    const dir = makeTempDir("poly-staff-cross-role-");
    const repo = await initTempRepo();
    const fakeTrae = path.join(dir, "fake-trae");
    fs.writeFileSync(fakeTrae, `#!/bin/sh
if [ "$1" = --version ]; then echo fixture; exit 0; fi
cat >/dev/null
echo '{"type":"item.completed","item":{"type":"agent_message","text":"@coordinator [done] fixture"}}'
`, { mode: 0o700 });
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { command: fakeTrae, enabled: id === "trae" }]));
    const db = new PolySwarmDB(dir);
    const engine = new PolySwarmEngine({ db, config });
    try {
      const swarm = await engine.createSwarm({ title: "Cross-role templates", repo_root: repo });

      // 1) Writable default role + protected readonly template tightens default dispatch without mutating profile.
      engine.upsertStaffMember({
        id: "staff-writable-protected",
        name: "若岚",
        avatar: EAST_ASIAN_AVATAR_IDS[0],
        backend: "trae",
        model: "auto",
        role: "author",
        capability: "author",
        identity_id: "verifier",
      });
      const reloadedRoster = engine.getStaffRoster();
      const savedMember = reloadedRoster.find((m) => m.id === "staff-writable-protected");
      assert.equal(savedMember?.avatar, "ruolan");
      assert.equal(savedMember?.role, "author");
      assert.equal(savedMember?.identity_id, "verifier");

      const tightened = await engine.addWorker({
        swarm_id: swarm.id,
        name: "tightened-seat",
        staff_id: "staff-writable-protected",
        brief: "Inspect only.",
      });
      assert.equal(tightened.worker.role, "verifier");
      assert.equal(tightened.worker.identity_id, "verifier");
      assert.equal(tightened.worker.workspace_mode, "inherit");
      assert.equal(engine.getStaffRoster().find((m) => m.id === "staff-writable-protected")?.role, "author");
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, "tightened-seat")?.status === "completed");
      assert.equal(db.getLatestWorkerTurn(swarm.id, "tightened-seat")?.mode, "readonly");

      // 2) Readonly employee + writable template must not escalate to writable.
      engine.upsertStaffMember({
        id: "staff-ro-writable-tpl",
        name: "子墨",
        avatar: EAST_ASIAN_AVATAR_IDS[1],
        backend: "trae",
        model: "auto",
        role: "verifier",
        capability: "verifier",
        identity_id: "frontend-author",
      });
      const nonEscalated = await engine.addWorker({
        swarm_id: swarm.id,
        name: "ro-seat",
        staff_id: "staff-ro-writable-tpl",
        brief: "Borrow frontend skill read-only.",
      });
      assert.equal(nonEscalated.worker.role, "verifier");
      assert.equal(nonEscalated.worker.identity_id, "frontend-author");
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, "ro-seat")?.status === "completed");
      assert.equal(db.getLatestWorkerTurn(swarm.id, "ro-seat")?.mode, "readonly");

      // 3) Explicit role override without explicit identity keeps existing behavior (does not auto-attach staff template).
      const explicitOverride = await engine.addWorker({
        swarm_id: swarm.id,
        name: "override-seat",
        staff_id: "staff-writable-protected",
        role: "author",
        brief: "Explicitly write.",
      });
      assert.equal(explicitOverride.worker.role, "author");
      assert.equal(explicitOverride.worker.identity_id, "author");
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, "override-seat")?.status === "completed");

      // 4) Explicit protected identity + writable role still hard-rejects in both addWorker and resolveWorkerDispatch.
      await assert.rejects(() => engine.addWorker({
        swarm_id: swarm.id,
        name: "blocked-explicit",
        staff_id: "staff-writable-protected",
        role: "author",
        identity: "verifier",
        brief: "Must fail.",
      }), /cannot be overridden to writable role/);
      await assert.rejects(() => engine.addWorker({
        swarm_id: swarm.id,
        name: "blocked-generic",
        backend: "trae",
        role: "author",
        identity: "verifier",
        brief: "Must fail.",
      }), /cannot be overridden to writable role/);
      const resolvedPolicy = resolveDispatchPolicy({ config, swarmId: swarm.id, repoRoot: repo });
      assert.throws(() => resolveWorkerDispatch(resolvedPolicy, { identity: "verifier", role: "author" }), /cannot be overridden to writable role/);

      // All 5 East Asian avatar IDs survive reopen.
      for (const av of EAST_ASIAN_AVATAR_IDS) {
        engine.upsertStaffMember({ id: `av-${av}`, name: av, avatar: av, backend: "trae", role: "author" });
      }
      const dbReopen = new PolySwarmDB(dir);
      const engineReopen = new PolySwarmEngine({ db: dbReopen, config });
      try {
        for (const av of EAST_ASIAN_AVATAR_IDS) {
          assert.equal(engineReopen.getStaffRoster().find((m) => m.id === `av-${av}`)?.avatar, av);
        }
      } finally {
        engineReopen.shutdown();
        dbReopen.close();
      }
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("persists CodeBuddy turn credits and Qoder session credit snapshots independently into dashboard session_turn_usages", async () => {
    const dir = makeTempDir("poly-engine-credits-");
    const repo = await initTempRepo();
    const fakeCb = path.join(dir, "fake-codebuddy.mjs");
    fs.writeFileSync(
      fakeCb,
      `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("2.187.0"); process.exit(0); }
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "cb-eng-1", model: "hy4-preview" }));
console.log(JSON.stringify({
  type: "system",
  subtype: "usage_update",
  usage: { input_tokens: 90, output_tokens: 10 },
  _meta: { "codebuddy.ai/turnUsage": { version: 1, scope: "turn", kind: "snapshot", total: { credits: 1.25, creditStatus: "partial" } } }
}));
console.log(JSON.stringify({
  type: "result",
  is_error: false,
  session_id: "cb-eng-1",
  result: "@coordinator [done] cb ok",
  usage: { input_tokens: 90, output_tokens: 10 },
  _meta: { "codebuddy.ai/turnUsage": { version: 1, scope: "turn", kind: "snapshot", total: { credits: 1.25, creditStatus: "partial" } } }
}));
`,
      { mode: 0o755 },
    );
    const fakeQoder = path.join(dir, "fake-qoder.mjs");
    fs.writeFileSync(
      fakeQoder,
      `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("1.1.99"); process.exit(0); }
console.log(JSON.stringify({ type: "assistant", message: { usage: { credits: 88 } }, text: "step" }));
console.log(JSON.stringify({ type: "result", session_id: "qd-eng-1", result: "@coordinator [done] qoder ok", total_credits: 3.75 }));
`,
      { mode: 0o755 },
    );
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [
      id,
      id === "codebuddy" ? { command: fakeCb, enabled: true } : id === "qoder" ? { command: fakeQoder, enabled: true } : { enabled: false },
    ]));
    const db = new PolySwarmDB(dir);
    const engine = new PolySwarmEngine({ db, config });
    try {
      const swarm = await engine.createSwarm({ title: "Credits persistence", repo_root: repo });
      await engine.addWorker({ swarm_id: swarm.id, name: "cb-w", backend: "codebuddy", role: "researcher", brief: "cb" });
      await engine.addWorker({ swarm_id: swarm.id, name: "qd-w", backend: "qoder", role: "researcher", brief: "qd" });
      await waitForCondition(() =>
        db.getLatestWorkerTurn(swarm.id, "cb-w")?.status === "completed" &&
        db.getLatestWorkerTurn(swarm.id, "qd-w")?.status === "completed",
      );
      const snap = await engine.getDashboardSnapshot(swarm.id);
      const cbItem = snap.session_turn_usages?.find((item) => item.worker_name === "cb-w");
      const qdItem = snap.session_turn_usages?.find((item) => item.worker_name === "qd-w");
      assert.equal(cbItem?.provider_credits, 1.25);
      assert.equal(cbItem?.provider_credits_scope, "turn");
      assert.equal(cbItem?.provider_credits_status, "partial");
      assert.equal(qdItem?.provider_credits, 3.75);
      assert.equal(qdItem?.provider_credits_scope, "session");
      assert.equal(qdItem?.provider_credits_status, "known");
      const modelSnap = await engine.getModelSnapshot(swarm.id);
      assert.equal(modelSnap.session_turn_usages, undefined);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("keeps workbench_alive active across 10s/30s polling intervals within WORKBENCH_HEARTBEAT_TTL_MS and isolates swarms", async (t) => {
    const repo = await initTempRepo();
    const dir = makeTempDir("poly-hb-ttl-");
    const db = new PolySwarmDB(dir);
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    const engine = new PolySwarmEngine({ db, config });
    let fakeNow = 1_700_000_000_000;
    t.mock.method(Date, "now", () => fakeNow);

    try {
      const swA = await engine.createSwarm({ title: "HB Swarm A", repo_root: repo });
      const swB = await engine.createSwarm({ title: "HB Swarm B", repo_root: repo });

      assert.ok(WORKBENCH_HEARTBEAT_TTL_MS >= 35_000);
      engine.recordWorkbenchHeartbeat(swA.id);
      assert.equal(engine.getUiFocus(swA.id).workbench_alive, true);
      assert.equal(engine.getUiFocus(swB.id).workbench_alive, false);

      fakeNow += 10_000;
      assert.equal(engine.getUiFocus(swA.id).workbench_alive, true, "10s idle cadence remains alive");
      assert.equal(engine.getUiFocus(swB.id).workbench_alive, false);

      fakeNow += 20_000; // 30_000ms total elapsed
      assert.equal(engine.getUiFocus(swA.id).workbench_alive, true, "30s terminal cadence remains alive");
      assert.equal(engine.getUiFocus(swB.id).workbench_alive, false);

      fakeNow += WORKBENCH_HEARTBEAT_TTL_MS - 30_000; // exactly at TTL boundary
      assert.equal(engine.getUiFocus(swA.id).workbench_alive, false, "expires once elapsed >= WORKBENCH_HEARTBEAT_TTL_MS");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("stores workspace symbol locations as uncommitted-capable data, not source content", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-workspace-lookup-");
    const db = new PolySwarmDB(dataDir);
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(path.join(dataDir, "backends.json")) });
    try {
      const swarm = await engine.createSwarm({ title: "Workspace lookup", repo_root: repo });
      const src = path.join(repo, "src");
      fs.mkdirSync(src);
      fs.writeFileSync(path.join(src, "uncommitted.ts"), "const SecretValue = 'never include file contents';\nclass RequestedSymbol {}\n");
      const { worker } = await engine.addWorker({
        swarm_id: swarm.id,
        name: "researcher",
        backend: "mock",
        role: "researcher",
        workspace_mode: "inherit",
        brief: "Locate the symbol.",
        deferWake: true,
        inputs: { workspace_lookups: [{ directory: "src", symbol: "RequestedSymbol" }] },
      });
      const inputs = db.getAppKv<{ workspaceLookupResults?: string }>(`worker-inputs:${worker.id}`);
      assert.equal(inputs?.workspaceLookupResults, 'RequestedSymbol in src: "src/uncommitted.ts":2');
      assert.ok(!inputs?.workspaceLookupResults?.includes("never include file contents"));
      await assert.rejects(engine.addWorker({
        swarm_id: swarm.id,
        name: "writer",
        backend: "mock",
        role: "author",
        workspace_mode: "inherit",
        brief: "Invalid search role.",
        deferWake: true,
        inputs: { workspace_lookups: [{ directory: "src", symbol: "RequestedSymbol" }] },
      }), /inherited researcher or verifier workspace/);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("adds a metadata-only fixed-SHA summary to ordinary bound Qoder reviews", async () => {
    const repo = await initTempRepo();
    const base = (await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim();
    fs.mkdirSync(path.join(repo, "src"));
    fs.writeFileSync(path.join(repo, "src", "changed.ts"), "export const REVIEW_ONLY_MARKER = 'private source text';\\n");
    await runGit(repo, ["add", "src/changed.ts"]);
    await runGit(repo, ["commit", "-m", "fixture review revision"]);
    const target = (await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim();
    const dataDir = makeTempDir("poly-ordinary-review-summary-");
    const db = new PolySwarmDB(dataDir);
    const registry = new AdapterRegistry();
    const originalGet = registry.get.bind(registry);
    const prompts: string[] = [];
    registry.get = ((backend: BackendId): WorkerAdapter => {
      const adapter = originalGet(backend);
      if (backend !== "qoder") return adapter;
      return {
        ...adapter,
        async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
          prompts.push(input.prompt);
          return originalGet("mock").runTurn({ ...input, prompt: '[MOCK:{"text":"[update] reviewed"}]' });
        },
      };
    }) as AdapterRegistry["get"];
    const engine = new PolySwarmEngine({
      db,
      registry,
      config: {
        ...loadPolySwarmConfig(path.join(dataDir, "backends.json")),
        backends: { qoder: { enabled: true } },
      },
    });
    try {
      const swarm = await engine.createSwarm({ title: "Ordinary review summary", repo_root: repo });
      const { worker: author } = await engine.addWorker({
        swarm_id: swarm.id, name: "author", backend: "mock", role: "author", workspace_mode: "inherit",
        brief: "Submitted fixture revision.", deferWake: true,
      });
      db.submitDeliverableRevision({ worker_id: author.id, source_oid: target, start_oid: base });
      await engine.addWorker({
        swarm_id: swarm.id, name: "reviewer", backend: "qoder", role: "verifier", review_of: author.name,
        workspace_mode: "inherit", brief: "Ordinary review seat.", deferWake: true,
      });
      await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", tag: "update", text: "@reviewer Check the submitted revision for orientation.",
      });
      await waitForCondition(() => prompts.length === 1);
      assert.ok(prompts[0]!.includes(`base ${base} and commit ${target}`));
      assert.ok(prompts[0]!.includes("src/changed.ts"));
      assert.ok(prompts[0]!.includes("Ordinary review orientation only"));
      assert.ok(prompts[0]!.includes("NOT a diff"));
      assert.ok(prompts[0]!.includes("cannot establish source contents") || prompts[0]!.includes("does NOT establish source contents"));
      assert.ok(!prompts[0]!.includes("private source text"));
      assert.ok(!prompts[0]!.includes("BEGIN GIT DIFF"));
    } finally {
      engine.shutdown();
      const active = (engine as unknown as { activeTurnPromises: Map<string, Promise<unknown>> }).activeTurnPromises;
      await Promise.allSettled([...active.values()]);
      db.close();
    }
  });

  it("WorkflowRunner.start keeps explicit empty subdirectory cwd while still enforcing root project policy and waitForWorkflow wakeup", async () => {
    const repo = await initTempRepo();
    const subDir = path.join(repo, "videos", "demo");
    fs.mkdirSync(subDir, { recursive: true });
    const dataDir = makeTempDir("poly-wf-subdir-");
    const db = new PolySwarmDB(dataDir);
    const registry = new AdapterRegistry();
    const originalMock = registry.get("mock");
    const seenCwds: string[] = [];
    const originalGet = registry.get.bind(registry);
    registry.get = ((backend: BackendId): WorkerAdapter => {
      const adapter = originalGet(backend);
      if (backend !== "mock") return adapter;
      return {
        ...originalMock,
        async runTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
          seenCwds.push(input.cwd);
          return originalMock.runTurn(input);
        },
      };
    }) as AdapterRegistry["get"];
    const engine = new PolySwarmEngine({
      db,
      registry,
      config: loadPolySwarmConfig(path.join(dataDir, "backends.json")),
    });

    try {
      await engine.updateDispatchPolicy({
        scope: "project",
        repo_root: repo,
        patch: { backends: { qoder: { enabled: false } } },
      });

      const runner = new WorkflowRunner(engine);
      const { workflow, done } = await runner.start({
        description: "Subdir and wakeup",
        repo_root: subDir,
        phases: [
          {
            name: "p1",
            mode: "pipeline",
            steps: [{ id: "s1", backend: "mock", prompt: '[MOCK:{"sleepMs":150,"text":"async-ok"}]' }],
          },
        ],
      });
      assert.equal(workflow.status, "running");

      const waited = await engine.waitForWorkflow({ workflow_id: workflow.id, timeout_ms: 5000 });
      const settled = await done;
      assert.equal(waited?.status, "completed");
      assert.equal(settled.status, "completed");
      assert.equal(JSON.parse(waited?.results_json || "{}").s1, "async-ok");
      assert.equal(seenCwds.length, 1);
      assert.equal(fs.realpathSync(seenCwds[0]!), fs.realpathSync(subDir));
      const createdSwarm = db.getSwarm(workflow.swarm_id!);
      assert.equal(createdSwarm?.status, "done");
      assert.equal(fs.realpathSync(createdSwarm!.repo_root), fs.realpathSync(repo));

      const policyBlocked = await runner.run({
        description: "Root policy still enforced in subdir",
        repo_root: subDir,
        phases: [
          {
            name: "p1",
            mode: "pipeline",
            steps: [{ id: "s1", backend: "qoder", prompt: "hello" }],
          },
        ],
      });
      assert.equal(policyBlocked.status, "failed");
      assert.match(policyBlocked.error ?? "", /disabled in Poly Swarm policy \(project\)/);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  const createAgyFixture = (dataDir: string) => {
    const capture = path.join(dataDir, "agy-prompts.jsonl");
    const fake = path.join(dataDir, "fake-agy.mjs");
    fs.writeFileSync(fake, `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
const prompt = args[args.indexOf("-p") + 1] ?? "";
if (args[args.indexOf("--mode") + 1] !== "plan" || args.includes("--dangerously-skip-permissions")) {
  throw new Error("AGY readonly permission boundary was widened");
}
fs.appendFileSync(process.env.POLY_TEST_AGY_CAPTURE, JSON.stringify({ prompt, conversation: args[args.indexOf("--conversation") + 1] ?? null }) + "\\n");
if (prompt.includes("TEST_DENY_READ")) {
  process.stdout.write(JSON.stringify({ event: "init", init: { conversation_id: "fixture-denied-session" } }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "step_update", step_update: {
    step_type: "tool", tool_name: "read_file", state: "error",
    tool_info: { error: { message: "permission check failed for read_file: user denied permission" } },
  } }) + "\\n");
  process.stderr.write('jetski: no output produced — a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied.\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ event: "result", result: {
  status: "SUCCESS", conversation_id: "fixture-agy-session", response: "[done] fixture verified",
} }) + "\\n");
`, { mode: 0o700 });
    const db = new PolySwarmDB(dataDir);
    const config = loadPolySwarmConfig(path.join(dataDir, "backends.json"));
    config.backends.agy = { command: fake, enabled: true, env: { POLY_TEST_AGY_CAPTURE: capture } };
    return { db, engine: new PolySwarmEngine({ db, config }), capture };
  };

  it("filters AGY read paths outside the assigned workspace on first and follow-up briefs", async () => {
    const repo = await initTempRepo("poly agy-repo-");
    const external = makeTempDir("poly-agy-path-outside-");
    const dataDir = makeTempDir("poly-agy-path-data-");
    fs.mkdirSync(path.join(external, "project", "qa", "v03", "rea", "survey", "detail"), { recursive: true });
    fs.mkdirSync(path.join(external, "project", "qa", "v02", "rea", "video"), { recursive: true });
    fs.writeFileSync(path.join(external, "project", "qa", "v03", "rea", "survey", "detail", "kf_01.jpg"), "fixture image");
    fs.writeFileSync(path.join(external, "project", "qa", "v03", "rea", "survey", "detail", "impact_2.jpg"), "fixture impact");
    fs.writeFileSync(path.join(external, "project", "qa", "v02", "rea", "video", "rhythm.md"), "fixture summary");
    fs.symlinkSync(external, path.join(repo, "production"), "dir");
    const { db, engine, capture } = createAgyFixture(dataDir);
    const outsideReadPath = path.join(external, "project", "qa", "v02", "rea", "video", "rhythm.md");
    const initialBrief = [
      "优先看 production/project/qa/v03/rea/ 下 survey/detail/kf_01.jpg、impact_2.jpg 及 v02/rea/video/rhythm.md。",
      `该材料也可见于 ${outsideReadPath}。另独立核对工作区内 app.ts。若挂载不可读，依据以下已核验摘要：SAFE_SUMMARY 初始证据完整。`,
    ].join(" ");
    try {
      const swarm = await engine.createSwarm({ title: "AGY path boundary regression", repo_root: repo });
      await engine.addWorker({ swarm_id: swarm.id, name: "agy-path-reader", backend: "agy", role: "researcher",
        workspace_mode: "inherit", brief: initialBrief, auto_fallback: false });
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, "agy-path-reader")?.status === "completed");
      const firstPrompt = JSON.parse(fs.readFileSync(capture, "utf8").trim().split("\n")[0]!) as { prompt: string };
      assert.ok(firstPrompt.prompt.includes(repo), "a space in the actual workspace path must not hide the workspace");
      assert.doesNotMatch(firstPrompt.prompt, /production\/project/);
      assert.equal(firstPrompt.prompt.includes(outsideReadPath), false);
      assert.equal(firstPrompt.prompt.includes("kf_01.jpg"), false);
      assert.equal(firstPrompt.prompt.includes("impact_2.jpg"), false);
      assert.equal(firstPrompt.prompt.includes("rhythm.md"), false);
      assert.match(firstPrompt.prompt, /app\.ts/);
      assert.match(firstPrompt.prompt, /SAFE_SUMMARY/);
      assert.equal(db.readBoardTail(swarm.id, 20).some((message) =>
        message.text.includes("production/project/qa/v03/rea") && message.text.includes("impact_2.jpg") && message.text.includes("SAFE_SUMMARY")), true,
        "the original assignment stays intact in the board history");

      const followupBrief = "@agy-path-reader 再复查 production/project/qa/v03/rea/survey/detail/kf_01.jpg；若不能读取，保留 SAFE_FOLLOWUP_SUMMARY。";
      await engine.postMessage({ swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: followupBrief });
      await waitForCondition(() => db.listWorkerTurns(swarm.id, "agy-path-reader").length === 2 &&
        db.getLatestWorkerTurn(swarm.id, "agy-path-reader")?.status === "completed");
      const prompts = fs.readFileSync(capture, "utf8").trim().split("\n")
        .map((line) => JSON.parse(line) as { prompt: string; conversation: string | null });
      assert.equal(prompts.length, 2);
      assert.doesNotMatch(prompts[1]!.prompt, /production\/project/);
      assert.match(prompts[1]!.prompt, /SAFE_FOLLOWUP_SUMMARY/);
      assert.equal(prompts[1]!.conversation, "fixture-agy-session");
      assert.equal(db.readBoardTail(swarm.id, 20).some((message) => message.text === followupBrief), true,
        "the coordinator's unredacted follow-up remains available for audit");

    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("does not automatically replay an AGY read_file denial that includes a conversation ID", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-agy-denied-read-");
    const { db, engine, capture } = createAgyFixture(dataDir);
    try {
      const swarm = await engine.createSwarm({ title: "AGY denied read regression", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id, name: "agy-denied-reader", backend: "agy", role: "researcher",
        workspace_mode: "inherit", brief: "Read assigned app.ts. TEST_DENY_READ", auto_fallback: false,
      });
      await waitForCondition(() => db.getWorker(swarm.id, "agy-denied-reader")?.state === "error");
      const deniedTurns = db.listWorkerTurns(swarm.id, "agy-denied-reader");
      assert.equal(deniedTurns.length, 1, "a denied AGY read is not automatically replayed");
      assert.equal(deniedTurns[0]!.error_kind, "permission_denied");
      assert.equal(deniedTurns[0]!.session_id_returned, "fixture-denied-session");
      assert.equal(db.readBoardTail(swarm.id, 30).some((message) => message.text.includes("[recover] @agy-denied-reader")), false,
        "a denial carrying an AGY conversation ID does not cause same-session recovery");
      assert.equal(fs.readFileSync(capture, "utf8").trim().split("\n").length, 1);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("blocks a required file that becomes an outside symlink before the next AGY brief", async () => {
    const repo = await initTempRepo();
    const external = makeTempDir("poly-agy-required-outside-");
    const dataDir = makeTempDir("poly-agy-required-data-");
    fs.mkdirSync(path.join(external, "project", "qa"), { recursive: true });
    fs.writeFileSync(path.join(external, "project", "qa", "summary.md"), "external required material");
    fs.symlinkSync(external, path.join(repo, "production"), "dir");
    const requiredPath = path.join(repo, "required.md");
    const outsideRequiredPath = path.join(external, "required.md");
    fs.writeFileSync(requiredPath, "assigned evidence");
    fs.writeFileSync(outsideRequiredPath, "external evidence");
    const { db, engine, capture } = createAgyFixture(dataDir);
    try {
      const swarm = await engine.createSwarm({ title: "AGY required-file recheck", repo_root: repo });
      await assert.rejects(engine.addWorker({
        swarm_id: swarm.id, name: "agy-external-required", backend: "agy", role: "researcher",
        workspace_mode: "inherit", brief: "Read the required production summary.",
        inputs: { required_files: ["production/project/qa/summary.md"] }, auto_fallback: false,
      }), /Required worker file unavailable.*symbolic link/);
      assert.equal(fs.existsSync(capture), false, "an external required_files input is rejected before an AGY call");

      await engine.addWorker({
        swarm_id: swarm.id, name: "agy-required-reader", backend: "agy", role: "researcher",
        workspace_mode: "inherit", brief: "Read required.md and report the result.",
        inputs: { required_files: ["required.md"] }, auto_fallback: false,
      });
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, "agy-required-reader")?.status === "completed");
      fs.unlinkSync(requiredPath);
      fs.symlinkSync(outsideRequiredPath, requiredPath);

      await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", tag: "brief",
        text: "@agy-required-reader re-read required.md and confirm the evidence.",
      });
      await waitForCondition(() => db.listWorkerTurns(swarm.id, "agy-required-reader").length === 2 &&
        db.getLatestWorkerTurn(swarm.id, "agy-required-reader")?.status === "failed");
      const turns = db.listWorkerTurns(swarm.id, "agy-required-reader");
      assert.equal(turns.length, 2);
      assert.equal(turns[1]!.status, "completed");
      assert.equal(turns[0]!.error_kind, "evidence_missing");
      assert.match(turns[0]!.error_message ?? "", /第 1 项.*symbolic link/);
      assert.doesNotMatch(turns[0]!.error_message ?? "", /required\.md/);
      assert.equal(turns[0]!.error_message?.includes(outsideRequiredPath), false,
        "the blocked result does not disclose the resolved destination");
      assert.equal(fs.readFileSync(capture, "utf8").trim().split("\n").length, 1,
        "the second brief is blocked before AGY starts");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("screens AGY workflow prompt paths while preserving coordinator-supplied source text", async () => {
    const repo = await initTempRepo();
    const external = makeTempDir("poly-agy-workflow-outside-");
    const dataDir = makeTempDir("poly-agy-workflow-data-");
    fs.mkdirSync(path.join(external, "project", "qa"), { recursive: true });
    const outsideReadPath = path.join(external, "project", "qa", "summary.md");
    fs.writeFileSync(outsideReadPath, "fixture source");
    fs.symlinkSync(external, path.join(repo, "production"), "dir");
    const sourceText = `Coordinator excerpt literally names ${outsideReadPath}; keep SOURCE_PATH_LITERAL as evidence.`;
    const { db, engine, capture } = createAgyFixture(dataDir);
    try {
      const runner = new WorkflowRunner(engine);
      const workflow = await runner.run({
        description: "AGY workflow path boundary",
        repo_root: repo,
        phases: [{
          name: "evidence",
          mode: "pipeline",
          steps: [{
            id: "review",
            backend: "agy",
            prompt: "Check production/project/qa/summary.md when available. Use the attached excerpt.",
            worker_inputs: {
              sources: [{ repo: "authorized-source", commit: "a".repeat(40), path: "qa/summary.md", first_line: 1, text: sourceText }],
            },
          }],
        }],
      });
      assert.equal(workflow.status, "completed", workflow.error ?? "");
      const prompt = (JSON.parse(fs.readFileSync(capture, "utf8").trim()) as { prompt: string }).prompt;
      assert.equal(prompt.includes("production/project/qa/summary.md"), false,
        "an untrusted workflow path cannot reach AGY through the brief");
      assert.equal(prompt.includes(outsideReadPath), true,
        "the same text remains intact when it came from a coordinator-supplied excerpt");
      assert.match(prompt, /SOURCE_PATH_LITERAL/);
    } finally {
      engine.shutdown();
      db.close();
    }
  });
});
