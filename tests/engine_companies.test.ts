import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { AdapterRunInput, AdapterRunResult, WorkerAdapter } from "../src/core/adapters/base.js";
import { AdapterRegistry } from "../src/core/adapters/registry.js";
import { AgyAccounts } from "../src/core/agy_accounts.js";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import {
  deriveTeamTaskProjection,
  STAFF_SCHEDULE_SCHEMA,
  staffScheduleFingerprint,
  staffScheduleKey,
  swarmSchedulePointerKey,
  swarmTemplateScheduleKey,
  teamTaskRecoveryKey,
  type StaffScheduleReceipt,
  type TeamTaskProjectionFacts,
  type TeamTaskRecoveryRecord,
} from "../src/core/staff_scheduler.js";
import { runGit } from "../src/core/worktree.js";
import { startDashboardHttpServer } from "../src/server/http.js";
import type { BackendId, BoardMessage, WorkerRecord } from "../src/shared/types.js";
import { renderGlobalStaff } from "../src/ui/views_global.js";
import { createCommitCalibrationExecutor, makeTestCliBinary, qualifyTestAuthorCommit, runTestGitAddCommit } from "./helpers/commit_qualification.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function initRepo(): Promise<string> {
  const dir = makeTempDir("poly-engine-company-repo-");
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Poly Test"]);
  await runGit(dir, ["config", "user.email", "poly@example.com"]);
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

async function waitForCondition(fn: () => boolean, timeoutMs = 12000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

interface CompanyProfileCapture {
  companyId: string;
  profileDir?: string | null;
  envVars?: Record<string, string>;
}

interface Capture {
  sessionId?: string | null;
  mode: string;
  companyProfile?: CompanyProfileCapture;
  approvalDecision?: string;
}

function installFakeAdapter(
  engine: PolySwarmEngine,
  id: BackendId,
  options?: {
    sessionId?: string;
    actualModel?: string;
    failWith?: string;
    activeProtocol?: "headless_cli" | "acp";
    supportsAcp?: boolean;
    supportsHeadless?: boolean;
    requireApproval?: boolean;
    binaryPath?: string;
    toolCallsCount?: number;
    execute?: (input: AdapterRunInput) => Promise<string>;
  },
): Capture[] {
  const captures: Capture[] = [];
  const registry = (engine as unknown as { registry: AdapterRegistry }).registry;
  const adapters = (registry as unknown as { adapters: Map<BackendId, WorkerAdapter> }).adapters;
  const fake: WorkerAdapter = {
    id,
    capabilities: {
      supportsAcp: options?.supportsAcp ?? false,
      cliSupportsAcp: options?.supportsAcp ?? false,
      activeProtocol: options?.activeProtocol ?? "headless_cli",
      supportsHeadless: options?.supportsHeadless ?? true,
      supportsResume: true,
      supportsExactUsage: true,
      supportsStrictReadonly: true,
      defaultBinaryCandidates: ["fake-cli"],
      versionArgs: ["--version"],
    },
    buildCommand: () => ({ args: [] }),
    checkHealth: async () => ({
      backend: id,
      installed: 1,
      binary_path: options?.binaryPath ?? process.execPath,
      version: "fake 1.0",
      supports_acp: options?.supportsAcp ? 1 : 0,
      cli_supports_acp: options?.supportsAcp ? 1 : 0,
      active_protocol: options?.activeProtocol ?? "headless_cli",
      supports_headless: options?.supportsHeadless === false ? 0 : 1,
      supports_resume: 1,
      supports_exact_usage: 1,
      supports_strict_readonly: 1,
      last_checked_at: Date.now(),
    }),
    runTurn: async (input: AdapterRunInput): Promise<AdapterRunResult> => {
      captures.push({
        sessionId: input.sessionId ?? null,
        mode: input.mode,
        companyProfile: (input as AdapterRunInput & { companyProfile?: CompanyProfileCapture }).companyProfile,
      });
      if (options?.requireApproval) {
        if (!input.approvalBridge) {
          return {
            ok: false, outputText: "", actualModel: null, errorKind: "config_error",
            errorMessage: "No approval bridge", usage: { accuracy: "estimated", input_tokens: 0, output_tokens: 0, total_tokens: 0, cost_usd: null },
            durationMs: 0, toolCallsCount: 0, exitCode: 1,
          };
        }
        const resolution = await input.approvalBridge.requestApproval({
          rpcId: "rpc-approve-1",
          connectionId: "fake-conn",
          actionKind: "execute",
          title: "Run fake command",
          preview: "echo hi",
          options: [
            { option_id: "allow-once", label: "Allow once", kind: "allow_once" },
            { option_id: "reject-once", label: "Reject", kind: "reject_once" },
          ],
        });
        captures[captures.length - 1]!.approvalDecision = resolution.decision;
        if (resolution.decision !== "allow_once") {
          return {
            ok: false, outputText: "", actualModel: null, errorKind: "permission_denied",
            errorMessage: "Denied", usage: { accuracy: "estimated", input_tokens: 0, output_tokens: 0, total_tokens: 0, cost_usd: null },
            durationMs: 5, toolCallsCount: 1, exitCode: 1,
          };
        }
      }
      input.onEvent({ kind: "system", title: "fake", content: "fake adapter started" });
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (options?.failWith) {
        return {
          ok: false,
          outputText: "",
          actualModel: null,
          errorKind: "config_error",
          errorMessage: options.failWith,
          usage: { accuracy: "estimated", input_tokens: 0, output_tokens: 0, total_tokens: 0, cost_usd: null },
          durationMs: 5,
          toolCallsCount: 0,
          exitCode: 1,
        };
      }
      const outputText = options?.execute ? await options.execute(input) : "fake output";
      return {
        ok: true,
        outputText,
        ...(id === "codex" && input.mode === "write" ? { finalReply: outputText } : {}),
        sessionId: options?.sessionId ?? "sess-fake",
        actualModel: options?.actualModel ?? "claude-sonnet-4-5",
        errorKind: "none",
        usage: {
          accuracy: "exact",
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
          cost_usd: 0.001,
        },
        durationMs: 5,
        toolCallsCount: options?.toolCallsCount ?? 1,
        exitCode: 0,
      };
    },
  };
  adapters.set(id, fake);
  return captures;
}

function makeProfile(root: string, name: string): { profileDir: string; envFile: string } {
  const profileDir = path.join(root, name);
  fs.mkdirSync(profileDir, { recursive: true });
  const envFile = path.join(root, `${name}.env`);
  fs.writeFileSync(envFile, "ANTHROPIC_API_KEY=test-key\n# comment\nbad-key=should-be-filtered\n", "utf8");
  fs.chmodSync(envFile, 0o600);
  return { profileDir, envFile };
}

function makeEngine(configPatch?: Record<string, unknown>) {
  const dataDir = makeTempDir("poly-engine-company-");
  const configPath = path.join(dataDir, "backends.json");
  fs.writeFileSync(configPath, JSON.stringify(configPatch ?? {}), "utf8");
  const db = new PolySwarmDB(dataDir);
  const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(configPath) });
  return { dataDir, configPath, db, engine };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("automatic Talent Park scheduling", () => {
  function fixture() {
    return makeEngine({ backends: Object.fromEntries(
      ["agy", "claude-code", "cursor", "opencode", "qoder", "trae"].map((id) => [id, { enabled: false }]),
    ), requireIndependentReviewForMerge: false });
  }

  function roster(db: PolySwarmDB) {
    const employees = [
      { id: "economy-writer", backend: "codebuddy", model: "deepseek-v4", effort: "medium", role: "author" },
      { id: "senior-writer", backend: "codex", model: "gpt-6.2-sol", effort: "xhigh", role: "author" },
      { id: "verifier", backend: "grok", model: "grok-4.7", effort: "high", role: "verifier" },
      { id: "same-vendor-verifier", backend: "codex", model: "gpt-6.2-sol", effort: "max", role: "verifier" },
      { id: "unbound", backend: "codex", model: "gpt-6.2-sol", effort: "max", role: "author" },
      { id: "inactive", backend: "codex", model: "gpt-6.2-sol", effort: "max", role: "author", enabled: false },
    ] as const;
    db.setAppKv("staff_roster", employees.map((entry) => ({ ...entry, name: entry.id,
      company_id: entry.id === "unbound" ? null : `fixture-${entry.backend}` })));
    for (const backend of ["codebuddy", "codex", "grok"] as const) db.upsertCompany({ id: `fixture-${backend}`, backend, name: backend });
  }

  it("selects by strategy, blocks impossible independent pairs and previews without workers", async () => {
    const { db, engine } = fixture();
    try {
      const repoRoot = await initRepo();
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      const calibrators = new Map(["codex", "codebuddy"].map((backend) => [backend, createCommitCalibrationExecutor()]));
      const captures = ["codex", "codebuddy", "grok"].map((backend) => {
        const calibrator = calibrators.get(backend);
        return installFakeAdapter(engine, backend as BackendId, {
          ...(calibrator ? { binaryPath: fakeCli, sessionId: calibrator.sessionId, toolCallsCount: 4,
            execute: async (input) => /\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)
              ? calibrator.execute(input) : "[done] fixture task" } : {}),
        });
      });
      const plan = (strategy: string, risk = "normal", task = "write") => engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Fix fixture", task, strategy, risk, preview: true }), { repoRoot },
      );
      const fresh = await plan("auto");
      assert.equal(fresh.primary, null);
      assert.ok(fresh.reasons.some((reason) => reason.includes("In Global HR")));
      roster(db);
      await engine.refreshBackends();
      const calibrationSwarm = await engine.createSwarm({ title: "Schedule strategy calibration", repo_root: repoRoot });
      await qualifyTestAuthorCommit(engine, { swarmId: calibrationSwarm.id, staffId: "economy-writer", workspaceMode: "branch" });
      await qualifyTestAuthorCommit(engine, { swarmId: calibrationSwarm.id, staffId: "senior-writer", workspaceMode: "branch" });
      const calibrationTurnCounts = captures.map((capture) => capture.length);
      const economy = await plan("economy");
      assert.equal(economy.primary?.staff_id, "economy-writer");
      assert.ok(economy.excluded.some((seat) => seat.staff_id === "unbound"));
      assert.ok(economy.excluded.some((seat) => seat.staff_id === "inactive"));
      const rigorous = await plan("rigorous");
      assert.equal(rigorous.primary?.staff_id, "senior-writer");
      assert.equal(rigorous.reviewer?.staff_id, "verifier");
      assert.equal((await plan("auto", "high")).effective_strategy, "rigorous");
      assert.equal((await plan("auto", "low")).primary?.staff_id, "economy-writer");
      assert.equal((await plan("auto", "normal")).effective_strategy, "balanced");
      assert.equal((await plan("economy", "low", "read")).reviewer, null);
      db.setCompanyCooldown("fixture-grok", Date.now() + 60000);
      db.setBackendCooldown("codebuddy", Date.now() + 60000, "test cooldown");
      assert.equal((await plan("rigorous")).primary, null);
      assert.deepEqual(captures.map((capture) => capture.length), calibrationTurnCounts, "staff planning previews do not run the backend adapters");
    } finally { await engine.shutdown(); db.close(); }
  });

  it("cools only the bound AGY account, redacts verification links, and requires an explicit retry", async () => {
    const repoRoot = await initRepo();
    const dataDir = makeTempDir("poly-agy-verification-cooldown-");
    const configPath = path.join(dataDir, "backends.json");
    fs.writeFileSync(configPath, JSON.stringify({
      cooldownMs: 60_000,
      backends: Object.fromEntries(["claude-code", "codebuddy", "codex", "cursor", "grok", "opencode", "qoder", "trae"]
        .map((id) => [id, { enabled: false }])),
    }));
    const profile = { home: dataDir, sandbox: "(version 1)" };
    const accounts = {
      list: () => [], assertAvailable: () => {}, prepare: () => profile,
      prepareForLaunch: async () => profile,
    } as unknown as AgyAccounts;
    const db = new PolySwarmDB(dataDir);
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(configPath), agyAccounts: accounts });
    const accountId = "a".repeat(24);
    const otherAccountId = "b".repeat(24);
    const companyId = `agy-${accountId}`;
    const rawDiagnostic = "Eligibility check failed: Your current account is not eligible for Antigravity. Verify at https://accounts.example.invalid/verify?access_token=fixture-secret&state=fixture-state";
    let launches = 0;
    try {
      installFakeAdapter(engine, "agy");
      const adapters = (engine.registry as unknown as { adapters: Map<BackendId, WorkerAdapter> }).adapters;
      adapters.get("agy")!.runTurn = async () => {
        launches++;
        if (launches === 1) return {
          ok: false, outputText: "", errorKind: "auth_error", errorMessage: rawDiagnostic,
          usage: { accuracy: "estimated", input_tokens: 0, output_tokens: 0, cost_usd: null },
          durationMs: 1, toolCallsCount: 0, exitCode: 1,
        };
        return {
          ok: true, outputText: "[done] Browser verification completed.", sessionId: "agy-verified",
          errorKind: "none", usage: { accuracy: "estimated", input_tokens: 1, output_tokens: 1, cost_usd: null },
          durationMs: 1, toolCallsCount: 0, exitCode: 0,
        };
      };
      await engine.refreshBackends();
      engine.addAgyCompanies([accountId, otherAccountId]);
      const swarm = await engine.createSwarm({ title: "AGY account verification", repo_root: repoRoot });
      const { worker } = await engine.addWorker({
        swarm_id: swarm.id, name: "agy-seat", role: "author", backend: "agy", company_id: companyId,
        workspace_mode: "inherit", brief: "Check account-bound work.",
      });
      await waitForCondition(() => db.listWorkerTurns(swarm.id, worker.name).some((turn) => turn.status === "failed"));

      const failedTurn = db.getLatestWorkerTurn(swarm.id, worker.name)!;
      const company = db.listAgyCompanies().find((item) => item.id === companyId)!;
      assert.ok((company.cooldown_until ?? 0) > Date.now());
      assert.equal(company.enabled, true, "verification must cool the bound account without disabling it");
      assert.equal(db.listAgyCompanies().find((item) => item.id === `agy-${otherAccountId}`)?.cooldown_until, null);
      assert.equal(db.getBackendHealth("agy")?.cooldown_until, null, "an account failure must not cool the global backend");
      assert.match(failedTurn.error_message ?? "", /browser check/i);
      assert.doesNotMatch(failedTurn.error_message ?? "", /https?:|fixture-secret|fixture-state/);
      const blocked = db.readBoardTail(swarm.id).find((message) => message.tag === "blocked");
      assert.match(blocked?.text ?? "", /open.+Google|official/i);
      assert.doesNotMatch(blocked?.text ?? "", /https?:|fixture-secret|fixture-state/);

      engine.handleCompaniesRequest({ op: "clear_cooldown", id: companyId });
      await engine.postMessage({ swarm_id: swarm.id, sender: "coordinator", tag: "update", text: "@agy-seat continue" });
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(db.listWorkerTurns(swarm.id, worker.name).length, 1, "ordinary updates must not retry an account-verification failure");

      await engine.postMessage({ swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: "@agy-seat retry after browser verification" });
      await waitForCondition(() => db.listWorkerTurns(swarm.id, worker.name).length === 2 &&
        db.getLatestWorkerTurn(swarm.id, worker.name)?.status === "completed");
      assert.equal(launches, 2);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("keeps a separately configured company eligible when the default account is disabled or cooling", async () => {
    const { db, engine } = fixture();
    try {
      const repoRoot = await initRepo();
      roster(db);
      engine.config.backends.codex = { enabled: false };
      db.upsertCompany({ id: "fixture-codex", backend: "codex", name: "Independent Codex company", profile_dir: repoRoot });
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      const codexCalibrator = createCommitCalibrationExecutor();
      const codebuddyCalibrator = createCommitCalibrationExecutor();
      installFakeAdapter(engine, "codex", { binaryPath: fakeCli, sessionId: codexCalibrator.sessionId, toolCallsCount: 4,
        execute: async (input) => /\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt) ? codexCalibrator.execute(input) : "[done] fixture" });
      installFakeAdapter(engine, "codebuddy", { binaryPath: fakeCli, sessionId: codebuddyCalibrator.sessionId, toolCallsCount: 4,
        execute: async (input) => /\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt) ? codebuddyCalibrator.execute(input) : "[done] fixture" });
      installFakeAdapter(engine, "grok");
      await engine.refreshBackends();
      const calibrationSwarm = await engine.createSwarm({ title: "Bound company calibration", repo_root: repoRoot });
      await qualifyTestAuthorCommit(engine, { swarmId: calibrationSwarm.id, staffId: "senior-writer", workspaceMode: "branch" });
      await qualifyTestAuthorCommit(engine, { swarmId: calibrationSwarm.id, staffId: "economy-writer", workspaceMode: "branch" });
      db.setBackendCooldown("codex", Date.now() + 60_000, "default account only");
      const request = STAFF_SCHEDULE_SCHEMA.parse({ brief: "Fix fixture", task: "write", strategy: "rigorous", preview: true });
      assert.equal((await engine.planStaffSchedule(request, { repoRoot })).primary?.staff_id, "senior-writer");
      db.setCompanyCooldown("fixture-codex", Date.now() + 60_000);
      assert.equal((await engine.planStaffSchedule(request, { repoRoot })).primary?.staff_id, "economy-writer");
    } finally { await engine.shutdown(); db.close(); }
  });

  it("starts a single writer, gates duplicate and premature review, and merges only the verified SHA", async () => {
    const { db, engine } = fixture();
    let release!: () => void;
    const writing = new Promise<void>((resolve) => { release = resolve; });
    let finishReview!: () => void;
    const reviewing = new Promise<void>((resolve) => { finishReview = resolve; });
    let reviewedSha = "";
    try {
      const repoRoot = await initRepo();
      roster(db);
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      const calibrator = createCommitCalibrationExecutor();
      installFakeAdapter(engine, "codebuddy");
      const author = installFakeAdapter(engine, "codex", { binaryPath: fakeCli, sessionId: calibrator.sessionId, toolCallsCount: 4,
        actualModel: "gpt-6.2-sol", execute: async (input) => {
        if (/\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)) return calibrator.execute(input);
        await writing;
        fs.writeFileSync(path.join(input.cwd, "notes.txt"), "first commit evidence\n");
        await runTestGitAddCommit(input, "notes.txt", "first fixture change", "first-author-commit");
        fs.writeFileSync(path.join(input.cwd, "app.ts"), "export const v = 2;\n");
        await runTestGitAddCommit(input, "app.ts", "fix test fixture", "second-author-commit");
        return "Implemented the change and ran fixture checks."; // The host-verified commit should dispatch review without a terminal label.
      } });
      let reviewPrompt = "";
      const reviewer = installFakeAdapter(engine, "grok", { actualModel: "grok-4.7", execute: async (input) => {
        reviewPrompt = input.prompt;
        reviewedSha = input.prompt.match(/Review the submitted Git object: ([a-f0-9]{40})\./)?.[1] ?? "";
        await reviewing;
        return `[review_pass] commit: ${reviewedSha}`;
      } });
      const swarm = await engine.createSwarm({ title: "Automatic test", repo_root: repoRoot });
      await engine.refreshBackends();
      await qualifyTestAuthorCommit(engine, { swarmId: swarm.id, staffId: "senior-writer", workspaceMode: "branch" });
      const calibrationTurns = author.length;
      const target = { swarmId: swarm.id, repoRoot };
      const request = STAFF_SCHEDULE_SCHEMA.parse({ brief: "Fix fixture @all", task: "write", strategy: "rigorous", request_id: "one" });
      const results = await Promise.all([engine.dispatchStaffSchedule(request, target), engine.dispatchStaffSchedule(request, target)]);
      const receipt = results.find((result) => result.status === "dispatched")!;
      assert.ok(receipt);
      const [writer, verifier] = receipt.workers as [string, string];
      assert.equal(db.listWorkers(swarm.id).length, 2);
      await waitForCondition(() => author.length === calibrationTurns + 1);
      const premature = await engine.postMessage({ swarm_id: swarm.id, sender: writer, tag: "done", text: `@${verifier} premature` });
      assert.deepEqual(premature.woken, []);
      assert.equal(reviewer.length, 0);
      assert.deepEqual((await engine.dispatchStaffSchedule(request, target)).workers, receipt.workers);
      await assert.rejects(engine.dispatchStaffSchedule({ ...request, brief: "Different request" }, target), /already bound/);
      release();
      await waitForCondition(() => reviewer.length === 1);
      const repeated = await engine.postMessage({ swarm_id: swarm.id, sender: writer, tag: "done", text: `@${verifier} duplicate` });
      assert.deepEqual(repeated.woken, []);
      finishReview();
      await waitForCondition(() => db.listLatestDeliverableReviews(swarm.id)[0]?.tag === "review_pass")
        .catch(() => assert.fail(JSON.stringify({ turn: db.getLatestWorkerTurn(swarm.id, verifier), board: db.readBoardTail(swarm.id, 12) })));
      assert.equal(author.length, calibrationTurns + 1);
      assert.equal(reviewer.length, 1);
      assert.equal(reviewer[0]?.mode, "readonly");
      assert.match(reviewedSha, /^[a-f0-9]{40}$/);
      const baseSha = (await runGit(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
      const patch = reviewPrompt.split("--- BEGIN GIT DIFF ---\n")[1]?.split("\n--- END GIT DIFF ---")[0];
      assert.ok(reviewPrompt.includes(`from ${baseSha} to that exact object`));
      assert.match(patch ?? "", /\+first commit evidence/);
      assert.match(patch ?? "", /-export const v = 1;\n\+export const v = 2;/);
      assert.doesNotMatch(reviewPrompt, /\bgit show\b/);
      const authorWorker = db.getWorker(swarm.id, writer)!;
      const delivery = db.getOpenDeliverable(authorWorker.id)!;
      assert.ok(reviewPrompt.includes(`Host-verified delivery metadata (author message body omitted): board #${delivery.submit_seq}; author @${writer}; status [done]; submitted SHA ${reviewedSha};`));
      assert.doesNotMatch(reviewPrompt, /ran fixture checks/);
      assert.match(reviewPrompt, /claims by the named sender/);
      assert.equal((await engine.mergeWorker(swarm.id, writer, { expectedSha: "a".repeat(40) })).ok, false);
      assert.equal((await engine.mergeWorker(swarm.id, writer, { expectedSha: reviewedSha })).ok, true);
    } finally { release(); finishReview(); await engine.shutdown(); db.close(); }
  });

  for (const terminalReply of ["[update] still working", "[blocked] unable to proceed"] as const) {
    const tag = terminalReply.startsWith("[update]") ? "update" : "blocked";
    it(`does not publish a committed writer draft or wake the reviewer after terminal [${tag}]`, async () => {
      const { db, engine } = fixture();
      try {
        const repoRoot = await initRepo();
        roster(db);
        const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
        const calibrator = createCommitCalibrationExecutor();
        const author = installFakeAdapter(engine, "codex", {
          binaryPath: fakeCli,
          sessionId: calibrator.sessionId,
          toolCallsCount: 4,
          actualModel: "gpt-6.2-sol",
          execute: async (input) => {
            if (/\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)) return calibrator.execute(input);
            fs.writeFileSync(path.join(input.cwd, "app.ts"), "export const v = 2;\n", "utf8");
            await runTestGitAddCommit(input, "app.ts", `committed before ${tag}`, `terminal-${tag}`);
            return terminalReply;
          },
        });
        const reviewer = installFakeAdapter(engine, "grok", {
          actualModel: "grok-4.7",
          execute: async () => "[blocked] should remain asleep",
        });
        await engine.refreshBackends();
        const swarm = await engine.createSwarm({ title: `Terminal ${tag} does not deliver`, repo_root: repoRoot });
        await qualifyTestAuthorCommit(engine, { swarmId: swarm.id, staffId: "senior-writer", workspaceMode: "branch" });
        const request = STAFF_SCHEDULE_SCHEMA.parse({
          task: "write",
          brief: `Make a synthetic change and return ${tag}`,
          request_id: `terminal-${tag}`,
          template: "reviewed_change",
          acceptance: ["A commit may exist before work is complete"],
          staff: { author: "senior-writer", reviewer: "verifier" },
          workspace_mode: "branch",
        });
        const receipt = await engine.dispatchStaffSchedule(request, { swarmId: swarm.id, repoRoot });
        assert.equal(receipt.status, "dispatched", JSON.stringify(receipt));
        const authorName = receipt.workers[0]!;
        await waitForCondition(() => {
          const turn = db.getLatestWorkerTurn(swarm.id, authorName);
          return turn?.status === "completed" && db.getWorker(swarm.id, authorName)?.state !== "working" &&
            !db.getPendingDispatch(swarm.id, receipt.workers[1]!);
        });
        const authorWorker = db.getWorker(swarm.id, authorName)!;
        assert.equal(author.length, 3, "two calibration turns plus exactly one author turn");
        assert.equal(reviewer.length, 0);
        const draftDelivery = db.getOpenDeliverable(authorWorker.id);
        assert.ok(draftDelivery, "the writable assignment keeps its draft record");
        assert.equal(draftDelivery.state, "draft");
        assert.equal(draftDelivery.source_oid, null, "the local commit is not published as a submission before an explicit completion");
        assert.equal(draftDelivery.submit_seq, null);
        assert.deepEqual(db.listLatestDeliverableReviews(swarm.id), []);
        const terminalMessage = db.readBoardTail(swarm.id, 8).find((message) => message.sender === authorName);
        assert.equal(terminalMessage?.tag, tag);
      } finally {
        await engine.shutdown();
        db.close();
      }
    });
  }

  for (const [backend, model, label] of [
    ["agy", "gemini-4-neon-high", "AGY"],
    ["grok", "grok-4.7", "Grok"],
  ] as const) it(`gives scheduled ${label} reviewers an exact Git patch and blocks oversized evidence`, async () => {
    const { db, engine } = makeEngine({ backends: Object.fromEntries(
      ["claude-code", "cursor", "opencode", "qoder", "trae", "grok", "agy", "codebuddy"]
        .filter((id) => id !== backend).map((id) => [id, { enabled: false }]),
    ) });
    try {
      const repoRoot = await initRepo();
      for (const id of ["codex", backend] as const) db.upsertCompany({ id: `fixture-${id}`, backend: id, name: id });
      db.setAppKv("staff_roster", [
        { id: "writer", name: "Writer", role: "author", backend: "codex", model: "gpt-6.2-sol", company_id: "fixture-codex" },
        { id: "reviewer", name: "Reviewer", role: "verifier", backend, model, company_id: `fixture-${backend}` },
      ]);
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      const calibrator = createCommitCalibrationExecutor();
      let sha = "";
      let base = "";
      installFakeAdapter(engine, "codex", { binaryPath: fakeCli, sessionId: calibrator.sessionId, toolCallsCount: 4,
        actualModel: "gpt-6.2-sol", execute: async (input) => {
        if (/\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)) return calibrator.execute(input);
        base = (await runGit(input.cwd, ["rev-parse", "HEAD"])).stdout.trim();
        const source = input.prompt.includes("Large fixture") ? `// ${"a".repeat(25 * 1024)}\n` : "export const v = 2;\n";
        fs.writeFileSync(path.join(input.cwd, "app.ts"), source);
        sha = await runTestGitAddCommit(input, "app.ts", "fixture", "scheduled-writer");
        return "[done]";
      } });
      let reviewPrompt = "";
      const reviewer = installFakeAdapter(engine, backend, { actualModel: model, execute: async (input) => {
        reviewPrompt = input.prompt;
        return `[review_pass] commit: ${sha}`;
      } });
      await engine.refreshBackends();
      const small = await engine.createSwarm({ title: "Small patch", repo_root: repoRoot });
      await qualifyTestAuthorCommit(engine, { swarmId: small.id, staffId: "writer", workspaceMode: "branch" });
      const preview = await engine.planStaffSchedule(STAFF_SCHEDULE_SCHEMA.parse({ task: "write", brief: "Small fixture", preview: true }),
        { swarmId: small.id, repoRoot, cachedOnly: true });
      assert.match(preview.reasons.join(" "), /固定提交.*24 KiB.*不截断/);
      await engine.dispatchStaffSchedule(STAFF_SCHEDULE_SCHEMA.parse({ task: "write", brief: "Small fixture", request_id: "small" }), { swarmId: small.id, repoRoot });
      await waitForCondition(() => db.listLatestDeliverableReviews(small.id)[0]?.tag === "review_pass");
      assert.ok(reviewPrompt.includes(`Review the submitted Git object: ${sha}. The diff below is from ${base} to that exact object.`));
      assert.match(reviewPrompt, /-export const v = 1;\n\+export const v = 2;/);
      assert.doesNotMatch(reviewPrompt, /git show/);

      const large = await engine.createSwarm({ title: "Large patch", repo_root: repoRoot });
      await engine.dispatchStaffSchedule(STAFF_SCHEDULE_SCHEMA.parse({ task: "write", brief: "Large fixture", request_id: "large" }), { swarmId: large.id, repoRoot });
      await waitForCondition(() => db.readBoardTail(large.id, 10).some((m) => m.tag === "blocked" && m.text.includes(`24 KiB ${label} review limit`)));
      assert.ok(db.readBoardTail(large.id, 10).some(m => m.tag === "blocked" && m.text.includes(`bytes, SHA ${sha}`)));
      assert.equal(reviewer.length, 1);
      assert.deepEqual(db.listLatestDeliverableReviews(large.id), []);
    } finally { await engine.shutdown(); db.close(); }
  });

  it("keeps the reviewer idle on a turn that claims completion without a new commit", async () => {
    const { db, engine } = fixture();
    try {
      const repoRoot = await initRepo();
      roster(db);
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      const calibrator = createCommitCalibrationExecutor();
      installFakeAdapter(engine, "codebuddy");
      installFakeAdapter(engine, "codex", { binaryPath: fakeCli, sessionId: calibrator.sessionId, toolCallsCount: 4,
        actualModel: "gpt-6.2-sol", execute: async (input) => /\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)
          ? calibrator.execute(input) : "[done] no commit" });
      const verifier = installFakeAdapter(engine, "grok");
      const swarm = await engine.createSwarm({ title: "No revision", repo_root: repoRoot });
      await engine.refreshBackends();
      await qualifyTestAuthorCommit(engine, { swarmId: swarm.id, staffId: "senior-writer", workspaceMode: "branch" });
      const request = STAFF_SCHEDULE_SCHEMA.parse({ brief: "Fix fixture", task: "write", strategy: "rigorous", request_id: "no-commit" });
      const receipt = await engine.dispatchStaffSchedule(request, { swarmId: swarm.id, repoRoot });
      const writer = receipt.workers[0]!;
      await waitForCondition(() => db.readBoardTail(swarm.id, 10).some((m) => m.sender === writer && m.tag === "blocked"));
      assert.equal(verifier.length, 0);
      assert.equal((await engine.mergeWorker(swarm.id, writer)).ok, false);
    } finally { await engine.shutdown(); db.close(); }
  });

  it("reuses a new readonly task receipt and leaves partial write preparation dormant", async () => {
    const { db, engine } = fixture();
    try {
      const repoRoot = await initRepo();
      roster(db);
      const author = installFakeAdapter(engine, "codebuddy", { actualModel: "deepseek-v4" });
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      const calibrator = createCommitCalibrationExecutor();
      const codex = installFakeAdapter(engine, "codex", { binaryPath: fakeCli, sessionId: calibrator.sessionId, toolCallsCount: 4,
        actualModel: "gpt-6.2-sol", execute: async (input) => /\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)
          ? calibrator.execute(input) : "[done] fixture" });
      const grok = installFakeAdapter(engine, "grok", { actualModel: "grok-4.7" });
      const read = STAFF_SCHEDULE_SCHEMA.parse({ brief: "Inspect fixture", task: "read", request_id: "inspect" });
      const readTarget = { title: "Inspect fixture", repoRoot };
      const first = await engine.dispatchStaffSchedule(read, readTarget);
      assert.equal(first.status, "dispatched");
      const again = await engine.dispatchStaffSchedule(read, readTarget);
      assert.deepEqual(again, first);
      assert.deepEqual(await engine.dispatchStaffSchedule(read, { repoRoot, swarmId: first.swarm_id!, conversationId: "attached-later" }), first);
      const [seat] = db.listWorkers(first.swarm_id!);
      assert.equal(seat?.workspace_mode, "inherit");
      await waitForCondition(() => codex.length + grok.length === 1);
      assert.equal((codex[0] ?? grok[0])?.mode, "readonly");

      const swarm = await engine.createSwarm({ title: "Fail preparation", repo_root: repoRoot });
      await engine.refreshBackends();
      await qualifyTestAuthorCommit(engine, { swarmId: swarm.id, staffId: "senior-writer", workspaceMode: "branch" });
      const prepare = engine.workspace.prepareWorkspace.bind(engine.workspace);
      engine.workspace.prepareWorkspace = async (...args) => {
        const result = await prepare(...args);
        if (args[3] !== "inherit") db.setCompanyCooldown("fixture-grok", Date.now() + 60_000);
        return result;
      };
      const write = STAFF_SCHEDULE_SCHEMA.parse({ brief: "Fix fixture", task: "write", strategy: "rigorous", request_id: "partial" });
      const target = { swarmId: swarm.id, repoRoot };
      const failed = await engine.dispatchStaffSchedule(write, target);
      assert.equal(failed.status, "failed");
      assert.equal(failed.workers.length, 1);
      assert.match(failed.error ?? "", /cooling down/);
      assert.equal(db.getSeatLifecycle(db.getWorker(swarm.id, failed.workers[0]!)!.id)?.seat_state, "retired");
      assert.deepEqual((await engine.postMessage({ swarm_id: swarm.id, sender: "coordinator", text: "@all" })).woken, []);
      assert.deepEqual(await engine.dispatchStaffSchedule(write, target), failed);
      assert.equal(db.getLatestWorkerTurn(swarm.id, failed.workers[0]!), null);
      assert.equal(author.length, 0);

      const dormant = db.getWorker(swarm.id, failed.workers[0]!)!;
      const key = JSON.parse(dormant.resolved_policy_json!).automatic_dispatch.key as string;
      db.setSeatLifecycle({ worker_id: dormant.id, seat_state: "active", required_result: true });
      db.setAppKv<StaffScheduleReceipt>(key, { ...failed, status: "preparing", owner_instance_id: "missing-instance" });
      const restarted = new PolySwarmEngine({ db, config: engine.config });
      try {
        assert.equal(db.getAppKv<StaffScheduleReceipt>(key)?.status, "failed");
        assert.equal(db.getSeatLifecycle(dormant.id)?.seat_state, "retired");
        assert.equal(db.getLatestWorkerTurn(swarm.id, dormant.name), null);
      } finally { await restarted.shutdown(); }
    } finally { await engine.shutdown(); db.close(); }
  });
});

describe("engine company-bound dispatch", () => {
  it("passes a redacted company profile to the adapter and keeps model snapshots clean", async () => {
    const { db, engine } = makeEngine();
    try {
      const repo = await initRepo();
      const { profileDir, envFile } = makeProfile(path.dirname(db.dbPath), "claude-profile");
      db.upsertCompany({
        id: "claude-code-main",
        backend: "claude-code",
        name: "Claude Main",
        profile_dir: profileDir,
        env_file: envFile,
        default_model: "claude-sonnet-4-5",
      });
      const captures = installFakeAdapter(engine, "claude-code");
      const swarm = await engine.createSwarm({ title: "Company dispatch", repo_root: repo });
      const { worker } = await engine.addWorker({
        swarm_id: swarm.id,
        name: "bound",
        backend: "claude-code",
        company_id: "claude-code-main",
        role: "author",
        workspace_mode: "inherit",
        brief: "Use the bound company profile.",
      });
      assert.equal(worker.backend, "claude-code");
      assert.equal(worker.company_id, "claude-code-main");
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, "bound")?.status === "completed");
      const capturedProfile = captures[0]?.companyProfile;
      assert.equal(capturedProfile?.companyId, "claude-code-main");
      assert.equal(capturedProfile?.profileDir, profileDir);
      assert.deepEqual({ ...(capturedProfile?.envVars ?? {}) }, { ANTHROPIC_API_KEY: "test-key" });
      const turn = db.getLatestWorkerTurn(swarm.id, "bound");
      assert.equal(turn?.company_id, "claude-code-main");
      assert.equal(db.listUsageForTurn(turn!.id)?.company_id, "claude-code-main");

      const views = engine.listRegisteredCompanies();
      assert.equal(views.length, 1);
      assert.equal(views[0]?.profile_hint, "claude-profile");
      assert.equal(views[0]?.has_profile_dir, true);
      assert.equal(views[0]?.has_env_file, true);
      assert.equal(views[0]?.status, "ready");
      assert.equal(Object.prototype.hasOwnProperty.call(views[0], "profile_dir"), false);
      assert.equal(JSON.stringify(views).includes(profileDir), false);
      assert.equal(JSON.stringify(views).includes("test-key"), false);

      const modelSnap = await engine.getModelSnapshot(swarm.id);
      assert.equal("companies" in modelSnap, false);
      assert.equal("custom_agents" in modelSnap, false);
      assert.equal("ui_action_token" in modelSnap, false);

      const snapshot = await engine.getDashboardSnapshot(swarm.id, { surface: "global" });
      assert.equal(snapshot.companies?.length, 1);
      assert.equal(snapshot.company_usage?.length, 1);
      assert.equal(JSON.stringify(snapshot).includes(profileDir), false);
      assert.equal(JSON.stringify(snapshot).includes("test-key"), false);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("rejects disabled, cooling, unregistered, or unreadable companies without falling back", async () => {
    const { db, engine } = makeEngine();
    try {
      const repo = await initRepo();
      const root = path.dirname(db.dbPath);
      const enabledProfile = makeProfile(root, "profile-enabled");
      db.upsertCompany({
        id: "enabled-co", backend: "claude-code", name: "Enabled",
        profile_dir: enabledProfile.profileDir, env_file: enabledProfile.envFile,
      });
      db.upsertCompany({
        id: "disabled-co", backend: "claude-code", name: "Disabled", enabled: false,
        profile_dir: enabledProfile.profileDir,
      });
      db.upsertCompany({
        id: "cooling-co", backend: "claude-code", name: "Cooling",
        profile_dir: enabledProfile.profileDir,
      });
      db.setCompanyCooldown("cooling-co", Date.now() + 60_000, "quota_exhausted");
      db.upsertCompany({
        id: "missing-env-co", backend: "claude-code", name: "Missing env",
        env_file: path.join(root, "nope.env"),
      });
      const captures = installFakeAdapter(engine, "claude-code");
      const swarm = await engine.createSwarm({ title: "Refusals", repo_root: repo });
      const base = {
        swarm_id: swarm.id, backend: "claude-code" as const, role: "author" as const,
        workspace_mode: "inherit" as const, brief: "Do work.",
      };
      await assert.rejects(engine.addWorker({ ...base, name: "no-company", company_id: "unknown-co" }), /not registered/i);
      await assert.rejects(engine.addWorker({ ...base, name: "disabled", company_id: "disabled-co" }), /disabled/i);
      await assert.rejects(engine.addWorker({ ...base, name: "cooling", company_id: "cooling-co" }), /cooling/i);
      await assert.rejects(engine.addWorker({ ...base, name: "missing-env", company_id: "missing-env-co" }), /env file/i);

      const { worker } = await engine.addWorker({ ...base, name: "later-disabled", company_id: "enabled-co" });
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, "later-disabled")?.status === "completed");
      assert.equal(captures.length, 1);
      db.updateCompany("enabled-co", { enabled: false });
      await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", channel: "main", tag: "brief",
        text: "@later-disabled retry",
      });
      await waitForCondition(() => db.listWorkerTurns(swarm.id, "later-disabled").length >= 2);
      const failed = db.getLatestWorkerTurn(swarm.id, "later-disabled");
      assert.equal(failed?.status, "failed");
      assert.match(failed?.error_message ?? "", /disabled/i);
      assert.equal(captures.length, 1, "adapter must not run after the company becomes invalid");
      const current = db.getWorker(swarm.id, "later-disabled");
      assert.equal(current?.backend, "claude-code");
      assert.equal(current?.company_id, worker.company_id);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("clears the reused session when the bound company changes", async () => {
    const { db, engine } = makeEngine();
    try {
      const repo = await initRepo();
      const root = path.dirname(db.dbPath);
      const first = makeProfile(root, "company-a");
      const second = makeProfile(root, "company-b");
      db.upsertCompany({
        id: "company-a", backend: "claude-code", name: "A",
        profile_dir: first.profileDir, env_file: first.envFile,
      });
      db.upsertCompany({
        id: "company-b", backend: "claude-code", name: "B",
        profile_dir: second.profileDir, env_file: second.envFile,
      });
      const captures = installFakeAdapter(engine, "claude-code", { sessionId: "sess-shared" });
      const swarm = await engine.createSwarm({ title: "Company switch", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id, name: "switcher", backend: "claude-code", company_id: "company-a",
        role: "author", workspace_mode: "inherit", brief: "First run.",
      });
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, "switcher")?.status === "completed");
      assert.equal(db.getWorker(swarm.id, "switcher")?.session_id, "sess-shared");

      db.updateWorker(swarm.id, "switcher", { company_id: "company-b" });
      await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", channel: "main", tag: "brief",
        text: "@switcher second run",
      });
      await waitForCondition(() => db.listWorkerTurns(swarm.id, "switcher").length >= 2 &&
        db.getLatestWorkerTurn(swarm.id, "switcher")?.status === "completed");
      assert.equal(captures[1]?.sessionId, null);
      assert.equal(captures[1]?.companyProfile?.companyId, "company-b");
      assert.equal(db.getLatestWorkerTurn(swarm.id, "switcher")?.company_id, "company-b");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("blocks cross-vendor review across two companies of the same vendor family", async () => {
    const { db, engine } = makeEngine();
    try {
      const repo = await initRepo();
      installFakeAdapter(engine, "claude-code", { actualModel: "claude-sonnet-4-5" });
      const swarm = await engine.createSwarm({ title: "Review gate", repo_root: repo });
      db.addWorker({
        swarm_id: swarm.id, name: "writer", role: "author", capability: "author",
        backend: "agy", model: "claude-opus-4-6", workspace_mode: "inherit", workspace_path: repo,
      });
      await assert.rejects(engine.addWorker({
        swarm_id: swarm.id, name: "same-family", backend: "claude-code", role: "verifier",
        model: "claude-sonnet-4-5", review_of: "writer", workspace_mode: "inherit",
        brief: "Review the change.",
      }), /independent/i);

      db.addWorker({
        swarm_id: swarm.id, name: "claude-writer", role: "author", capability: "author",
        backend: "claude-code", model: "claude-sonnet-4-5", workspace_mode: "inherit", workspace_path: repo,
      });
      await assert.rejects(engine.addWorker({
        swarm_id: swarm.id, name: "same-backend", backend: "claude-code", role: "verifier",
        model: "claude-sonnet-4-5", review_of: "claude-writer", workspace_mode: "inherit",
        brief: "Review the change.",
      }), /independent/i);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("preserves omitted company paths and custom-agent fields on incremental writes", async () => {
    const { db, engine } = makeEngine();
    try {
      const root = path.dirname(db.dbPath);
      const { profileDir, envFile } = makeProfile(root, "keep-profile");
      const created = engine.handleCompaniesRequest({
        op: "upsert",
        company: {
          id: "keep-co", backend: "claude-code", name: "Keep",
          profile_dir: profileDir, env_file: envFile,
        },
      });
      assert.equal(created.companies[0]?.has_profile_dir, true);
      assert.equal(created.companies[0]?.has_env_file, true);

      // A same-id upsert without path fields must not wipe the stored isolation.
      const renamed = engine.handleCompaniesRequest({
        op: "upsert",
        company: { id: "keep-co", backend: "claude-code", name: "Keep Renamed" },
      });
      const renamedView = renamed.companies.find((company) => company.id === "keep-co")!;
      assert.equal(renamedView.name, "Keep Renamed");
      assert.equal(renamedView.has_profile_dir, true);
      assert.equal(renamedView.has_env_file, true);
      assert.equal(db.getCompany("keep-co")?.profile_dir, profileDir);
      assert.equal(db.getCompany("keep-co")?.env_file, envFile);

      const cleared = engine.handleCompaniesRequest({
        op: "update", id: "keep-co", config: { env_file: null },
      });
      const clearedView = cleared.companies.find((company) => company.id === "keep-co")!;
      assert.equal(clearedView.has_env_file, false);
      assert.equal(clearedView.has_profile_dir, true);
      assert.equal(db.getCompany("keep-co")?.env_file, null);
      assert.equal(db.getCompany("keep-co")?.profile_dir, profileDir);

      engine.handleCustomAgentsRequest({
        op: "upsert",
        agent: {
          id: "custom:keep", label: "Keep Agent", command: "/opt/custom/keep-agent",
          args: ["--stdio", "--verbose"], env: { KEEP_TOKEN: "keep-secret" },
        },
      });
      const assertAgentKept = () => {
        const spec = engine.config.customAgents?.["custom:keep"];
        assert.equal(spec?.command, "/opt/custom/keep-agent");
        assert.deepEqual(spec?.args, ["--stdio", "--verbose"]);
        assert.deepEqual({ ...(spec?.env ?? {}) }, { KEEP_TOKEN: "keep-secret" });
      };
      assertAgentKept();

      // Same-id upsert with only a label keeps command/args/env.
      engine.handleCustomAgentsRequest({
        op: "upsert", agent: { id: "custom:keep", label: "Keep Agent Renamed" },
      });
      assertAgentKept();
      assert.equal(engine.config.customAgents?.["custom:keep"]?.label, "Keep Agent Renamed");

      // Incremental update with a label only also keeps the executable definition.
      engine.handleCustomAgentsRequest({
        op: "update", id: "custom:keep", agent: { label: "Updated Label" },
      });
      assertAgentKept();
      assert.equal(engine.config.customAgents?.["custom:keep"]?.label, "Updated Label");

      // Explicit empty args/env clear only those fields.
      engine.handleCustomAgentsRequest({
        op: "update", id: "custom:keep", agent: { args: [], env: {} },
      });
      const spec = engine.config.customAgents?.["custom:keep"];
      assert.equal(spec?.command, "/opt/custom/keep-agent");
      assert.deepEqual(spec?.args, []);
      assert.deepEqual(spec?.env ?? {}, {});

      assert.throws(() => engine.handleCustomAgentsRequest({
        op: "upsert", agent: { id: "custom:missing-command" },
      }), /command/i);
      assert.throws(() => engine.handleCustomAgentsRequest({
        op: "update", id: "custom:not-there", agent: { label: "Nope" },
      }), /not found/i);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("dispatches custom ACP agents with an ACP turn and a working approval bridge", async () => {
    const { db, engine } = makeEngine();
    try {
      const repo = await initRepo();
      const captures = installFakeAdapter(engine, "custom:acp-agent", {
        activeProtocol: "acp",
        supportsAcp: true,
        supportsHeadless: false,
        requireApproval: true,
        sessionId: "sess-acp",
      });
      const swarm = await engine.createSwarm({ title: "Custom ACP", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id, name: "acp-author", backend: "custom:acp-agent",
        role: "author", workspace_mode: "inherit", brief: "Run with an approval.",
      });
      await waitForCondition(() => db.listSwarmApprovals(swarm.id, { status: "pending" }).length === 1);
      const pending = db.listSwarmApprovals(swarm.id, { status: "pending" })[0]!;
      engine.respondApproval({
        swarm_id: swarm.id, approval_id: pending.id, decision: "allow_once",
      });
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, "acp-author")?.status === "completed");
      const turn = db.getLatestWorkerTurn(swarm.id, "acp-author")!;
      assert.equal(turn.protocol, "acp");
      assert.equal(turn.backend, "custom:acp-agent");
      assert.equal(captures[0]?.approvalDecision, "allow_once");
      assert.equal(db.getWorker(swarm.id, "acp-author")?.session_protocol, "acp");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("resets the session across company changes even when the new company fails first", async () => {
    const { db, engine } = makeEngine();
    try {
      const repo = await initRepo();
      db.upsertCompany({ id: "co-a", backend: "claude-code", name: "A" });
      db.upsertCompany({ id: "co-b", backend: "claude-code", name: "B" });
      const captures = installFakeAdapter(engine, "claude-code", { sessionId: "sess-co-a" });
      const swarm = await engine.createSwarm({ title: "Company session", repo_root: repo });
      await engine.addWorker({
        swarm_id: swarm.id, name: "co-switch", backend: "claude-code", company_id: "co-a",
        role: "author", workspace_mode: "inherit", brief: "First run.",
      });
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, "co-switch")?.status === "completed");
      assert.equal(db.getWorker(swarm.id, "co-switch")?.session_id, "sess-co-a");

      // Fail the next turn on a disabled company: the old session must already be gone.
      db.updateCompany("co-b", { enabled: false });
      db.updateWorker(swarm.id, "co-switch", { company_id: "co-b" });
      await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", channel: "main", tag: "brief",
        text: "@co-switch second run",
      });
      await waitForCondition(() => db.listWorkerTurns(swarm.id, "co-switch").length >= 2);
      const failed = db.getLatestWorkerTurn(swarm.id, "co-switch");
      assert.equal(failed?.status, "failed");
      assert.equal(failed?.company_id, "co-b");
      assert.equal(failed?.session_id_used ?? null, null);
      assert.equal(db.getWorker(swarm.id, "co-switch")?.session_id, null);
      assert.equal(db.getWorker(swarm.id, "co-switch")?.needs_handoff, 1);

      // Re-enabling co-b must not resurrect the co-a session through the failed turn.
      db.updateCompany("co-b", { enabled: true });
      await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", channel: "main", tag: "brief",
        text: "@co-switch third run",
      });
      await waitForCondition(() => db.listWorkerTurns(swarm.id, "co-switch").length >= 3 &&
        db.getLatestWorkerTurn(swarm.id, "co-switch")?.status === "completed");
      assert.equal(captures[1]?.sessionId, null);
      assert.equal(captures[1]?.companyProfile?.companyId, "co-b");

      // Unbinding to the default account also resets the vendor session.
      db.updateWorker(swarm.id, "co-switch", { company_id: null });
      await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", channel: "main", tag: "brief",
        text: "@co-switch unbound run",
      });
      await waitForCondition(() => db.listWorkerTurns(swarm.id, "co-switch").length >= 4 &&
        db.getLatestWorkerTurn(swarm.id, "co-switch")?.status === "completed");
      assert.equal(captures[2]?.sessionId, null);
      assert.equal(captures[2]?.companyProfile, undefined);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("refuses a same-backend switch when the bound company disappeared", async () => {
    const { db, engine } = makeEngine();
    try {
      const repo = await initRepo();
      installFakeAdapter(engine, "claude-code");
      db.upsertCompany({ id: "co-deleted", backend: "claude-code", name: "Deleted" });
      const swarm = await engine.createSwarm({ title: "Stale company", repo_root: repo });
      db.addWorker({
        swarm_id: swarm.id, name: "stale-co", role: "author", capability: "author",
        backend: "claude-code", model: "claude-sonnet-4-5", workspace_mode: "inherit",
        workspace_path: repo, company_id: "co-deleted",
      });
      db.deleteCompany("co-deleted");
      await assert.rejects(engine.switchWorkerBackend({
        swarm_id: swarm.id, name: "stale-co", backend: "claude-code",
        model: "claude-opus-4-6", reason: "same backend model change",
      }), /no longer registered/i);
      assert.equal(db.getWorker(swarm.id, "stale-co")?.company_id, "co-deleted");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("uses configured vendor families for cross-vendor review eligibility", async () => {
    const { db, engine } = makeEngine();
    try {
      const repo = await initRepo();
      installFakeAdapter(engine, "claude-code", { actualModel: "claude-sonnet-4-5" });
      engine.handleCustomAgentsRequest({
        op: "upsert",
        agent: {
          id: "custom:corp-sonnet", command: "/usr/bin/fake-agent",
          vendor_family: "anthropic", default_model: "sonnet-gateway",
          supports_strict_readonly: true, enabled: true,
        },
      });
      const swarm = await engine.createSwarm({ title: "Vendor gate", repo_root: repo });
      const author = db.addWorker({
        swarm_id: swarm.id, name: "gateway-author", role: "author", capability: "author",
        backend: "custom:corp-sonnet", model: "sonnet-gateway", workspace_mode: "inherit",
        workspace_path: repo,
      });
      const gate = (review: BoardMessage) => (engine as unknown as {
        reviewEvidenceError(swarmId: string, author: WorkerRecord, review: BoardMessage): string | null;
      }).reviewEvidenceError(swarm.id, author, review);
      const makeReview = async (name: string, backend: BackendId, model: string) => {
        db.addWorker({
          swarm_id: swarm.id, name, role: "verifier", capability: "verifier",
          backend, model, workspace_mode: "inherit", workspace_path: repo,
        });
        const turn = db.createTurn({
          swarm_id: swarm.id, worker_name: name, backend, model,
          mode: "readonly", protocol: "headless_cli", prompt_preview: "review",
        });
        db.completeTurn(turn.id, {
          status: "completed", error_kind: "none", output_text: "[review_pass] ok",
          duration_ms: 1, tool_calls_count: 0,
        });
        const posted = await engine.postMessage({
          swarm_id: swarm.id, sender: name, channel: "main", tag: "review_pass",
          text: `[review_pass] commit: ${"a".repeat(40)}`, turn_id: turn.id, suppressWake: true,
        });
        return posted.message;
      };

      const sameFamily = await makeReview("rev-claude", "claude-code", "claude-sonnet-4-5");
      assert.ok(gate(sameFamily));
      const differentFamily = await makeReview("rev-codex", "codex", "gpt-6.2-sol");
      assert.equal(gate(differentFamily), null);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("keeps custom agent env values private while persisting the spec", async () => {
    const { configPath, db, engine } = makeEngine();
    try {
      const upserted = engine.handleCustomAgentsRequest({
        op: "upsert",
        agent: {
          id: "custom:test-agent",
          label: "Test Agent",
          command: "/usr/bin/fake-acp",
          args: ["--stdio"],
          env: { AGENT_TOKEN: "supersecret" },
          default_model: "claude-sonnet-4-5",
          supports_strict_readonly: true,
          enabled: true,
        },
      });
      const summary = upserted.custom_agents[0]!;
      assert.equal(summary.id, "custom:test-agent");
      assert.deepEqual(summary.env_keys, ["AGENT_TOKEN"]);
      assert.equal(summary.command_basename, "fake-acp");
      assert.equal(JSON.stringify(upserted).includes("supersecret"), false);
      assert.equal(JSON.stringify(upserted).includes("/usr/bin"), false);
      assert.equal(fs.readFileSync(configPath, "utf8").includes("supersecret"), true);
      assert.equal(engine.config.customAgents?.["custom:test-agent"]?.label, "Test Agent");

      const listed = engine.handleCustomAgentsRequest({ op: "list" });
      assert.equal(listed.custom_agents.length, 1);
      const deleted = engine.handleCustomAgentsRequest({ op: "delete", id: "custom:test-agent" });
      assert.equal(deleted.custom_agents.length, 0);
      assert.equal(engine.config.customAgents, undefined);
    } finally {
      engine.shutdown();
      db.close();
    }
  });
});

describe("company HTTP gate", () => {
  it("requires a loopback port-matching Origin and the UI action token on company mutations", async () => {
    const { db, engine } = makeEngine();
    db.upsertCompany({ id: "http-company", backend: "claude-code", name: "HTTP Company" });
    const server = startDashboardHttpServer(engine, 0);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const port = (server.address() as AddressInfo).port;
      const origin = `http://127.0.0.1:${port}`;
      const post = (urlPath: string, body: Record<string, unknown>, headers: Record<string, string>) =>
        fetch(`${origin}${urlPath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(5000),
        });

      const upsert = {
        op: "upsert",
        company: { id: "http-company-2", backend: "claude-code", name: "HTTP Company 2" },
      };
      assert.equal((await post("/api/companies", upsert, {})).status, 403);
      assert.equal((await post("/api/companies", upsert, { Origin: "http://127.0.0.1:1" })).status, 403);
      assert.equal((await post("/api/companies", upsert, { Origin: origin })).status, 403);
      assert.equal((await post("/api/companies", { ...upsert, action_token: "wrong" }, { Origin: origin })).status, 403);
      const allowed = await post("/api/companies", { ...upsert, action_token: engine.getUiActionToken() }, { Origin: origin });
      assert.equal(allowed.status, 200);
      const allowedBody = (await allowed.json()) as { companies: Array<{ id: string }> };
      assert.equal(allowedBody.companies.some((company) => company.id === "http-company-2"), true);

      assert.equal((await post("/api/custom-agents", { op: "list" }, {})).status, 403);
      const agentBody = {
        op: "upsert",
        agent: { id: "custom:http-agent", command: "/usr/bin/fake", env: { KEY: "hidden-value" } },
        action_token: engine.getUiActionToken(),
      };
      const agentRes = await post("/api/custom-agents", agentBody, { Origin: origin });
      assert.equal(agentRes.status, 200);
      const agentPayload = (await agentRes.json()) as { custom_agents: Array<{ env_keys: string[] }> };
      assert.deepEqual(agentPayload.custom_agents[0]?.env_keys, ["KEY"]);
      assert.equal(JSON.stringify(agentPayload).includes("hidden-value"), false);

      const listed = await fetch(`${origin}/api/companies`, { signal: AbortSignal.timeout(5000) });
      assert.equal(listed.status, 200);
      const listedBody = (await listed.json()) as { companies: Array<{ profile_hint: string | null }> };
      assert.equal(listedBody.companies.length >= 2, true);
      const agents = await fetch(`${origin}/api/custom-agents`, { signal: AbortSignal.timeout(5000) });
      assert.equal(agents.status, 200);

      // New East Asian avatars are accepted by HTTP staff-roster validation while unknown ones are rejected.
      assert.equal((await post("/api/staff-roster", {
        op: "upsert",
        member: { id: "http-ruolan", name: "若岚", avatar: "ruolan", backend: "codex", role: "author" },
      }, { Origin: origin })).status, 403);
      const staffRes = await post("/api/staff-roster", {
        op: "upsert",
        member: { id: "http-ruolan", name: "若岚", avatar: "ruolan", backend: "codex", role: "author" },
        action_token: engine.getUiActionToken(),
      }, { Origin: origin });
      assert.equal(staffRes.status, 200);
      const staffBody = (await staffRes.json()) as { staff_roster: Array<{ id: string; avatar: string }> };
      assert.equal(staffBody.staff_roster.find((m) => m.id === "http-ruolan")?.avatar, "ruolan");
      const badAvatarRes = await post("/api/staff-roster", {
        op: "upsert",
        member: { id: "http-bad", name: "Bad", avatar: "not-a-valid-avatar", backend: "codex", role: "author" },
        action_token: engine.getUiActionToken(),
      }, { Origin: origin });
      assert.equal(badAvatarRes.status, 400);
    } finally {
      server.close();
      engine.shutdown();
      db.close();
    }
  });
});

describe("reviewed_change team task contract and projection", () => {
  function setupReviewedRoster(db: PolySwarmDB) {
    db.setAppKv("staff_roster", [
      { id: "senior-writer", name: "Senior Writer", role: "author", backend: "codex", model: "gpt-6.2-sol", effort: "high", company_id: "fixture-codex" },
      { id: "verifier", name: "Strict Reviewer", role: "verifier", backend: "grok", model: "grok-4.7", effort: "high", company_id: "fixture-grok" },
    ]);
    db.upsertCompany({ id: "fixture-codex", backend: "codex", name: "Codex Fixture" });
    db.upsertCompany({ id: "fixture-grok", backend: "grok", name: "Grok Fixture" });
  }

  it("does not launch AGY's ordinary writer to qualify isolated commits", async () => {
    const { db, engine } = makeEngine();
    try {
      const repoRoot = await initRepo();
      const company = "agy-0123456789abcdef01234567";
      db.upsertCompany({ id: company, backend: "agy", name: "Fixture" });
      db.setAppKv("staff_roster", [{ id: "agy-author", name: "AGY", role: "author", backend: "agy", company_id: company }]);
      const calls = installFakeAdapter(engine, "agy");
      const swarm = await engine.createSwarm({ title: "AGY commit qualification", repo_root: repoRoot });
      const result = await engine.calibrateGitCommitCapability({
        swarm_id: swarm.id, staff_id: "agy-author", workspace_mode: "branch",
      });
      assert.equal(result.status, "unsupported");
      assert.match(result.reason, /AGY.*CodeBuddy.*draft/);
      assert.deepEqual(result.session, { new: "not_run", resumed: "not_run" });
      assert.equal(calls.length, 0);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("returns bounded per-session diagnostics when capability calibration is inconclusive", async () => {
    const { db, engine } = makeEngine({ backends: Object.fromEntries(
      ["agy", "claude-code", "cursor", "opencode", "qoder", "trae"].map((id) => [id, { enabled: false }]),
    ) });
    try {
      const repoRoot = await initRepo();
      setupReviewedRoster(db);
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-blocked-cli-"));
      installFakeAdapter(engine, "codex", {
        binaryPath: fakeCli,
        toolCallsCount: 0,
        execute: async () => "[blocked] git add could not write /private/example/.git/index.lock",
      });
      await engine.refreshBackends();
      const swarm = await engine.createSwarm({ title: "Blocked calibration diagnostics", repo_root: repoRoot });
      const result = await engine.calibrateGitCommitCapability({
        swarm_id: swarm.id,
        staff_id: "senior-writer",
        workspace_mode: "branch",
      });

      assert.equal(result.status, "inconclusive");
      assert.match(result.reason, /author reported a Git index\.lock problem/);
      assert.match(result.reason, /No Git command receipt was visible/);
      assert.doesNotMatch(result.reason, /private\/example/);
      assert.deepEqual(result.session, { new: "failed", resumed: "not_run" });
      assert.deepEqual(result.diagnostics?.new, {
        exit_code: 0,
        error_kind: "none",
        tool_calls: 0,
        git_add_seen: false,
        git_add_succeeded: false,
        git_commit_seen: false,
        git_commit_succeeded: false,
        permission_denied: false,
        head_changed: false,
        verified_expected_commit: false,
        worktree_clean: false,
        terminal_reply: "blocked",
      });
      assert.equal(result.diagnostics?.resumed, undefined);
      const serialized = JSON.stringify(result.diagnostics);
      assert.doesNotMatch(serialized, /blocked calibration diagnostics|poly-swarm-capability-|synthetic operation was not attempted|git add|git commit/);
      assert.deepEqual(Object.keys(result.diagnostics?.new ?? {}).sort(), [
        "error_kind", "exit_code", "git_add_seen",
        "git_add_succeeded", "git_commit_seen", "git_commit_succeeded", "head_changed",
        "permission_denied", "terminal_reply", "tool_calls", "verified_expected_commit", "worktree_clean",
      ]);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  function baseFacts(overrides: Partial<TeamTaskProjectionFacts> = {}): TeamTaskProjectionFacts {
    const receipt: StaffScheduleReceipt = {
      status: "dispatched",
      fingerprint: "fp-1",
      swarm_id: "sw-1",
      plan: {
        strategy: "auto",
        effective_strategy: "balanced",
        risk: "normal",
        task: "write",
        primary: null,
        reviewer: null,
        reasons: [],
        excluded: [],
      },
      workers: ["auto-1", "review-1"],
      owner_instance_id: "inst-1",
      template: "reviewed_change",
      acceptance: ["Run typecheck", "Pass unit tests"],
    };
    return {
      receipt,
      swarmStatus: "active",
      targetBranch: "main",
      preparationOwnerAlive: true,
      authorName: "auto-1",
      reviewerName: "review-1",
      authorSeatAvailable: true,
      reviewerSeatAvailable: true,
      authorIsolated: true,
      expectedAuthorBranch: "poly-swarm/sw-1/auto-1",
      authorRunning: false,
      authorQueued: false,
      authorPendingDispatch: null,
      unresolvedWriteRecovery: null,
      authorLatestTurnTriggerSeq: 1,
      authorClaimedDoneOrCompletedWithoutCommit: false,
      latestAuthorNoCommitSeq: null,
      latestAuthorIssueSeq: null,
      authorGit: {
        verified: true,
        exists: true,
        branch: "poly-swarm/sw-1/auto-1",
        headOid: "a".repeat(40),
        dirty: false,
      },
      repoContainsHead: false,
      openDeliverable: null,
      latestVerifiedMerge: null,
      consecutiveFormalFails: 0,
      latestAppliedFailSeq: null,
      hasAppliedFormalFail: false,
      effectivePass: null,
      formalReviewBlockActive: null,
      hasNewerAppliedVerdictAfterBlock: false,
      reviewSlot: null,
      activeReviewLive: false,
      pendingReviewTargetValid: false,
      ...overrides,
    };
  }

  it("blocks formal authors before a turn without git_commit proof and dispatches one real-commit author turn after exact calibration", async () => {
    const { db, engine } = makeEngine({
      backends: Object.fromEntries(
        ["agy", "claude-code", "cursor", "opencode", "qoder", "trae", "codebuddy"].map((id) => [id, { enabled: false }]),
      ),
    });
    try {
      const repoRoot = await initRepo();
      setupReviewedRoster(db);
      const qualifiedStaff = engine.getStaffRoster().find((member) => member.id === "senior-writer")!;
      db.setAppKv("staff_roster", [
        ...engine.getStaffRoster(),
        { ...qualifiedStaff, id: "same-company-unqualified", name: "Same Company Unqualified" },
      ]);
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      const calibrator = createCommitCalibrationExecutor();
      const authorPrompts: string[] = [];
      installFakeAdapter(engine, "codex", {
        binaryPath: fakeCli,
        sessionId: calibrator.sessionId,
        toolCallsCount: 4,
        actualModel: "gpt-6.2-sol",
        execute: async (input) => {
          assert.equal(input.commitRequired, true);
          if (/\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)) return calibrator.execute(input);
          authorPrompts.push(input.prompt);
          fs.writeFileSync(path.join(input.cwd, "app.ts"), "export const v = 2;\n", "utf8");
          await runTestGitAddCommit(input, "app.ts", "test author change", "test-author");
          return "[done] committed";
        },
      });
      installFakeAdapter(engine, "grok", {
        actualModel: "grok-4.7",
        execute: async (input) => {
          const sha = input.prompt.match(/Review the submitted Git object: ([a-f0-9]{40})\./)?.[1] ?? "";
          return `[review_pass] ok commit: ${sha}`;
        },
      });
      await engine.refreshBackends();
      const swarm = await engine.createSwarm({ title: "Commit capability gate", repo_root: repoRoot });
      const request = STAFF_SCHEDULE_SCHEMA.parse({
        task: "write",
        brief: "Write and review one synthetic change",
        request_id: "commit-capability-unqualified",
        template: "reviewed_change",
        acceptance: ["A real commit exists"],
        staff: { author: "senior-writer", reviewer: "verifier" },
        workspace_mode: "branch",
      });

      const unqualifiedPlan = await engine.planStaffSchedule(request, { swarmId: swarm.id, repoRoot, cachedOnly: true });
      assert.equal(unqualifiedPlan.primary, null);
      assert.ok(unqualifiedPlan.excluded.some((item) => item.staff_id === "senior-writer" && /commit qualification|git_commit/i.test(item.reason)), JSON.stringify(unqualifiedPlan.excluded));
      const rejected = await engine.dispatchStaffSchedule(request, { swarmId: swarm.id, repoRoot });
      assert.equal(rejected.status, "failed");
      assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM turns WHERE swarm_id = ?").get(swarm.id)?.n, 0);
      assert.equal(authorPrompts.length, 0);

      const calibration = await engine.calibrateGitCommitCapability({
        swarm_id: swarm.id,
        staff_id: "senior-writer",
        workspace_mode: "branch",
      });
      assert.equal(calibration.status, "qualified");
      assert.deepEqual(calibration.session, { new: "passed", resumed: "passed" });
      assert.equal(calibration.backend, "codex");
      assert.deepEqual(calibrator.observedSessionIds, [null, calibrator.sessionId]);
      assert.deepEqual(calibration.diagnostics, {
        new: {
          exit_code: 0,
          error_kind: "none",
          tool_calls: 4,
          git_add_seen: true,
          git_add_succeeded: true,
          git_commit_seen: true,
          git_commit_succeeded: true,
          permission_denied: false,
          head_changed: true,
          verified_expected_commit: true,
          worktree_clean: true,
          terminal_reply: "present",
        },
        resumed: {
          exit_code: 0,
          error_kind: "none",
          tool_calls: 4,
          git_add_seen: true,
          git_add_succeeded: true,
          git_commit_seen: true,
          git_commit_succeeded: true,
          permission_denied: false,
          head_changed: true,
          verified_expected_commit: true,
          worktree_clean: true,
          terminal_reply: "present",
        },
      });
      assert.equal(await engine.hasGitCommitQualification({
        backend: "codex",
        staffId: "same-company-unqualified",
        model: "gpt-6.2-sol",
        effort: "high",
        companyId: "fixture-codex",
        workspaceMode: "branch",
        repoRoot,
        sessionLifecycle: "new",
      }), false, "another employee in the same company/backend/model cannot borrow this credential");
      assert.equal(await engine.hasGitCommitQualification({
        backend: "codex",
        staffId: "senior-writer",
        model: "gpt-6.2-astra",
        effort: "high",
        companyId: "fixture-codex",
        workspaceMode: "branch",
        repoRoot,
        sessionLifecycle: "new",
      }), false, "a different model identity cannot reuse the credential");

      const accepted = await engine.dispatchStaffSchedule({ ...request, request_id: "commit-capability-qualified" }, { swarmId: swarm.id, repoRoot });
      assert.equal(accepted.status, "dispatched");
      const [authorName] = accepted.workers as [string, string];
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, authorName)?.status === "completed", 20000).catch(() => {
        const worker = db.getWorker(swarm.id, authorName);
        const turn = db.getLatestWorkerTurn(swarm.id, authorName);
        const pending = db.getPendingDispatch(swarm.id, authorName);
        const tail = db.readBoardTail(swarm.id, 8).map((message) => message.tag);
        throw new Error(JSON.stringify({ worker_state: worker?.state, worker_last_error_mentions_commit_gate: /git_commit|commit qualification/i.test(worker?.last_error ?? ""), latest_turn: turn ? { status: turn.status, error_kind: turn.error_kind } : null, pending_status: pending?.status ?? null, board_tags: tail }));
      });
      const authorTurns = db.listWorkerTurns(swarm.id, authorName);
      assert.equal(authorTurns.length, 1);
      assert.equal(authorTurns[0]?.error_kind, "none");
      assert.equal(authorPrompts.length, 1);
      const author = db.getWorker(swarm.id, authorName)!;
      const delivery = db.getOpenDeliverable(author.id);
      assert.ok(delivery?.source_oid);
      assert.equal(delivery?.state, "submitted");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("validates reviewed_change schema constraints, UTF-8 budget, and fingerprint ordering", () => {
    assert.throws(() => STAFF_SCHEDULE_SCHEMA.parse({
      task: "write",
      brief: "Fix bug",
      request_id: "req-1",
      acceptance: ["Must pass"],
    }), /acceptance requires template/);

    assert.throws(() => STAFF_SCHEDULE_SCHEMA.parse({
      task: "read",
      brief: "Inspect bug",
      request_id: "req-2",
      template: "reviewed_change",
      acceptance: ["Must pass"],
    }), /task='write'/);

    assert.throws(() => STAFF_SCHEDULE_SCHEMA.parse({
      task: "write",
      brief: "Fix bug",
      request_id: "req-3",
      template: "reviewed_change",
    }), /at least 1 acceptance/);

    assert.throws(() => STAFF_SCHEDULE_SCHEMA.parse({
      task: "write",
      brief: "Fix bug",
      request_id: "req-4",
      template: "reviewed_change",
      acceptance: ["1", "2", "3", "4"],
    }));

    assert.throws(() => STAFF_SCHEDULE_SCHEMA.parse({
      task: "write",
      brief: "Fix bug",
      request_id: "req-5",
      template: "reviewed_change",
      acceptance: ["x".repeat(241)],
    }));

    assert.throws(() => STAFF_SCHEDULE_SCHEMA.parse({
      task: "write",
      brief: "中".repeat(2730),
      request_id: "req-6",
      template: "reviewed_change",
      acceptance: ["a".repeat(120)],
    }), /8192 UTF-8 bytes/);

    const valid = STAFF_SCHEDULE_SCHEMA.parse({
      task: "write",
      brief: "Implement feature",
      request_id: "req-ok",
      template: "reviewed_change",
      acceptance: ["  Typecheck passes  ", "Unit tests pass"],
    });
    assert.deepEqual(valid.acceptance, ["Typecheck passes", "Unit tests pass"]);

    const structured = STAFF_SCHEDULE_SCHEMA.parse({ task: "read", preview: true, brief: {
      objective: "Find the missing receipt", deliverable: "Identify the lost event", constraints: "Read only",
    } });
    assert.equal(structured.brief, "Find the missing receipt\n\n交付与验收：Identify the lost event\n\n范围与权限：Read only");
    assert.throws(() => STAFF_SCHEDULE_SCHEMA.parse({task: "read", preview: true, brief: {objective: "Inspect"}}));
    const plainReq = STAFF_SCHEDULE_SCHEMA.parse({
      task: "write",
      brief: "Implement feature",
      request_id: "req-plain",
    });
    assert.equal(
      staffScheduleFingerprint(plainReq),
      staffScheduleFingerprint({ ...plainReq, template: undefined, acceptance: undefined }),
    );
    assert.equal(
      staffScheduleFingerprint(plainReq),
      staffScheduleFingerprint({ ...plainReq, staff: undefined, worker_inputs: undefined }),
      "legacy request fingerprints remain byte-compatible when the new optional fields are omitted",
    );
    const assigned = STAFF_SCHEDULE_SCHEMA.parse({
      ...valid, staff: { author: "fixture-author" },
      worker_inputs: { author: { required_files: ["src/main.ts"] } },
    });
    const changedGrant = STAFF_SCHEDULE_SCHEMA.parse({
      ...valid, staff: { author: "fixture-author" },
      worker_inputs: { author: { required_files: ["src/other.ts"] } },
    });
    assert.notEqual(staffScheduleFingerprint(assigned), staffScheduleFingerprint(changedGrant),
      "request idempotency binds the exact private material and selected employee");
    const reordered = STAFF_SCHEDULE_SCHEMA.parse({
      task: "write",
      brief: "Implement feature",
      request_id: "req-ok",
      template: "reviewed_change",
      acceptance: ["Unit tests pass", "Typecheck passes"],
    });
    assert.notEqual(staffScheduleFingerprint(valid), staffScheduleFingerprint(reordered));
  });

  it("projects all 10 priority tiers in deriveTeamTaskProjection", () => {
    const sha1 = "1".repeat(40);
    const sha2 = "2".repeat(40);
    const mergeSha = "9".repeat(40);

    assert.equal(deriveTeamTaskProjection(baseFacts({
      receipt: { ...baseFacts().receipt!, template: undefined },
    })), null);

    // 1. merge_verified
    const merged = deriveTeamTaskProjection(baseFacts({
      authorGit: { verified: true, exists: true, branch: "poly-swarm/sw-1/auto-1", headOid: sha1, dirty: false },
      repoContainsHead: true,
      latestVerifiedMerge: {
        id: "m-1", swarm_id: "sw-1", worker_id: "wk-1", deliverable_id: "del-1",
        repo_key: "/repo", target_ref: "main", source_oid: sha1, target_before_oid: "0".repeat(40),
        merge_oid: mergeSha, parent1_oid: "0".repeat(40), parent2_oid: sha1,
        review_id: "rev-1", board_seq: 18, op_id: null, origin: "engine",
        evidence_quality: "verified", created_at: 1000,
      },
    }));
    assert.equal(merged?.stage, "merged");
    assert.equal(merged?.reason, "merge_verified");
    assert.equal(merged?.next_actor, null);
    assert.equal(merged?.evidence?.sha, mergeSha);
    assert.equal(merged?.evidence?.seq, 18);

    // 2. preparing / preparation_interrupted / preparation_failed
    assert.equal(deriveTeamTaskProjection(baseFacts({
      receipt: { ...baseFacts().receipt!, status: "preparing" },
      preparationOwnerAlive: true,
    }))?.reason, "preparing");
    assert.equal(deriveTeamTaskProjection(baseFacts({
      receipt: { ...baseFacts().receipt!, status: "preparing" },
      preparationOwnerAlive: false,
    }))?.reason, "preparation_interrupted");
    assert.equal(deriveTeamTaskProjection(baseFacts({
      receipt: { ...baseFacts().receipt!, status: "failed", error: "boom" },
    }))?.reason, "preparation_failed");

    // 3. write_outcome_unknown
    assert.equal(deriveTeamTaskProjection(baseFacts({
      authorPendingDispatch: {
        swarm_id: "sw-1", worker_name: "auto-1", trigger_seq: 4,
        status: "uncertain", owner_instance_id: null, claimed_at: null, created_at: 1, updated_at: 1,
      },
    }))?.reason, "write_outcome_unknown");
    assert.equal(deriveTeamTaskProjection(baseFacts({
      unresolvedWriteRecovery: { trigger_seq: 4, recovery_seq: 7, recorded_at: 100, resolved_seq: null },
    }))?.evidence?.seq, 7);

    // 4. review_retry_limit (still next_actor: user)
    const retryLimit = deriveTeamTaskProjection(baseFacts({
      consecutiveFormalFails: 5,
      latestAppliedFailSeq: 33,
    }));
    assert.equal(retryLimit?.reason, "review_retry_limit");
    assert.equal(retryLimit?.next_actor, "user");

    // 5. repeated_finding (coordinator), review_blocked / same_sha_rereview_blocked / seat_unavailable / git_unverified (user)
    const openSubmitted = {
      id: "del-1", swarm_id: "sw-1", worker_id: "wk-1", revision_no: 1,
      state: "submitted" as const, start_oid: "0".repeat(40), source_oid: sha1,
      target_ref: "main", submit_seq: 9, review_epoch: 2, created_at: 1, updated_at: 1, closed_at: null, reason: null,
    };
    const repeatedFinding = deriveTeamTaskProjection(baseFacts({
      openDeliverable: { ...openSubmitted, state: "changes_requested" },
      repeatedFindingPause: { seq: 41, sha: sha1 },
    }));
    assert.equal(repeatedFinding?.stage, "needs_attention");
    assert.equal(repeatedFinding?.next_actor, "coordinator");
    assert.equal(repeatedFinding?.reason, "repeated_finding");
    assert.equal(repeatedFinding?.evidence?.seq, 41);
    assert.equal(repeatedFinding?.evidence?.sha, sha1);

    const reviewBlocked = deriveTeamTaskProjection(baseFacts({
      openDeliverable: openSubmitted,
      authorGit: { verified: true, exists: true, branch: "poly-swarm/sw-1/auto-1", headOid: sha1, dirty: false },
      formalReviewBlockActive: {
        version: 1, swarm_id: "sw-1", author_id: "wk-1", author_name: "auto-1", reviewer_name: "review-1",
        deliverable_id: "del-1", source_oid: sha1, review_epoch: 2, board_seq: 12,
        turn_id: "t-1", intent_id: "i-1", had_effective_pass: false, recorded_at: 500,
      },
    }));
    assert.equal(reviewBlocked?.reason, "review_blocked");
    assert.equal(reviewBlocked?.next_actor, "user");
    assert.equal(deriveTeamTaskProjection(baseFacts({
      openDeliverable: { ...openSubmitted, state: "approved" },
      authorGit: { verified: true, exists: true, branch: "poly-swarm/sw-1/auto-1", headOid: sha1, dirty: false },
      effectivePass: { seq: 11, reviewerName: "review-1", reviewedOid: sha1 },
      formalReviewBlockActive: {
        version: 1, swarm_id: "sw-1", author_id: "wk-1", author_name: "auto-1", reviewer_name: "review-1",
        deliverable_id: "del-1", source_oid: sha1, review_epoch: 2, board_seq: 13,
        turn_id: "t-2", intent_id: "i-2", had_effective_pass: true, recorded_at: 600,
      },
    }))?.reason, "same_sha_rereview_blocked");
    assert.equal(deriveTeamTaskProjection(baseFacts({ reviewerSeatAvailable: false }))?.reason, "seat_unavailable");
    assert.equal(deriveTeamTaskProjection(baseFacts({
      authorGit: { verified: false, exists: true, branch: null, headOid: null, dirty: false },
    }))?.reason, "git_unverified");

    // 6. dirty_worktree / wrong_branch / stale_submission / no_submitted_commit
    assert.equal(deriveTeamTaskProjection(baseFacts({
      authorGit: { verified: true, exists: true, branch: "poly-swarm/sw-1/auto-1", headOid: sha1, dirty: true },
    }))?.reason, "dirty_worktree");
    assert.equal(deriveTeamTaskProjection(baseFacts({
      authorGit: { verified: true, exists: true, branch: "other-branch", headOid: sha1, dirty: false },
    }))?.reason, "wrong_branch");
    assert.equal(deriveTeamTaskProjection(baseFacts({
      openDeliverable: openSubmitted,
      authorGit: { verified: true, exists: true, branch: "poly-swarm/sw-1/auto-1", headOid: sha2, dirty: false },
    }))?.reason, "stale_submission");
    assert.equal(deriveTeamTaskProjection(baseFacts({
      authorClaimedDoneOrCompletedWithoutCommit: true,
      latestAuthorNoCommitSeq: 15,
    }))?.reason, "no_submitted_commit");

    // 7. review_running / review_queued
    const reviewSlotBase = {
      version: 1 as const,
      swarm_id: "sw-1",
      author_id: "wk-1",
      author_name: "auto-1",
      active_intent: {
        intent_id: "i-1", swarm_id: "sw-1", author_id: "wk-1", author_name: "auto-1",
        reviewer_id: "wk-2", reviewer_name: "review-1", deliverable_id: "del-1",
        source_oid: sha1, start_oid: "0".repeat(40), review_epoch: 2, trigger_seq: 9,
        mode: "auto" as const, status: "running" as const, assignment_id: "a-1", turn_id: "t-1",
        created_at: 1, updated_at: 1,
      },
      pending_target: null,
      updated_at: 1,
    };
    assert.equal(deriveTeamTaskProjection(baseFacts({
      openDeliverable: openSubmitted,
      authorGit: { verified: true, exists: true, branch: "poly-swarm/sw-1/auto-1", headOid: sha1, dirty: false },
      reviewSlot: reviewSlotBase,
      activeReviewLive: true,
    }))?.reason, "review_running");
    assert.equal(deriveTeamTaskProjection(baseFacts({
      openDeliverable: openSubmitted,
      authorGit: { verified: true, exists: true, branch: "poly-swarm/sw-1/auto-1", headOid: sha1, dirty: false },
      reviewSlot: { ...reviewSlotBase, active_intent: { ...reviewSlotBase.active_intent, status: "queued" } },
      activeReviewLive: true,
    }))?.reason, "review_queued");

    // 8. review_passed
    const reviewed = deriveTeamTaskProjection(baseFacts({
      openDeliverable: { ...openSubmitted, state: "approved" },
      authorGit: { verified: true, exists: true, branch: "poly-swarm/sw-1/auto-1", headOid: sha1, dirty: false },
      effectivePass: { seq: 14, reviewerName: "review-1", reviewedOid: sha1 },
    }));
    assert.equal(reviewed?.stage, "reviewed");
    assert.equal(reviewed?.reason, "review_passed");
    assert.equal(reviewed?.next_actor, "user");

    // 9. revising / implementing
    assert.equal(deriveTeamTaskProjection(baseFacts({
      hasAppliedFormalFail: true,
      latestAppliedFailSeq: 12,
      authorRunning: true,
    }))?.stage, "revising");
    assert.equal(deriveTeamTaskProjection(baseFacts({
      authorRunning: true,
      authorLatestTurnTriggerSeq: 2,
    }))?.stage, "implementing");

    // 10. assigned / closed_without_delivery / review_not_scheduled / author_retry_required
    assert.equal(deriveTeamTaskProjection(baseFacts({
      authorQueued: true,
      authorPendingDispatch: {
        swarm_id: "sw-1", worker_name: "auto-1", trigger_seq: 1,
        status: "pending", owner_instance_id: null, claimed_at: null, created_at: 1, updated_at: 1,
      },
    }))?.reason, "author_queued");
    assert.equal(deriveTeamTaskProjection(baseFacts({
      swarmStatus: "done",
    }))?.reason, "closed_without_delivery");
    assert.equal(deriveTeamTaskProjection(baseFacts({
      openDeliverable: openSubmitted,
      authorGit: { verified: true, exists: true, branch: "poly-swarm/sw-1/auto-1", headOid: sha1, dirty: false },
    }))?.reason, "review_not_scheduled");
    assert.equal(deriveTeamTaskProjection(baseFacts({
      latestAuthorIssueSeq: 20,
    }))?.reason, "author_retry_required");
  });

  it("persists schedule pointers, injects acceptance into briefs/notices, projects full SHA & git_unverified, records restart recovery, and formats handoff_context", async () => {
    const { db, engine } = makeEngine({
      backends: Object.fromEntries(
        ["agy", "claude-code", "cursor", "opencode", "qoder", "trae", "codebuddy"].map((id) => [id, { enabled: false }]),
      ),
    });
    try {
      const repoRoot = await initRepo();
      setupReviewedRoster(db);
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      const calibrator = createCommitCalibrationExecutor();

      const authorPrompts: string[] = [];
      const reviewerPrompts: string[] = [];
      let round = 0;
      installFakeAdapter(engine, "codex", {
        binaryPath: fakeCli,
        sessionId: calibrator.sessionId,
        toolCallsCount: 4,
        actualModel: "gpt-6.2-sol",
        execute: async (input) => {
          if (/\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)) return calibrator.execute(input);
          authorPrompts.push(input.prompt);
          round += 1;
          fs.writeFileSync(path.join(input.cwd, "app.ts"), `export const v = ${round + 1};\n`, "utf8");
          await runTestGitAddCommit(input, "app.ts", `round-${round}`, `author-round-${round}`);
          return "[done] committed";
        },
      });
      installFakeAdapter(engine, "grok", {
        actualModel: "grok-4.7",
        execute: async (input) => {
          reviewerPrompts.push(input.prompt);
          const sha = input.prompt.match(/Review the submitted Git object: ([a-f0-9]{40})\./)?.[1] ?? "";
          if (reviewerPrompts.length === 1) {
            return `[review_fail] Need round 2 commit: ${sha}`;
          }
          return `[review_pass] Verified all acceptance criteria commit: ${sha}`;
        },
      });
      await engine.refreshBackends();
      const calibrationSwarm = await engine.createSwarm({ title: "Reviewed change calibration", repo_root: repoRoot });
      await qualifyTestAuthorCommit(engine, { swarmId: calibrationSwarm.id, staffId: "senior-writer", workspaceMode: "branch" });

      const req = STAFF_SCHEDULE_SCHEMA.parse({
        task: "write",
        brief: "Update app constant",
        request_id: "tpl-e2e-1",
        template: "reviewed_change",
        acceptance: ["Export v = 3", "Worktree stays clean"],
        workspace_mode: "branch",
      });

      const receipt = await engine.dispatchStaffSchedule(req, {
        repoRoot,
        title: "Template E2E",
        conversationId: "conv-tpl-1",
      });
      assert.equal(receipt.status, "dispatched");
      assert.ok(receipt.swarm_id);
      const swarmId = receipt.swarm_id!;
      const [authorName, reviewerName] = receipt.workers as [string, string];
      assert.ok(db.getAppKv<string>(swarmSchedulePointerKey(swarmId)));

      await waitForCondition(() => db.listLatestDeliverableReviews(swarmId)[0]?.tag === "review_pass", 20000);
      assert.equal(authorPrompts.length, 2);
      assert.equal(reviewerPrompts.length, 2);
      for (const prompt of [...authorPrompts, ...reviewerPrompts]) {
        assert.match(prompt, /Acceptance Criteria:\n1\. Export v = 3\n2\. Worktree stays clean/);
      }

      const fullSnap = await engine.getDashboardSnapshot(swarmId);
      const modelSnap = await engine.getModelSnapshot(swarmId);
      assert.equal(fullSnap.team_task?.stage, "reviewed");
      assert.equal(fullSnap.team_task?.reason, "review_passed");
      assert.equal(fullSnap.team_task?.next_actor, "user");
      assert.match(fullSnap.team_task?.evidence?.sha ?? "", /^[a-f0-9]{40}$/);
      assert.deepEqual(modelSnap.team_task, fullSnap.team_task);
      assert.equal("blackboard_messages" in modelSnap, false);
      assert.equal("deliverables" in modelSnap, false);

      // attachSessionToTeam appends team_task summary for the selected template wave.
      const team = fullSnap.team!;
      const attached = await engine.attachSessionToTeam({
        team_id: team.id,
        swarm_id: swarmId,
        conversation_id: "conv-tpl-2",
        repo_root: repoRoot,
      });
      assert.match(attached.handoff_context, /\[团队任务状态\]/);
      assert.match(attached.handoff_context, /reviewed_change/);
      assert.match(attached.handoff_context, /review_passed/);
      assert.match(attached.handoff_context, /Export v = 3/);

      // Non-template wave must not project team_task or append [团队任务状态].
      const plainSwarm = await engine.createSwarm({ title: "Plain wave", repo_root: repoRoot, team_id: team.id });
      assert.equal((await engine.getModelSnapshot(plainSwarm.id)).team_task, null);
      const plainAttached = await engine.attachSessionToTeam({
        team_id: team.id,
        swarm_id: plainSwarm.id,
        conversation_id: "conv-tpl-2",
        repo_root: repoRoot,
      });
      assert.doesNotMatch(plainAttached.handoff_context, /\[团队任务状态\]/);

      // Simulate restart recovery with uncertain pending write turn -> persisted recovery record -> resolved by coordinator [brief].
      const authorWorker = db.getWorker(swarmId, authorName)!;
      db.enqueuePendingDispatch(swarmId, authorName, 99);
      db.claimPendingDispatch(swarmId, authorName, "dead-inst");
      db.db
        .prepare("UPDATE pending_dispatches SET status = 'uncertain' WHERE swarm_id = ? AND worker_name = ?")
        .run(swarmId, authorName);
      await (engine as unknown as {
        resumePendingDispatches: (p: unknown[], u: unknown[]) => Promise<void>;
      }).resumePendingDispatches([], [db.getPendingDispatch(swarmId, authorName)!]);
      const rec = db.getAppKv<TeamTaskRecoveryRecord>(teamTaskRecoveryKey(swarmId, authorName));
      assert.ok(rec);
      assert.equal(rec.trigger_seq, 99);
      assert.ok(rec.recovery_seq && rec.recovery_seq > 0);
      assert.equal(rec.resolved_seq, null);
      assert.equal((await engine.getModelSnapshot(swarmId)).team_task?.reason, "write_outcome_unknown");

      // suppressWake: true coordinator brief must NOT resolve uncertain write recovery.
      await engine.postMessage({
        swarm_id: swarmId,
        sender: "coordinator",
        tag: "brief",
        text: `@${authorName} check status without wake`,
        suppressWake: true,
      });
      const stillUnresolved = db.getAppKv<TeamTaskRecoveryRecord>(teamTaskRecoveryKey(swarmId, authorName));
      assert.equal(stillUnresolved?.resolved_seq, null);
      assert.equal((await engine.getModelSnapshot(swarmId)).team_task?.reason, "write_outcome_unknown");

      // Subsequent non-template read schedule must NOT overwrite template ownership or hide team_task.
      const readReceipt = await engine.dispatchStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({
          task: "read",
          brief: "Inspect latest build state",
          request_id: "tpl-followup-read-1",
        }),
        { swarmId, repoRoot },
      );
      assert.equal(readReceipt.status, "dispatched");
      assert.ok(db.getAppKv<string>(swarmTemplateScheduleKey(swarmId)));
      assert.equal(engine.getSwarmScheduleReceipt(swarmId)?.receipt.template, "reviewed_change");
      assert.equal((await engine.getModelSnapshot(swarmId)).team_task?.template, "reviewed_change");

      // Non-suppressed coordinator [brief] resolves uncertain write recovery.
      const resolvedBrief = await engine.postMessage({
        swarm_id: swarmId,
        sender: "coordinator",
        tag: "brief",
        text: `@${authorName} continue after checking workspace`,
      });
      const resolvedRec = db.getAppKv<TeamTaskRecoveryRecord>(teamTaskRecoveryKey(swarmId, authorName));
      assert.ok(resolvedRec?.resolved_seq && resolvedRec.resolved_seq > 0);
      await waitForCondition(
        () =>
          db.getLatestWorkerTurn(swarmId, authorName)?.trigger_seq === resolvedBrief.message.seq &&
          db.getLatestWorkerTurn(swarmId, authorName)?.status === "completed" &&
          db.getWorker(swarmId, authorName)?.state === "waiting",
      );

      // Missing worktree directory -> git_unverified & three-state dirty: null with dirty_verified: false.
      fs.rmSync(authorWorker.workspace_path, { recursive: true, force: true });
      const unverifiedSnap = await engine.getDashboardSnapshot(swarmId);
      assert.equal(unverifiedSnap.deliverables?.[authorName]?.git_unverified, true);
      assert.equal(unverifiedSnap.deliverables?.[authorName]?.dirty_verified, false);
      assert.equal(unverifiedSnap.deliverables?.[authorName]?.dirty, null);
      assert.equal(unverifiedSnap.team_task?.stage, "needs_attention");
      assert.equal(unverifiedSnap.team_task?.reason, "git_unverified");

      // Failing preparation still writes swarm_schedule pointer so failed wave can project preparation_failed.
      const failPrepSwarm = await engine.createSwarm({ title: "Fail prep pointer", repo_root: repoRoot });
      db.setCompanyCooldown("fixture-grok", Date.now() + 60_000);
      const failedReceipt = await engine.dispatchStaffSchedule({
        ...req,
        request_id: "tpl-fail-prep",
      }, { swarmId: failPrepSwarm.id, repoRoot });
      assert.equal(failedReceipt.status, "failed");
      assert.equal(db.getWorker(swarmId, reviewerName)?.role, "verifier");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("handles concurrent recovery CAS, discard recovery resolution, stale instance liveness, concurrency wait queuing, replacement verifier fails, and base_branch error", async () => {
    const repoRoot = await initRepo();
    const { db, engine } = makeEngine({
      backends: Object.fromEntries(
        ["agy", "claude-code", "cursor", "opencode", "qoder", "trae", "codebuddy"].map((id) => [id, { enabled: false }]),
      ),
    });
    try {
      setupReviewedRoster(db);
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      const calibrator = createCommitCalibrationExecutor();
      let authorGateResolve: (() => void) | null = null;
      installFakeAdapter(engine, "codex", {
        binaryPath: fakeCli,
        sessionId: calibrator.sessionId,
        toolCallsCount: 4,
        actualModel: "gpt-6.2-sol",
        execute: async (input) => {
          if (/\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)) return calibrator.execute(input);
          if (authorGateResolve) {
            await new Promise<void>((resolve) => {
              const prev = authorGateResolve;
              authorGateResolve = () => {
                prev?.();
                resolve();
              };
            });
          }
          return "[blocked] holding before commit";
        },
      });
      installFakeAdapter(engine, "grok", {
        actualModel: "grok-4.7",
        execute: async () => "[blocked] skipped",
      });
      await engine.refreshBackends();
      const calibrationSwarm = await engine.createSwarm({ title: "Recovery edge calibration", repo_root: repoRoot });
      await qualifyTestAuthorCommit(engine, { swarmId: calibrationSwarm.id, staffId: "senior-writer", workspaceMode: "branch" });

      const receipt = await engine.dispatchStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({
          task: "write",
          brief: "Hold author",
          request_id: "tpl-edge-1",
          template: "reviewed_change",
          acceptance: ["Edge cases hold"],
          workspace_mode: "branch",
        }),
        { repoRoot, title: "Stage 1 edge checks" },
      );
      assert.equal(receipt.status, "dispatched", JSON.stringify(receipt));
      const swarmId = receipt.swarm_id!;
      const [authorName] = receipt.workers as [string, string];
      await waitForCondition(
        () =>
          db.listWorkerTurns(swarmId, authorName).length >= 1 &&
          db.getLatestWorkerTurn(swarmId, authorName)?.status === "completed" &&
          db.getWorker(swarmId, authorName)?.state === "waiting" &&
          !db.getPendingDispatch(swarmId, authorName),
      ).catch(async () => assert.fail(JSON.stringify({ receipt, author: db.getWorker(swarmId, authorName), turns: db.listWorkerTurns(swarmId, authorName), board: db.readBoardTail(swarmId, 10), task: (await engine.getModelSnapshot(swarmId)).team_task })));

      // 1. Concurrency-wait queue occupancy (runningWorkers without working state/running turn) stays assigned/author_queued.
      const internalEngine = engine as unknown as {
        runningWorkers: Set<string>;
        workerKey: (s: string, w: string) => string;
      };
      const wKey = internalEngine.workerKey(swarmId, authorName);
      internalEngine.runningWorkers.add(wKey);
      db.enqueuePendingDispatch(swarmId, authorName, 80);
      db.claimPendingDispatch(swarmId, authorName, db.listInstances()[0]!.instance_id);
      const queuedSnap = await engine.getModelSnapshot(swarmId);
      assert.equal(queuedSnap.team_task?.stage, "assigned");
      assert.equal(queuedSnap.team_task?.reason, "author_queued");
      internalEngine.runningWorkers.delete(wKey);
      db.clearPendingDispatch(swarmId, authorName);

      // 2. Concurrent coordinator [brief] during resumePendingDispatches must NOT be cleared or un-resolved.
      const preUncertainMsg = db.postBoardMessage({
        swarm_id: swarmId,
        sender: "coordinator",
        channel: "main",
        tag: "brief",
        text: `@${authorName} prior uncertain run`,
        suppress_wake: true,
      }).message;
      db.enqueuePendingDispatch(swarmId, authorName, preUncertainMsg.seq);
      db.claimPendingDispatch(swarmId, authorName, "dead-inst");
      db.db
        .prepare("UPDATE pending_dispatches SET status = 'uncertain' WHERE swarm_id = ? AND worker_name = ?")
        .run(swarmId, authorName);
      const origPostMessage = engine.postMessage.bind(engine);
      let recoveryPostEntered!: () => void;
      const recoveryPostEnteredPromise = new Promise<void>((r) => {
        recoveryPostEntered = r;
      });
      let releaseRecoveryPost!: () => void;
      const releaseRecoveryPostPromise = new Promise<void>((r) => {
        releaseRecoveryPost = r;
      });
      let interceptedSystemRecovery = false;
      engine.postMessage = (async (input: Parameters<typeof origPostMessage>[0]) => {
        if (!interceptedSystemRecovery && input.sender === "system" && input.text.includes("[recovery]")) {
          interceptedSystemRecovery = true;
          recoveryPostEntered();
          await releaseRecoveryPostPromise;
        }
        return await origPostMessage(input);
      }) as typeof engine.postMessage;

      const resumePromise = (engine as unknown as {
        resumePendingDispatches: (p: unknown[], u: unknown[]) => Promise<void>;
      }).resumePendingDispatches([], [db.getPendingDispatch(swarmId, authorName)!]);
      await recoveryPostEnteredPromise;

      // Another coordinator brief resolves #99 and enqueues a newer dispatch while resume is in-flight.
      const freshBrief = await origPostMessage({
        swarm_id: swarmId,
        sender: "coordinator",
        tag: "brief",
        text: `@${authorName} run fresh task`,
      });
      releaseRecoveryPost();
      await resumePromise;
      engine.postMessage = origPostMessage;

      const recAfterRace = db.getAppKv<TeamTaskRecoveryRecord>(teamTaskRecoveryKey(swarmId, authorName));
      assert.equal(recAfterRace?.resolved_seq, freshBrief.message.seq);
      const pendingAfterRace = db.getPendingDispatch(swarmId, authorName);
      // Either still queued with fresh trigger_seq or already completed — never deleted while trigger_seq matched!
      if (pendingAfterRace) {
        assert.equal(pendingAfterRace.trigger_seq, freshBrief.message.seq);
      }
      await waitForCondition(
        () =>
          db.getLatestWorkerTurn(swarmId, authorName)?.trigger_seq === freshBrief.message.seq &&
          db.getLatestWorkerTurn(swarmId, authorName)?.status === "completed" &&
          db.getWorker(swarmId, authorName)?.state === "waiting" &&
          !db.getPendingDispatch(swarmId, authorName),
      );

      // 3. discardWorker resolves open team_task_recovery.
      db.setAppKv<TeamTaskRecoveryRecord>(teamTaskRecoveryKey(swarmId, authorName), {
        trigger_seq: 120,
        recovery_seq: 121,
        recorded_at: Date.now(),
        resolved_seq: null,
      });
      await engine.discardWorker(swarmId, authorName, "reset task");
      const recAfterDiscard = db.getAppKv<TeamTaskRecoveryRecord>(teamTaskRecoveryKey(swarmId, authorName));
      assert.equal(recAfterDiscard?.resolved_reason, "worker_discarded");
      assert.ok(recAfterDiscard?.resolved_seq != null);

      // 4. Stale instance heartbeat -> preparation_interrupted even when row exists in server_instances.
      const prepSwarm = await engine.createSwarm({ title: "Stale prep", repo_root: repoRoot });
      const prepReq = STAFF_SCHEDULE_SCHEMA.parse({
        task: "write",
        brief: "Stale prep check",
        request_id: "tpl-stale-prep",
        template: "reviewed_change",
        acceptance: ["A"],
      });
      const prepKey = staffScheduleKey(repoRoot, "tpl-stale-prep");
      db.registerInstance("inst-stale", process.pid);
      db.db
        .prepare("UPDATE server_instances SET heartbeat_at = ? WHERE instance_id = ?")
        .run(Date.now() - 120_000, "inst-stale");
      db.setAppKv<StaffScheduleReceipt>(prepKey, {
        status: "preparing",
        fingerprint: staffScheduleFingerprint(prepReq),
        swarm_id: prepSwarm.id,
        plan: receipt.plan,
        workers: [],
        owner_instance_id: "inst-stale",
        template: "reviewed_change",
        acceptance: ["A"],
      });
      db.setAppKv(swarmTemplateScheduleKey(prepSwarm.id), prepKey);
      const prepSnap = await engine.getModelSnapshot(prepSwarm.id);
      assert.equal(prepSnap.team_task?.stage, "needs_attention");
      assert.equal(prepSnap.team_task?.reason, "preparation_interrupted");

      // Also verify interrupted=true on failed receipt projects preparation_interrupted.
      db.setAppKv<StaffScheduleReceipt>(prepKey, {
        ...(db.getAppKv<StaffScheduleReceipt>(prepKey)!),
        status: "failed",
        interrupted: true,
        error: "interrupted",
      });
      assert.equal((await engine.getModelSnapshot(prepSwarm.id)).team_task?.reason, "preparation_interrupted");

      // 5. Invalid base_branch triggers git_unverified via tri-state checkRepoContainsHead.
      const authorWorker = db.getWorker(swarmId, authorName)!;
      await runGit(authorWorker.workspace_path, ["checkout", "-B", authorWorker.worktree_branch!]);
      fs.writeFileSync(path.join(authorWorker.workspace_path, "edge.ts"), "export const e = 1;\n", "utf8");
      await runGit(authorWorker.workspace_path, ["add", "edge.ts"]);
      await runGit(authorWorker.workspace_path, ["commit", "-m", "edge commit"]);
      db.db.prepare("UPDATE swarms SET base_branch = ? WHERE id = ?").run("refs/heads/nonexistent-branch", swarmId);
      const brokenBaseSnap = await engine.getModelSnapshot(swarmId);
      assert.equal(brokenBaseSnap.team_task?.stage, "needs_attention");
      assert.equal(brokenBaseSnap.team_task?.reason, "git_unverified");

      // 6. Replacement verifier accumulating 5 consecutive applied fails hits review_retry_limit.
      db.db.prepare("UPDATE swarms SET base_branch = ? WHERE id = ?").run("main", swarmId);
      const edgeHead = (await runGit(authorWorker.workspace_path, ["rev-parse", "HEAD"])).stdout.trim();
      const baseOid = (await runGit(repoRoot, ["rev-parse", "main"])).stdout.trim();
      const submitMsg = db.postBoardMessage({
        swarm_id: swarmId,
        sender: authorName,
        channel: "main",
        tag: "done",
        text: `[done] committed ${edgeHead}`,
        suppress_wake: true,
      }).message;
      const subDeliv = db.submitDeliverableRevision({
        worker_id: authorWorker.id,
        swarm_id: swarmId,
        source_oid: edgeHead,
        start_oid: baseOid,
        target_ref: "main",
        submit_seq: submitMsg.seq,
        reason: "worker_done",
      });
      const replVerifier = (await engine.addWorker({
        swarm_id: swarmId,
        name: "verifier-repl",
        backend: "grok",
        company_id: "fixture-grok",
        role: "verifier",
        workspace_mode: "inherit",
        review_of: authorName,
        brief: "Replacement independent review",
      })).worker;
      for (let roundIdx = 1; roundIdx <= 5; roundIdx += 1) {
        const asg = db.openWorkerAssignment({
          swarm_id: swarmId,
          worker_id: replVerifier.id,
          target_deliverable_id: subDeliv.id,
          trigger_seq: submitMsg.seq,
        });
        const t = db.createTurn({
          swarm_id: swarmId,
          worker_name: replVerifier.name,
          backend: replVerifier.backend,
          trigger_seq: submitMsg.seq,
          mode: "readonly",
          assignment_id: asg.id,
          prompt_preview: "review",
        });
        const failMsg = db.postBoardMessage({
          swarm_id: swarmId,
          sender: replVerifier.name,
          channel: "main",
          tag: "review_fail",
          text: `[review_fail] fail #${roundIdx} commit: ${edgeHead}`,
          turn_id: t.id,
        }).message;
        db.completeTurn(t.id, {
          status: "completed",
          error_kind: "none",
          duration_ms: 10,
          tool_calls_count: 0,
          output_text: failMsg.text,
        });
        db.recordDeliveryReview({
          swarm_id: swarmId,
          deliverable_id: subDeliv.id,
          reviewer_worker_id: replVerifier.id,
          reviewed_oid: edgeHead,
          review_epoch: subDeliv.review_epoch,
          decision: "fail",
          board_seq: failMsg.seq,
          turn_id: t.id,
          assignment_id: asg.id,
          verification_json: JSON.stringify({
            backend_id: replVerifier.backend,
            turn_id: t.id,
            strict_readonly: true,
            board_seq: failMsg.seq,
          }),
          forceAppliedToState: true,
        });
        db.completeWorkerAssignment({
          assignment_id: asg.id,
          state: "completed",
          result_kind: "review_fail",
          result_seq: failMsg.seq,
          result_turn_id: t.id,
        });
      }
      const retryLimitSnap = await engine.getModelSnapshot(swarmId);
      assert.equal(retryLimitSnap.team_task?.stage, "needs_attention");
      assert.equal(retryLimitSnap.team_task?.reason, "review_retry_limit");

      // P1 #4: Coordinator [brief] only to another verifier (original reviewer) must NOT erase replVerifier's 5-round fuse.
      const origReviewerName = receipt.workers[1]!;
      await engine.postMessage({
        swarm_id: swarmId,
        sender: "coordinator",
        tag: "brief",
        text: `@${origReviewerName} unrelated notice`,
        suppressWake: true,
      });
      assert.equal((await engine.getModelSnapshot(swarmId)).team_task?.reason, "review_retry_limit");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("enforces Round 2 regressions: pre-postMessage recovery race, per-verifier 3+2 non-fuse, dead working owner, retired pass reviewer with live replacement, merged missing-worktree dirty:null, and real prep failures", async () => {
    const repoRoot = await initRepo();
    const { configPath, db, engine } = makeEngine({
      backends: Object.fromEntries(
        ["agy", "claude-code", "cursor", "opencode", "qoder", "trae", "codebuddy"].map((id) => [id, { enabled: false }]),
      ),
    });
    let engine2: PolySwarmEngine | null = null;
    try {
      setupReviewedRoster(db);
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      const calibrator = createCommitCalibrationExecutor();
      let commitCount = 0;
      installFakeAdapter(engine, "codex", {
        binaryPath: fakeCli,
        sessionId: calibrator.sessionId,
        toolCallsCount: 4,
        actualModel: "gpt-6.2-sol",
        execute: async (input) => {
          if (/\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)) return calibrator.execute(input);
          commitCount += 1;
          fs.writeFileSync(path.join(input.cwd, "app.ts"), `export const v = ${99 + commitCount};\n`, "utf8");
          await runTestGitAddCommit(input, "app.ts", `v${99 + commitCount}`, `author-v${99 + commitCount}`);
          return "[done] ready";
        },
      });
      installFakeAdapter(engine, "grok", {
        actualModel: "grok-4.7",
        execute: async (input) => {
          const sha = input.prompt.match(/Review the submitted Git object: ([a-f0-9]{40})\./)?.[1] ?? "";
          return `[review_pass] ok commit: ${sha}`;
        },
      });
      await engine.refreshBackends();
      const calibrationSwarm = await engine.createSwarm({ title: "Round 2 calibration", repo_root: repoRoot });
      await qualifyTestAuthorCommit(engine, { swarmId: calibrationSwarm.id, staffId: "senior-writer", workspaceMode: "branch" });

      const req = STAFF_SCHEDULE_SCHEMA.parse({
        task: "write",
        brief: "Implement v99",
        request_id: "r2-edge-1",
        template: "reviewed_change",
        acceptance: ["v99 passes"],
        workspace_mode: "branch",
      });
      const receipt = await engine.dispatchStaffSchedule(req, { repoRoot, title: "Round 2 regressions" });
      assert.equal(receipt.status, "dispatched");
      const swarmId = receipt.swarm_id!;
      const [authorName, reviewerName] = receipt.workers as [string, string];
      await waitForCondition(() => db.listLatestDeliverableReviews(swarmId)[0]?.tag === "review_pass");

      // P1 #3: Concurrent #6 brief resolves #4 BEFORE resumePendingDispatches runs -> resolved_seq must NEVER revert to null.
      const merged = await engine.mergeWorker(swarmId, authorName);
      assert.equal(merged.ok, true, merged.message);
      const authorWorker = db.getWorker(swarmId, authorName)!;

      const seeded4 = db.postBoardMessage({
        swarm_id: swarmId,
        sender: "coordinator",
        channel: "main",
        tag: "brief",
        text: `@${authorName} old #4`,
        suppress_wake: true,
      }).message;
      db.enqueuePendingDispatch(swarmId, authorName, seeded4.seq);
      db.claimPendingDispatch(swarmId, authorName, "dead-inst");
      db.db
        .prepare("UPDATE pending_dispatches SET status = 'uncertain' WHERE swarm_id = ? AND worker_name = ?")
        .run(swarmId, authorName);
      const staleSnapshotRow = db.getPendingDispatch(swarmId, authorName)!;
      // Another instance resolves #4 with #6 before resumePendingDispatches executes its initial transaction.
      const brief6 = await engine.postMessage({
        swarm_id: swarmId,
        sender: "coordinator",
        tag: "brief",
        text: `@${authorName} new #6`,
      });
      await (engine as unknown as {
        resumePendingDispatches: (p: unknown[], u: unknown[]) => Promise<void>;
      }).resumePendingDispatches([], [staleSnapshotRow]);
      const recResolved = db.getAppKv<TeamTaskRecoveryRecord>(teamTaskRecoveryKey(swarmId, authorName));
      assert.equal(recResolved?.resolved_seq, brief6.message.seq);
      await waitForCondition(
        () =>
          db.getLatestWorkerTurn(swarmId, authorName)?.trigger_seq === brief6.message.seq &&
          db.getLatestWorkerTurn(swarmId, authorName)?.status === "completed" &&
          db.getWorker(swarmId, authorName)?.state === "waiting",
      );

      // P1 #6: Merge and then delete worktree -> merged deliverables summary has dirty: null & dirty_verified: false while keeping merged_count >= 1.
      fs.rmSync(authorWorker.workspace_path, { recursive: true, force: true });
      const mergedMissingSnap = await engine.getDashboardSnapshot(swarmId);
      assert.equal(mergedMissingSnap.deliverables?.[authorName]?.dirty, null);
      assert.equal(mergedMissingSnap.deliverables?.[authorName]?.dirty_verified, false);
      assert.equal(mergedMissingSnap.deliverables?.[authorName]?.git_unverified, true);
      assert.ok((mergedMissingSnap.deliverables?.[authorName]?.merged_count ?? 0) >= 1);

      // P1 #5 (part A): Dead instance leaves author.state = 'working' -> stage must NOT project implementing.
      const testSwarm2 = await engine.createSwarm({ title: "Stage 1 P1-4/5", repo_root: repoRoot });
      const key2 = staffScheduleKey(repoRoot, "r2-p145");
      db.setAppKv<StaffScheduleReceipt>(key2, {
        status: "dispatched",
        fingerprint: staffScheduleFingerprint(req),
        swarm_id: testSwarm2.id,
        plan: receipt.plan,
        workers: ["auth-2", "rev-a"],
        owner_instance_id: db.listInstances()[0]!.instance_id,
        template: "reviewed_change",
        acceptance: ["ok"],
      });
      db.setAppKv(swarmTemplateScheduleKey(testSwarm2.id), key2);
      const auth2 = (await engine.addWorker({
        swarm_id: testSwarm2.id,
        name: "auth-2",
        backend: "codex",
        company_id: "fixture-codex",
        role: "author",
        workspace_mode: "share",
        brief: "write",
      })).worker;
      const revA = (await engine.addWorker({
        swarm_id: testSwarm2.id,
        name: "rev-a",
        backend: "grok",
        company_id: "fixture-grok",
        role: "verifier",
        workspace_mode: "inherit",
        review_of: "auth-2",
        brief: "review A",
      })).worker;
      const revB = (await engine.addWorker({
        swarm_id: testSwarm2.id,
        name: "rev-b",
        backend: "grok",
        company_id: "fixture-grok",
        role: "verifier",
        workspace_mode: "inherit",
        review_of: "auth-2",
        brief: "review B",
      })).worker;

      await waitForCondition(
        () =>
          db.listWorkerTurns(testSwarm2.id, auth2.name).length >= 1 &&
          db.getLatestWorkerTurn(testSwarm2.id, auth2.name)?.status === "completed" &&
          db.getWorker(testSwarm2.id, auth2.name)?.state === "waiting" &&
          !db.getPendingDispatch(testSwarm2.id, auth2.name),
      );
      db.updateWorkerState(testSwarm2.id, auth2.name, "working", null, "dead-owner-inst");
      const deadWorkingSnap = await engine.getModelSnapshot(testSwarm2.id);
      assert.notEqual(deadWorkingSnap.team_task?.stage, "implementing");
      db.updateWorkerState(testSwarm2.id, auth2.name, "waiting", null, null);

      // P1 #4 (part A): Verifier A gives 3 applied fails + Verifier B gives 2 applied fails -> NOT review_retry_limit!
      await runGit(auth2.workspace_path, ["checkout", "-B", auth2.worktree_branch!]);
      fs.writeFileSync(path.join(auth2.workspace_path, "f.ts"), "export const x = 1;\n", "utf8");
      await runGit(auth2.workspace_path, ["add", "f.ts"]);
      await runGit(auth2.workspace_path, ["commit", "-m", "commit x"]);
      const headX = (await runGit(auth2.workspace_path, ["rev-parse", "HEAD"])).stdout.trim();
      const baseX = (await runGit(repoRoot, ["rev-parse", "main"])).stdout.trim();
      const subMsgX = db.postBoardMessage({
        swarm_id: testSwarm2.id,
        sender: auth2.name,
        channel: "main",
        tag: "done",
        text: `[done] ${headX}`,
        suppress_wake: true,
      }).message;
      const delivX = db.submitDeliverableRevision({
        worker_id: auth2.id,
        swarm_id: testSwarm2.id,
        source_oid: headX,
        start_oid: baseX,
        target_ref: "main",
        submit_seq: subMsgX.seq,
        reason: "worker_done",
      });
      const recordFail = (rev: WorkerRecord, idx: number) => {
        const asg = db.openWorkerAssignment({
          swarm_id: testSwarm2.id,
          worker_id: rev.id,
          target_deliverable_id: delivX.id,
          trigger_seq: subMsgX.seq,
        });
        const t = db.createTurn({
          swarm_id: testSwarm2.id,
          worker_name: rev.name,
          backend: rev.backend,
          trigger_seq: subMsgX.seq,
          mode: "readonly",
          assignment_id: asg.id,
          prompt_preview: "fail",
        });
        const m = db.postBoardMessage({
          swarm_id: testSwarm2.id,
          sender: rev.name,
          channel: "main",
          tag: "review_fail",
          text: `[review_fail] #${idx} commit: ${headX}`,
          turn_id: t.id,
        }).message;
        db.completeTurn(t.id, { status: "completed", error_kind: "none", duration_ms: 5, tool_calls_count: 0, output_text: m.text });
        db.recordDeliveryReview({
          swarm_id: testSwarm2.id,
          deliverable_id: delivX.id,
          reviewer_worker_id: rev.id,
          reviewed_oid: headX,
          review_epoch: delivX.review_epoch,
          decision: "fail",
          board_seq: m.seq,
          turn_id: t.id,
          assignment_id: asg.id,
          verification_json: JSON.stringify({ backend_id: rev.backend, turn_id: t.id, strict_readonly: true, board_seq: m.seq }),
          forceAppliedToState: true,
        });
        db.completeWorkerAssignment({ assignment_id: asg.id, state: "completed", result_kind: "review_fail", result_seq: m.seq, result_turn_id: t.id });
      };
      recordFail(revA, 1);
      recordFail(revA, 2);
      recordFail(revA, 3);
      recordFail(revB, 1);
      recordFail(revB, 2);
      const splitFailSnap = await engine.getModelSnapshot(testSwarm2.id);
      assert.notEqual(splitFailSnap.team_task?.reason, "review_retry_limit");

      // P1 #5 (part B): Retired historical pass reviewer while replacement revB is actively running review -> stage === 'reviewing', NOT 'seat_unavailable'.
      const passAsg = db.openWorkerAssignment({
        swarm_id: testSwarm2.id,
        worker_id: revA.id,
        target_deliverable_id: delivX.id,
        trigger_seq: subMsgX.seq,
      });
      const passTurn = db.createTurn({
        swarm_id: testSwarm2.id,
        worker_name: revA.name,
        backend: revA.backend,
        trigger_seq: subMsgX.seq,
        mode: "readonly",
        assignment_id: passAsg.id,
        prompt_preview: "pass",
      });
      const passMsg = db.postBoardMessage({
        swarm_id: testSwarm2.id,
        sender: revA.name,
        channel: "main",
        tag: "review_pass",
        text: `[review_pass] commit: ${headX}`,
        turn_id: passTurn.id,
      }).message;
      db.completeTurn(passTurn.id, { status: "completed", error_kind: "none", duration_ms: 5, tool_calls_count: 0, output_text: passMsg.text });
      db.recordDeliveryReview({
        swarm_id: testSwarm2.id,
        deliverable_id: delivX.id,
        reviewer_worker_id: revA.id,
        reviewed_oid: headX,
        review_epoch: delivX.review_epoch,
        decision: "pass",
        board_seq: passMsg.seq,
        turn_id: passTurn.id,
        assignment_id: passAsg.id,
        verification_json: JSON.stringify({ backend_id: revA.backend, turn_id: passTurn.id, strict_readonly: true, board_seq: passMsg.seq }),
        forceAppliedToState: true,
      });
      db.completeWorkerAssignment({ assignment_id: passAsg.id, state: "completed", result_kind: "review_pass", result_seq: passMsg.seq, result_turn_id: passTurn.id });
      db.setSeatLifecycle({ worker_id: revA.id, swarm_id: testSwarm2.id, seat_state: "retired", required_result: false, reason: "retired", actor: "test" });

      const replAsg = db.openWorkerAssignment({
        swarm_id: testSwarm2.id,
        worker_id: revB.id,
        target_deliverable_id: delivX.id,
        trigger_seq: passMsg.seq + 1,
      });
      const replTurn = db.createTurn({
        swarm_id: testSwarm2.id,
        worker_name: revB.name,
        backend: revB.backend,
        trigger_seq: passMsg.seq + 1,
        mode: "readonly",
        assignment_id: replAsg.id,
        prompt_preview: "re-review",
        owner_instance_id: db.listInstances()[0]!.instance_id,
      });
      db.setAppKv(`review_slot:${testSwarm2.id}:${auth2.name}`, {
        version: 1,
        swarm_id: testSwarm2.id,
        author_id: auth2.id,
        author_name: auth2.name,
        active_intent: {
          intent_id: "intent-repl-live",
          swarm_id: testSwarm2.id,
          author_id: auth2.id,
          author_name: auth2.name,
          reviewer_id: revB.id,
          reviewer_name: revB.name,
          deliverable_id: delivX.id,
          source_oid: headX,
          start_oid: baseX,
          review_epoch: delivX.review_epoch,
          trigger_seq: passMsg.seq + 1,
          mode: "explicit",
          status: "running",
          assignment_id: replAsg.id,
          turn_id: replTurn.id,
          created_at: Date.now(),
          updated_at: Date.now(),
        },
        pending_target: null,
        updated_at: Date.now(),
      });
      const retiredWithLiveReplSnap = await engine.getModelSnapshot(testSwarm2.id);
      assert.equal(retiredWithLiveReplSnap.team_task?.stage, "reviewing");
      assert.equal(retiredWithLiveReplSnap.team_task?.reason, "review_running");

      // Suggestion: real addWorker failure AFTER createSwarm preserves swarmTemplateScheduleKey & preparation_failed; restart constructor marks interrupted: true.
      const origAddWorker = engine.addWorker.bind(engine);
      engine.addWorker = (async () => {
        throw new Error("simulated addWorker failure after swarm created");
      }) as typeof engine.addWorker;
      const realFailReceipt = await engine.dispatchStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({
          task: "write",
          brief: "Real prep fail",
          request_id: "r2-real-prep-fail",
          template: "reviewed_change",
          acceptance: ["Prep fail persists"],
          workspace_mode: "branch",
        }),
        { repoRoot, title: "Real prep fail" },
      );
      engine.addWorker = origAddWorker;
      assert.equal(realFailReceipt.status, "failed");
      assert.ok(realFailReceipt.swarm_id);
      assert.ok(db.getAppKv<string>(swarmTemplateScheduleKey(realFailReceipt.swarm_id!)));
      assert.equal((await engine.getModelSnapshot(realFailReceipt.swarm_id!)).team_task?.reason, "preparation_failed");

      // Seed preparing receipt owned by dead instance and boot a new PolySwarmEngine -> preparation_interrupted.
      const restartSwarm = await engine.createSwarm({ title: "Restart prep interrupt", repo_root: repoRoot });
      const restartKey = staffScheduleKey(repoRoot, "r2-restart-prep-int");
      db.setAppKv<StaffScheduleReceipt>(restartKey, {
        status: "preparing",
        fingerprint: staffScheduleFingerprint(req),
        swarm_id: restartSwarm.id,
        plan: receipt.plan,
        workers: [],
        owner_instance_id: "dead-instance-on-boot",
        template: "reviewed_change",
        acceptance: ["Recovered"],
      });
      db.setAppKv(swarmTemplateScheduleKey(restartSwarm.id), restartKey);
      engine.shutdown();
      const cfg2 = loadPolySwarmConfig(configPath);
      engine2 = new PolySwarmEngine({ db, config: cfg2 });
      const settledRestartReceipt = db.getAppKv<StaffScheduleReceipt>(restartKey);
      assert.equal(settledRestartReceipt?.status, "failed");
      assert.equal(settledRestartReceipt?.interrupted, true);
      assert.equal((await engine2.getModelSnapshot(restartSwarm.id)).team_task?.reason, "preparation_interrupted");
      void reviewerName;
    } finally {
      engine2?.shutdown();
      engine.shutdown();
      db.close();
    }
  });

  it("preserves uncertain write recovery record before any non-brief [update] wake overwrites pending_dispatches", async () => {
    const repoRoot = await initRepo();
    const { db, engine } = makeEngine({
      backends: Object.fromEntries(
        ["agy", "claude-code", "cursor", "opencode", "qoder", "trae", "codebuddy"].map((id) => [id, { enabled: false }]),
      ),
    });
    try {
      setupReviewedRoster(db);
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      const calibrator = createCommitCalibrationExecutor();
      installFakeAdapter(engine, "codex", {
        binaryPath: fakeCli,
        sessionId: calibrator.sessionId,
        toolCallsCount: 4,
        actualModel: "gpt-6.2-sol",
        execute: async (input) => /\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)
          ? calibrator.execute(input)
          : "[blocked] hold commit",
      });
      installFakeAdapter(engine, "grok", {
        actualModel: "grok-4.7",
        execute: async () => "[blocked] skip",
      });
      await engine.refreshBackends();
      const calibrationSwarm = await engine.createSwarm({ title: "Uncertain update calibration", repo_root: repoRoot });
      await qualifyTestAuthorCommit(engine, { swarmId: calibrationSwarm.id, staffId: "senior-writer", workspaceMode: "branch" });

      const receipt = await engine.dispatchStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({
          task: "write",
          brief: "Hold",
          request_id: "r3-uncertain-update",
          template: "reviewed_change",
          acceptance: ["Safe recovery"],
          workspace_mode: "branch",
        }),
        { repoRoot, title: "Uncertain overwrite via update" },
      );
      assert.equal(receipt.status, "dispatched", JSON.stringify(receipt));
      const swarmId = receipt.swarm_id!;
      const [authorName] = receipt.workers as [string, string];
      await waitForCondition(
        () =>
          db.getLatestWorkerTurn(swarmId, authorName)?.status === "completed" &&
          db.getWorker(swarmId, authorName)?.state === "waiting" &&
          !db.getPendingDispatch(swarmId, authorName),
      ).catch(async () => assert.fail(JSON.stringify({ receipt, author: db.getWorker(swarmId, authorName), turns: db.listWorkerTurns(swarmId, authorName), board: db.readBoardTail(swarmId, 10), task: (await engine.getModelSnapshot(swarmId)).team_task })));

      // Seed uncertain #77 BEFORE resumePendingDispatches writes team_task_recovery KV,
      // then overwrite it with an ordinary [update] @author message (not coordinator [brief]).
      const priorMsg = db.postBoardMessage({
        swarm_id: swarmId,
        sender: "coordinator",
        channel: "main",
        tag: "brief",
        text: `@${authorName} uncertain turn`,
        suppress_wake: true,
      }).message;
      db.enqueuePendingDispatch(swarmId, authorName, priorMsg.seq);
      db.claimPendingDispatch(swarmId, authorName, "dead-inst-r3");
      db.db
        .prepare("UPDATE pending_dispatches SET status = 'uncertain' WHERE swarm_id = ? AND worker_name = ?")
        .run(swarmId, authorName);

      // Prevent the subsequent update turn from starting write mode (cooldown company so pre-check fails fast or inspect mid-flight recovery record).
      db.setCompanyCooldown("fixture-codex", Date.now() + 60_000);
      const updateRes = await engine.postMessage({
        swarm_id: swarmId,
        sender: "system",
        tag: "update",
        text: `[update] @${authorName} background status update`,
      });
      assert.ok(updateRes.woken.includes(authorName));

      const savedRec = db.getAppKv<TeamTaskRecoveryRecord>(teamTaskRecoveryKey(swarmId, authorName));
      assert.equal(savedRec?.trigger_seq, priorMsg.seq);
      assert.equal(savedRec?.resolved_seq, null);
      await waitForCondition(
        () => db.getWorker(swarmId, authorName)?.state === "error" && !db.getPendingDispatch(swarmId, authorName),
      );

      const snap = await engine.getModelSnapshot(swarmId);
      assert.equal(snap.team_task?.stage, "needs_attention");
      assert.equal(snap.team_task?.reason, "write_outcome_unknown");
      assert.equal(snap.team_task?.evidence?.seq, priorMsg.seq);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("keeps write_outcome_unknown across ordinary [update] write turn and preserves uncertain recovery on cancelWorkerTurn", async () => {
    const repoRoot = await initRepo();
    const { db, engine } = makeEngine({
      backends: Object.fromEntries(
        ["agy", "claude-code", "cursor", "opencode", "qoder", "trae", "codebuddy"].map((id) => [id, { enabled: false }]),
      ),
    });
    try {
      setupReviewedRoster(db);
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      const calibrator = createCommitCalibrationExecutor();
      let authorCalls = 0;
      installFakeAdapter(engine, "codex", {
        binaryPath: fakeCli,
        sessionId: calibrator.sessionId,
        toolCallsCount: 4,
        actualModel: "gpt-6.2-sol",
        execute: async (input) => {
          if (/\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)) return calibrator.execute(input);
          authorCalls += 1;
          return "[update] still working";
        },
      });
      installFakeAdapter(engine, "grok", {
        actualModel: "grok-4.7",
        execute: async () => "[blocked] skip",
      });
      await engine.refreshBackends();
      const calibrationSwarm = await engine.createSwarm({ title: "Write outcome calibration", repo_root: repoRoot });
      await qualifyTestAuthorCommit(engine, { swarmId: calibrationSwarm.id, staffId: "senior-writer", workspaceMode: "branch" });

      const receipt = await engine.dispatchStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({
          task: "write",
          brief: "Hold",
          request_id: "r4-recovery-keep",
          template: "reviewed_change",
          acceptance: ["Safe recovery"],
          workspace_mode: "branch",
        }),
        { repoRoot, title: "Keep uncertain recovery across update and cancel" },
      );
      assert.equal(receipt.status, "dispatched", JSON.stringify(receipt));
      const swarmId = receipt.swarm_id!;
      const [authorName] = receipt.workers as [string, string];
      await waitForCondition(
        () =>
          authorCalls === 1 &&
          db.getWorker(swarmId, authorName)?.state === "waiting" &&
          !db.getPendingDispatch(swarmId, authorName),
      ).catch(async () => assert.fail(JSON.stringify({ receipt, calls: authorCalls, author: db.getWorker(swarmId, authorName), turns: db.listWorkerTurns(swarmId, authorName), board: db.readBoardTail(swarmId, 10), task: (await engine.getModelSnapshot(swarmId)).team_task })));

      // Part 1: Seed uncertain #1 and wake via ordinary [update] WITHOUT cooldown so the write turn runs.
      const priorMsg1 = db.postBoardMessage({
        swarm_id: swarmId,
        sender: "coordinator",
        channel: "main",
        tag: "brief",
        text: `@${authorName} uncertain turn 1`,
        suppress_wake: true,
      }).message;
      db.enqueuePendingDispatch(swarmId, authorName, priorMsg1.seq);
      db.claimPendingDispatch(swarmId, authorName, "dead-inst-r4-1");
      db.db
        .prepare("UPDATE pending_dispatches SET status = 'uncertain' WHERE swarm_id = ? AND worker_name = ?")
        .run(swarmId, authorName);

      const updateRes = await engine.postMessage({
        swarm_id: swarmId,
        sender: "system",
        tag: "update",
        text: `[update] @${authorName} background ping`,
      });
      assert.ok(updateRes.woken.includes(authorName));
      await waitForCondition(
        () =>
          authorCalls === 2 &&
          db.getWorker(swarmId, authorName)?.state === "waiting" &&
          !db.getPendingDispatch(swarmId, authorName),
      );

      const savedAfterUpdate = db.getAppKv<TeamTaskRecoveryRecord>(teamTaskRecoveryKey(swarmId, authorName));
      assert.equal(savedAfterUpdate?.trigger_seq, priorMsg1.seq);
      assert.equal(savedAfterUpdate?.resolved_seq, null);
      const snapAfterUpdate = await engine.getModelSnapshot(swarmId);
      assert.equal(snapAfterUpdate.team_task?.stage, "needs_attention");
      assert.equal(snapAfterUpdate.team_task?.reason, "write_outcome_unknown");

      // Part 2: Clear KV, seed uncertain #2 before resumePendingDispatches writes KV, then cancelWorkerTurn.
      db.deleteAppKv(teamTaskRecoveryKey(swarmId, authorName));
      const priorMsg2 = db.postBoardMessage({
        swarm_id: swarmId,
        sender: "coordinator",
        channel: "main",
        tag: "brief",
        text: `@${authorName} uncertain turn 2`,
        suppress_wake: true,
      }).message;
      db.enqueuePendingDispatch(swarmId, authorName, priorMsg2.seq);
      db.claimPendingDispatch(swarmId, authorName, "dead-inst-r4-2");
      db.db
        .prepare("UPDATE pending_dispatches SET status = 'uncertain' WHERE swarm_id = ? AND worker_name = ?")
        .run(swarmId, authorName);

      engine.cancelWorkerTurn(swarmId, authorName);

      assert.equal(db.getPendingDispatch(swarmId, authorName), null);
      const savedAfterCancel = db.getAppKv<TeamTaskRecoveryRecord>(teamTaskRecoveryKey(swarmId, authorName));
      assert.equal(savedAfterCancel?.trigger_seq, priorMsg2.seq);
      assert.equal(savedAfterCancel?.resolved_seq, null);
      const snapAfterCancel = await engine.getModelSnapshot(swarmId);
      assert.equal(snapAfterCancel.team_task?.stage, "needs_attention");
      assert.equal(snapAfterCancel.team_task?.reason, "write_outcome_unknown");
      assert.equal(snapAfterCancel.team_task?.evidence?.seq, priorMsg2.seq);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("blocks researcher from formal write review across planStaffSchedule and previewTeamFlow while preserving task=read and verifier", async () => {
    const { db, engine } = makeEngine({
      backends: Object.fromEntries(
        ["claude-code", "cursor", "opencode", "qoder", "trae", "codebuddy"].map((id) => [id, { enabled: false }]),
      ),
      requireIndependentReviewForMerge: false,
    });
    try {
      const repoRoot = await initRepo();
      let calibrator = createCommitCalibrationExecutor();
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      for (const backend of ["codex", "grok", "agy"] as const) {
        if (backend === "codex") {
          installFakeAdapter(engine, backend, {
            binaryPath: fakeCli,
            sessionId: calibrator.sessionId,
            toolCallsCount: 4,
            execute: async (input) => /\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)
              ? calibrator.execute(input)
              : "fixture output",
          });
        } else {
          installFakeAdapter(engine, backend);
        }
        db.upsertCompany({ id: `fixture-${backend}`, backend, name: backend });
      }
      await engine.refreshBackends();
      const baseRoster = [
        {
          id: "writer-codex",
          name: "writer-codex",
          backend: "codex" as const,
          company_id: "fixture-codex",
          model: "gpt-6.2-sol",
          effort: "high",
          role: "author" as const,
          capability: "author" as const,
        },
        {
          id: "researcher-grok",
          name: "researcher-grok",
          backend: "grok" as const,
          company_id: "fixture-grok",
          model: "grok-4.7",
          effort: "xhigh",
          role: "researcher" as const,
          capability: "research" as const,
        },
      ];
      db.setAppKv("staff_roster", baseRoster);
      const calibrationSwarm = await engine.createSwarm({ title: "Team Flow author calibration", repo_root: repoRoot });
      await qualifyTestAuthorCommit(engine, { swarmId: calibrationSwarm.id, staffId: "writer-codex", workspaceMode: "branch" });

      // Save Team Flow putting researcher-grok in review_slots[0]: preview and write schedule both reject it.
      engine.saveTeamFlowProfile({
        enabled: true,
        active_mode: "balanced",
        modes: {
          economy: { council_enabled: false, council_mode: "host_plus_one", council_pool: [], execute_slots: [], review_slots: [] },
          balanced: {
            council_enabled: false,
            council_mode: "host_plus_one",
            council_pool: [{ staff_id: "researcher-grok", backend: "grok", company_id: "fixture-grok", model: "grok-4.7", effort: "xhigh" }],
            execute_slots: [{ staff_id: "writer-codex", backend: "codex", company_id: "fixture-codex", model: "gpt-6.2-sol", effort: "high" }],
            review_slots: [{ staff_id: "researcher-grok", backend: "grok", company_id: "fixture-grok", model: "grok-4.7", effort: "xhigh" }],
          },
          rigorous: { council_enabled: false, council_mode: "host_plus_one", council_pool: [], execute_slots: [], review_slots: [] },
        },
        expected_revision: 0,
      });

      assert.equal(engine.previewTeamFlow("balanced").gate_ok, false);
      const blockedWrite = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Write fix", task: "write", strategy: "auto", risk: "normal", preview: true }),
        { repoRoot },
      );
      assert.equal(blockedWrite.effective_strategy, "balanced");
      assert.equal(blockedWrite.primary, null);
      assert.equal(blockedWrite.reviewer, null);
      assert.ok(blockedWrite.excluded.some((item) => item.staff_id === "researcher-grok"));

      // Ordinary research (task: "read") still schedules researcher-grok cleanly.
      const readPlan = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Inspect architecture", task: "read", strategy: "auto", risk: "normal", preview: true }),
        { repoRoot },
      );
      assert.equal(readPlan.primary?.staff_id, "researcher-grok");
      assert.equal(readPlan.reviewer, null);

      // Add legitimate cross-vendor verifier and reset Team Flow defaults: default review_slots picks verifier, not researcher.
      db.setAppKv("staff_roster", [
        ...baseRoster,
        {
          id: "verifier-agy",
          name: "verifier-agy",
          backend: "agy" as const,
          company_id: "fixture-agy",
          model: "gemini-4-pro",
          effort: null,
          role: "verifier" as const,
          capability: "verifier" as const,
        },
      ]);
      const resetFlow = engine.resetTeamFlowProfile(1);
      assert.deepEqual(
        resetFlow.modes.rigorous.review_slots.map((s) => s.staff_id),
        ["verifier-agy"],
      );
      assert.equal(engine.previewTeamFlow("balanced").gate_ok, true);

      const writePlan = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Write fix", task: "write", strategy: "auto", risk: "normal", preview: true }),
        { repoRoot },
      );
      assert.equal(writePlan.primary?.staff_id, "writer-codex");
      assert.equal(writePlan.reviewer?.staff_id, "verifier-agy");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("aligns previewTeamFlow, default review_slots, canvas snapshot, planStaffSchedule, actual dispatch, and read tasks across project and session verifier<->researcher overrides", async () => {
    const { db, engine } = makeEngine({
      backends: Object.fromEntries(
        ["claude-code", "cursor", "opencode", "qoder", "trae", "codebuddy"].map((id) => [id, { enabled: false }]),
      ),
      requireIndependentReviewForMerge: false,
    });
    try {
      const repoGlobal = await initRepo();
      const repoProject = await initRepo();
      const repoRevProject = await initRepo();
      const repoUnscoped = await initRepo();
      let calibrator = createCommitCalibrationExecutor();
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      for (const backend of ["codex", "grok"] as const) {
        if (backend === "codex") {
          installFakeAdapter(engine, backend, {
            binaryPath: fakeCli,
            sessionId: calibrator.sessionId,
            toolCallsCount: 4,
            execute: async (input) => /\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)
              ? calibrator.execute(input)
              : "fixture output",
          });
        } else {
          installFakeAdapter(engine, backend);
        }
        db.upsertCompany({ id: `fixture-${backend}`, backend, name: backend });
      }
      await engine.refreshBackends();

      // Staff with role="worker", identity_id="verifier": effective role follows active policy's verifier.base_role.
      const roster = [
        {
          id: "writer-codex",
          name: "writer-codex",
          backend: "codex" as const,
          company_id: "fixture-codex",
          model: "gpt-6.2-sol",
          effort: "high",
          role: "author" as const,
          identity_id: "impl",
          capability: "author" as const,
        },
        {
          id: "scoped-seat",
          name: "scoped-seat",
          backend: "grok" as const,
          company_id: "fixture-grok",
          model: "grok-4.7",
          effort: "xhigh",
          role: "worker" as const,
          identity_id: "verifier",
          capability: "verifier" as const,
        },
      ];
      db.setAppKv("staff_roster", roster);
      for (const [index, repoRoot] of [repoGlobal, repoProject, repoRevProject, repoUnscoped].entries()) {
        calibrator = createCommitCalibrationExecutor();
        const calibrationSwarm = await engine.createSwarm({ title: `Team Flow calibration ${index + 1}`, repo_root: repoRoot });
        await qualifyTestAuthorCommit(engine, { swarmId: calibrationSwarm.id, staffId: "writer-codex", workspaceMode: "branch" });
      }

      const sessionSwarm = await engine.createSwarm({
        title: "Session override swarm",
        repo_root: repoGlobal,
        base_branch: "main",
      });

      // Baseline (global verifier.base_role = "verifier"): default review_slots, preview, canvas, and write schedule all pass.
      const baseFlow = engine.getTeamFlowProfile();
      assert.deepEqual(baseFlow.modes.balanced.review_slots.map((s) => s.staff_id), ["scoped-seat"]);
      assert.equal(engine.previewTeamFlow("balanced").gate_ok, true);
      const baseWrite = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Baseline write", task: "write", strategy: "auto", risk: "normal", preview: true }),
        { repoRoot: repoGlobal },
      );
      assert.equal(baseWrite.reviewer?.staff_id, "scoped-seat");

      // Save explicit Team Flow with scoped-seat in review_slots[0].
      engine.saveTeamFlowProfile({
        enabled: true,
        active_mode: "balanced",
        modes: {
          ...baseFlow.modes,
          balanced: {
            ...baseFlow.modes.balanced,
            execute_slots: [{ staff_id: "writer-codex", backend: "codex", company_id: "fixture-codex", model: "gpt-6.2-sol", effort: "high" }],
            review_slots: [{ staff_id: "scoped-seat", backend: "grok", company_id: "fixture-grok", model: "grok-4.7", effort: "xhigh" }],
          },
        },
        expected_revision: 0,
      });

      // Direction 1A: Project policy overrides verifier -> researcher.
      await engine.updateDispatchPolicy({
        scope: "project",
        repo_root: repoProject,
        patch: { identities: { verifier: { base_role: "researcher" } } },
      });

      // Global remains valid, while project context rejects formal review and keeps ordinary research.
      assert.equal(engine.previewTeamFlow("balanced").gate_ok, true);
      const projPreview = engine.previewTeamFlow("balanced", { repoRoot: repoProject });
      assert.equal(projPreview.gate_ok, false);
      assert.match(projPreview.gate_reason, /researcher/i);
      assert.deepEqual(
        engine.resetTeamFlowProfile(1, { repoRoot: repoProject }).modes.balanced.review_slots.map((s) => s.staff_id),
        [],
      );
      // Restore saved slot for dispatch & canvas checks under project override.
      engine.saveTeamFlowProfile({
        enabled: true,
        active_mode: "balanced",
        modes: {
          ...baseFlow.modes,
          balanced: {
            ...baseFlow.modes.balanced,
            execute_slots: [{ staff_id: "writer-codex", backend: "codex", company_id: "fixture-codex", model: "gpt-6.2-sol", effort: "high" }],
            review_slots: [{ staff_id: "scoped-seat", backend: "grok", company_id: "fixture-grok", model: "grok-4.7", effort: "xhigh" }],
          },
        },
        expected_revision: 2,
      });

      const projWritePlan = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Project write", task: "write", strategy: "auto", risk: "normal", preview: true }),
        { repoRoot: repoProject },
      );
      assert.equal(projWritePlan.primary, null);
      assert.equal(projWritePlan.reviewer, null);
      assert.ok(projWritePlan.excluded.some((e) => e.staff_id === "scoped-seat"));

      const projDispatchBlocked = await engine.dispatchStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Project write dispatch", task: "write", strategy: "auto", risk: "normal", request_id: "req-proj-block" }),
        { repoRoot: repoProject },
      );
      assert.equal(projDispatchBlocked.status, "failed");
      assert.equal(projDispatchBlocked.plan.reviewer, null);

      const projReadPlan = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Project research", task: "read", strategy: "auto", risk: "normal", preview: true }),
        { repoRoot: repoProject },
      );
      assert.equal(projReadPlan.primary?.staff_id, "scoped-seat");
      assert.equal(projReadPlan.reviewer, null);

      const projSnap = await engine.getDashboardSnapshot(null, { surface: "global", repoRoot: repoProject });
      assert.equal(projSnap.dispatch_policy?.identities.verifier?.base_role, "researcher");
      const projCanvasHtml = renderGlobalStaff(projSnap, {}, "all", "", false);
      assert.equal(projCanvasHtml.includes("✓ 异厂商门禁"), false);
      assert.ok(projCanvasHtml.includes("⚠ 非正式审校席"));
      assert.ok(projCanvasHtml.includes("只读 · 调研席"));

      // Direction 1B: Session policy overrides verifier -> researcher.
      await engine.updateDispatchPolicy({
        scope: "session",
        swarm_id: sessionSwarm.id,
        patch: { identities: { verifier: { base_role: "researcher" } } },
      });

      const sessPreview = engine.previewTeamFlow("balanced", { swarmId: sessionSwarm.id });
      assert.equal(sessPreview.gate_ok, false);
      assert.match(sessPreview.gate_reason, /researcher/i);

      const sessWritePlan = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Session write", task: "write", strategy: "auto", risk: "normal", preview: true }),
        { swarmId: sessionSwarm.id, repoRoot: repoGlobal },
      );
      assert.equal(sessWritePlan.primary, null);
      assert.equal(sessWritePlan.reviewer, null);

      const sessReadPlan = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Session research", task: "read", strategy: "auto", risk: "normal", preview: true }),
        { swarmId: sessionSwarm.id, repoRoot: repoGlobal },
      );
      assert.equal(sessReadPlan.primary?.staff_id, "scoped-seat");

      const sessSnap = await engine.getDashboardSnapshot(sessionSwarm.id, { surface: "global" });
      const sessCanvasHtml = renderGlobalStaff(sessSnap, {}, "all", "", false);
      assert.equal(sessCanvasHtml.includes("✓ 异厂商门禁"), false);
      assert.ok(sessCanvasHtml.includes("⚠ 非正式审校席"));
      assert.ok(sessCanvasHtml.includes("只读 · 调研席"));

      // Direction 2 (Reverse override): Global overrides verifier -> researcher, while project & session override back to verifier.
      db.deleteAppKv("team_flow_profile_v1");
      await engine.updateDispatchPolicy({
        scope: "global_ui",
        patch: { identities: { verifier: { base_role: "researcher" } } },
      });

      // Global context now blocks scoped-seat from default review_slots, preview, and write schedule, keeping read.
      assert.deepEqual(engine.getTeamFlowProfile().modes.balanced.review_slots, []);
      assert.equal(engine.previewTeamFlow("balanced").gate_ok, false);
      const globalBlockedWrite = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Global write", task: "write", strategy: "auto", risk: "normal", preview: true }),
        { repoRoot: repoUnscoped },
      );
      assert.equal(globalBlockedWrite.primary, null);
      assert.equal(globalBlockedWrite.reviewer, null);
      const globalRead = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Global read", task: "read", strategy: "auto", risk: "normal", preview: true }),
        { repoRoot: repoUnscoped },
      );
      assert.equal(globalRead.primary?.staff_id, "scoped-seat");

      // Project reverse override: verifier -> verifier.
      await engine.updateDispatchPolicy({
        scope: "project",
        repo_root: repoRevProject,
        patch: { identities: { verifier: { base_role: "verifier" } } },
      });
      assert.deepEqual(
        engine.getTeamFlowProfile({ repoRoot: repoRevProject }).modes.balanced.review_slots.map((s) => s.staff_id),
        ["scoped-seat"],
      );
      assert.equal(engine.previewTeamFlow("balanced", { repoRoot: repoRevProject }).gate_ok, true);
      const projRevWrite = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Project reverse write", task: "write", strategy: "auto", risk: "normal", preview: true }),
        { repoRoot: repoRevProject },
      );
      assert.equal(projRevWrite.primary?.staff_id, "writer-codex");
      assert.equal(projRevWrite.reviewer?.staff_id, "scoped-seat");
      assert.equal(projRevWrite.reviewer?.role, "verifier");

      const projRevDispatch = await engine.dispatchStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Project reverse dispatch", task: "write", strategy: "auto", risk: "normal", request_id: "req-proj-rev-ok" }),
        { repoRoot: repoRevProject },
      );
      assert.equal(projRevDispatch.status, "dispatched");
      assert.equal(projRevDispatch.plan.reviewer?.staff_id, "scoped-seat");
      assert.equal(projRevDispatch.plan.reviewer?.role, "verifier");

      const projRevSnap = await engine.getDashboardSnapshot(null, { surface: "global", repoRoot: repoRevProject });
      const projRevCanvas = renderGlobalStaff(projRevSnap, {}, "all", "", false);
      assert.ok(projRevCanvas.includes("✓ 异厂商门禁"));
      assert.ok(projRevCanvas.includes("✓ 可正式审校"));

      // Session reverse override: verifier -> verifier on unscoped repo.
      const revSwarm = await engine.createSwarm({
        title: "Session reverse verifier swarm",
        repo_root: repoUnscoped,
        base_branch: "main",
      });
      await engine.updateDispatchPolicy({
        scope: "session",
        swarm_id: revSwarm.id,
        patch: { identities: { verifier: { base_role: "verifier" } } },
      });
      assert.deepEqual(
        engine.getTeamFlowProfile({ swarmId: revSwarm.id }).modes.balanced.review_slots.map((s) => s.staff_id),
        ["scoped-seat"],
      );
      assert.equal(engine.previewTeamFlow("balanced", { swarmId: revSwarm.id }).gate_ok, true);
      const sessRevWrite = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Session reverse write", task: "write", strategy: "auto", risk: "normal", preview: true }),
        { swarmId: revSwarm.id, repoRoot: repoUnscoped },
      );
      assert.equal(sessRevWrite.primary?.staff_id, "writer-codex");
      assert.equal(sessRevWrite.reviewer?.staff_id, "scoped-seat");
      const sessRevRead = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Session reverse read", task: "read", strategy: "auto", risk: "normal", preview: true }),
        { swarmId: revSwarm.id, repoRoot: repoUnscoped },
      );
      assert.equal(sessRevRead.primary?.staff_id, "scoped-seat");
      const sessRevSnap = await engine.getDashboardSnapshot(revSwarm.id, { surface: "global" });
      const sessRevCanvas = renderGlobalStaff(sessRevSnap, {}, "all", "", false);
      assert.ok(sessRevCanvas.includes("✓ 异厂商门禁"));
      assert.ok(sessRevCanvas.includes("✓ 可正式审校"));
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("keeps dynamic target defaults across project/session switches, resets, partial saves, explicit empty overrides, and inconsistent swarm_id/repo_root", async () => {
    const { db, engine } = makeEngine({
      backends: Object.fromEntries(
        ["claude-code", "cursor", "opencode", "qoder", "trae", "codebuddy"].map((id) => [id, { enabled: false }]),
      ),
      requireIndependentReviewForMerge: false,
    });
    try {
      const repoA = await initRepo();
      const repoB = await initRepo();
      let calibrator = createCommitCalibrationExecutor();
      const fakeCli = makeTestCliBinary(makeTempDir("poly-commit-cap-cli-"));
      for (const backend of ["codex", "grok"] as const) {
        if (backend === "codex") {
          installFakeAdapter(engine, backend, {
            binaryPath: fakeCli,
            sessionId: calibrator.sessionId,
            toolCallsCount: 4,
            execute: async (input) => /\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/.test(input.prompt)
              ? calibrator.execute(input)
              : "fixture output",
          });
        } else {
          installFakeAdapter(engine, backend);
        }
        db.upsertCompany({ id: `fixture-${backend}`, backend, name: backend });
      }
      await engine.refreshBackends();

      const roster = [
        {
          id: "writer-codex",
          name: "writer-codex",
          backend: "codex" as const,
          company_id: "fixture-codex",
          model: "gpt-6.2-sol",
          effort: "high",
          role: "author" as const,
          identity_id: "impl",
          capability: "author" as const,
        },
        {
          id: "scoped-seat",
          name: "scoped-seat",
          backend: "grok" as const,
          company_id: "fixture-grok",
          model: "grok-4.7",
          effort: "xhigh",
          role: "worker" as const,
          identity_id: "verifier",
          capability: "verifier" as const,
        },
      ];
      db.setAppKv("staff_roster", roster);
      for (const [index, repoRoot] of [repoA, repoB].entries()) {
        calibrator = createCommitCalibrationExecutor();
        const calibrationSwarm = await engine.createSwarm({ title: `Dynamic target calibration ${index + 1}`, repo_root: repoRoot });
        await qualifyTestAuthorCommit(engine, { swarmId: calibrationSwarm.id, staffId: "writer-codex", workspaceMode: "branch" });
      }

      // Project A overrides verifier -> researcher; Project B has no override (inherits verifier).
      await engine.updateDispatchPolicy({
        scope: "project",
        repo_root: repoA,
        patch: { identities: { verifier: { base_role: "researcher" } } },
      });

      // 1) Reset in Project A must NOT freeze review_slots=[] into shared storage for Project B.
      const resetInA = engine.resetTeamFlowProfile(0, { repoRoot: repoA });
      assert.deepEqual(resetInA.modes.balanced.review_slots, []);
      assert.deepEqual(db.getRawTeamFlowProfile()?.modes, {});

      const profileInB = engine.getTeamFlowProfile({ repoRoot: repoB });
      assert.deepEqual(profileInB.modes.balanced.review_slots.map((s) => s.staff_id), ["scoped-seat"]);
      assert.equal(engine.previewTeamFlow("balanced", { repoRoot: repoB }).gate_ok, true);
      const snapB = await engine.getDashboardSnapshot(null, { surface: "global", repoRoot: repoB });
      assert.deepEqual(snapB.team_flow?.modes.balanced.review_slots.map((s) => s.staff_id), ["scoped-seat"]);
      const canvasB = renderGlobalStaff(snapB, {}, "all", "", false);
      assert.ok(canvasB.includes("✓ 异厂商门禁"));
      assert.ok(canvasB.includes("✓ 可正式审校"));
      const writePlanB = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Write in B", task: "write", strategy: "auto", risk: "normal", preview: true }),
        { repoRoot: repoB },
      );
      assert.equal(writePlanB.primary?.staff_id, "writer-codex");
      assert.equal(writePlanB.reviewer?.staff_id, "scoped-seat");

      // 2) First partial saves in Project A (enabled/active_mode and council_enabled) keep review_slots dynamic per target.
      engine.saveTeamFlowProfile({ enabled: true, active_mode: "balanced" }, { repoRoot: repoA });
      engine.saveTeamFlowProfile({ modes: { balanced: { council_enabled: true } } }, { repoRoot: repoA });
      assert.equal(db.getRawTeamFlowProfile()?.modes.balanced?.review_slots, undefined);

      // Project A: preview/canvas/write schedule reject researcher, while read schedule keeps researcher.
      assert.equal(engine.previewTeamFlow("balanced", { repoRoot: repoA }).gate_ok, false);
      const snapA = await engine.getDashboardSnapshot(null, { surface: "global", repoRoot: repoA });
      assert.deepEqual(snapA.team_flow?.modes.balanced.review_slots, []);
      const canvasA = renderGlobalStaff(snapA, {}, "all", "", false);
      assert.equal(canvasA.includes("✓ 异厂商门禁"), false);
      assert.ok(canvasA.includes("只读 · 调研席"));
      const writePlanA = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Write in A", task: "write", strategy: "auto", risk: "normal", preview: true }),
        { repoRoot: repoA },
      );
      assert.equal(writePlanA.primary, null);
      assert.equal(writePlanA.reviewer, null);
      const readPlanA = await engine.planStaffSchedule(
        STAFF_SCHEDULE_SCHEMA.parse({ brief: "Read in A", task: "read", strategy: "auto", risk: "normal", preview: true }),
        { repoRoot: repoA },
      );
      assert.equal(readPlanA.primary?.staff_id, "scoped-seat");

      // Switching back to Project B sees saved enabled/council_enabled AND dynamic review_slots=["scoped-seat"].
      const previewB2 = engine.previewTeamFlow("balanced", { repoRoot: repoB });
      assert.equal(previewB2.team_flow.enabled, true);
      assert.equal(previewB2.team_flow.modes.balanced.council_enabled, true);
      assert.deepEqual(previewB2.team_flow.modes.balanced.review_slots.map((s) => s.staff_id), ["scoped-seat"]);
      assert.equal(previewB2.gate_ok, true);

      // 3) Reverse switch: reset in Project B -> switch to Project A (must still dynamically resolve [] and block formal review).
      const resetInB = engine.resetTeamFlowProfile(3, { repoRoot: repoB });
      assert.deepEqual(resetInB.modes.balanced.review_slots.map((s) => s.staff_id), ["scoped-seat"]);
      assert.deepEqual(engine.getTeamFlowProfile({ repoRoot: repoA }).modes.balanced.review_slots, []);
      assert.equal(engine.previewTeamFlow("balanced", { repoRoot: repoA }).gate_ok, false);

      // 4) Session bidirectional switches (S1 researcher <-> S2 verifier).
      const swarm1 = await engine.createSwarm({ title: "S1 researcher", repo_root: repoB, base_branch: "main" });
      const swarm2 = await engine.createSwarm({ title: "S2 verifier", repo_root: repoA, base_branch: "main" });
      await engine.updateDispatchPolicy({
        scope: "session",
        swarm_id: swarm1.id,
        patch: { identities: { verifier: { base_role: "researcher" } } },
      });
      await engine.updateDispatchPolicy({
        scope: "session",
        swarm_id: swarm2.id,
        patch: { identities: { verifier: { base_role: "verifier" } } },
      });

      engine.resetTeamFlowProfile(4, { swarmId: swarm1.id });
      engine.saveTeamFlowProfile({ enabled: true }, { swarmId: swarm1.id });
      assert.equal(engine.previewTeamFlow("balanced", { swarmId: swarm1.id }).gate_ok, false);
      assert.equal(
        (await engine.planStaffSchedule(STAFF_SCHEDULE_SCHEMA.parse({ brief: "S1 write", task: "write", strategy: "auto", risk: "normal", preview: true }), { swarmId: swarm1.id, repoRoot: repoB })).reviewer,
        null,
      );
      assert.equal(
        (await engine.planStaffSchedule(STAFF_SCHEDULE_SCHEMA.parse({ brief: "S1 read", task: "read", strategy: "auto", risk: "normal", preview: true }), { swarmId: swarm1.id, repoRoot: repoB })).primary?.staff_id,
        "scoped-seat",
      );

      assert.equal(engine.previewTeamFlow("balanced", { swarmId: swarm2.id }).gate_ok, true);
      const snapS2 = await engine.getDashboardSnapshot(swarm2.id, { surface: "global" });
      assert.deepEqual(snapS2.team_flow?.modes.balanced.review_slots.map((s) => s.staff_id), ["scoped-seat"]);
      assert.ok(renderGlobalStaff(snapS2, {}, "all", "", false).includes("✓ 异厂商门禁"));
      assert.equal(
        (await engine.planStaffSchedule(STAFF_SCHEDULE_SCHEMA.parse({ brief: "S2 write", task: "write", strategy: "auto", risk: "normal", preview: true }), { swarmId: swarm2.id, repoRoot: repoA })).reviewer?.staff_id,
        "scoped-seat",
      );

      // 5) Inconsistent swarm_id + repo_root prefers swarm's own repo_root across resolvePolicy, previewTeamFlow, and snapshot.
      const swarmOnA = await engine.createSwarm({ title: "Swarm on A", repo_root: repoA, base_branch: "main" });
      assert.equal(engine.resolvePolicy({ swarmId: swarmOnA.id, repoRoot: repoB }).identities.verifier?.base_role, "researcher");
      assert.equal(engine.previewTeamFlow("balanced", { swarmId: swarmOnA.id, repoRoot: repoB }).gate_ok, false);
      const inconsistentSnap = await engine.getDashboardSnapshot(swarmOnA.id, { surface: "global", repoRoot: repoB });
      assert.equal(inconsistentSnap.dispatch_policy?.identities.verifier?.base_role, "researcher");
      assert.equal(renderGlobalStaff(inconsistentSnap, {}, "all", "", false).includes("✓ 异厂商门禁"), false);

      // 6) Explicit empty review_slots: [] is honored even in Project B until reset restores dynamic defaults.
      engine.saveTeamFlowProfile({ modes: { balanced: { review_slots: [] } } }, { repoRoot: repoB });
      assert.deepEqual(engine.getTeamFlowProfile({ repoRoot: repoB }).modes.balanced.review_slots, []);
      assert.equal(engine.previewTeamFlow("balanced", { repoRoot: repoB }).gate_ok, false);
      const explicitEmptySnapB = await engine.getDashboardSnapshot(null, { surface: "global", repoRoot: repoB });
      assert.equal(renderGlobalStaff(explicitEmptySnapB, {}, "all", "", false).includes("✓ 异厂商门禁"), false);

      const restoredInB = engine.resetTeamFlowProfile(7, { repoRoot: repoB });
      assert.deepEqual(restoredInB.modes.balanced.review_slots.map((s) => s.staff_id), ["scoped-seat"]);
      assert.equal(engine.previewTeamFlow("balanced", { repoRoot: repoB }).gate_ok, true);
    } finally {
      engine.shutdown();
      db.close();
    }
  });
});
