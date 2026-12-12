import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { AdapterRegistry, REAL_BACKEND_IDS } from "../src/core/adapters/registry.js";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB, STAFF_ROSTER_KV_KEY } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { resolveDispatchPolicy } from "../src/core/policy.js";
import { getAuthorReviewSlot, getFormalReviewBlock, setAuthorReviewSlot } from "../src/core/review_scheduling.js";
import { StallWatchdog } from "../src/core/watchdog.js";
import { runGit, WorkspaceManager } from "../src/core/worktree.js";
import type { BackendId, StaffRosterMember } from "../src/shared/types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempRepo(): Promise<string> {
  const dir = makeTempDir("poly-sandbox-repo-");
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Poly Test"]);
  await runGit(dir, ["config", "user.email", "poly@example.com"]);
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

/** Installed local CLIs so `selectBackend`/`evaluateCandidates` do not need real vendors. */
function makeFakeBackends(dir: string) {
  const quota = path.join(dir, "fake-cli");
  const marker = path.join(dir, "fake-cli-invocations.log");
  fs.writeFileSync(
    quota,
    '#!/bin/sh\nif [ "$1" = --version ]; then echo "test 1.0"; exit 0; fi\n' +
      `printf '%s\\n' "$*" >> ${JSON.stringify(marker)}\n` +
      'echo "HTTP 429 quota exhausted" >&2\nexit 1\n',
    { mode: 0o700 },
  );
  const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
  config.routes.verifier = ["codex", "cursor", "opencode", "agy", "grok", "codebuddy"];
  config.backends = {
    ...Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])),
    codex: { command: quota, defaultModel: "gpt-6.2-sol" },
    cursor: { command: quota, defaultModel: "openai/gpt-6.2-sol" },
    opencode: { command: quota, defaultModel: "deepseek-v4-pro" },
    agy: { command: quota, defaultModel: "gemini-3.8-flash" },
    grok: { command: quota, defaultModel: "grok-4", defaultEffort: "high" },
    codebuddy: { enabled: false, defaultModel: "kimi-k3.1-pro" },
  };
  return { config, marker };
}

async function waitForCondition(check: () => boolean, timeoutMs = 8_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function shutdownAndClose(engine: PolySwarmEngine, db: PolySwarmDB): Promise<void> {
  engine.shutdown();
  const active = (engine as unknown as { activeTurnPromises?: Map<string, Promise<unknown>> }).activeTurnPromises;
  while (active && active.size > 0) {
    await Promise.allSettled([...active.values()]);
  }
  db.close();
}

function addSeat(
  db: PolySwarmDB,
  swarmId: string,
  name: string,
  role: "author" | "verifier",
  backend: BackendId,
  repoRoot: string,
  reviewOf?: string,
) {
  return db.addWorker({
    swarm_id: swarmId,
    name,
    role,
    capability: role === "verifier" ? "verifier" : "author",
    backend,
    model: backend === "codex" ? "gpt-6.2-sol" : "grok-4",
    workspace_mode: "inherit",
    workspace_path: repoRoot,
    review_of: reviewOf ?? null,
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("two-tier readonly sandbox policy", () => {
  it("defaults to the legacy behavior and lets higher layers enable or clear the strict gate", () => {
    const config = loadPolySwarmConfig(path.join(makeTempDir("poly-sandbox-policy-"), "backends.json"));
    const baseline = resolveDispatchPolicy({ config });
    assert.equal(baseline.require_os_sandbox_for_formal_merge, false);
    assert.equal(baseline.require_os_sandbox_for_formal_merge_source?.layer, "builtin");

    const enabled = resolveDispatchPolicy({
      config,
      projectPolicy: { require_os_sandbox_for_formal_merge: true },
    });
    assert.equal(enabled.require_os_sandbox_for_formal_merge, true);
    assert.equal(enabled.require_os_sandbox_for_formal_merge_source?.layer, "project");

    const cleared = resolveDispatchPolicy({
      config,
      projectPolicy: { require_os_sandbox_for_formal_merge: true },
      sessionPolicy: { require_os_sandbox_for_formal_merge: null },
    });
    assert.equal(cleared.require_os_sandbox_for_formal_merge, false);
    assert.equal(cleared.require_os_sandbox_for_formal_merge_source?.layer, "session");
  });

  it("grades candidates honestly and rejects policy-level readonly for formal review when strict", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-sandbox-candidates-");
    const db = new PolySwarmDB(dataDir);
    const { config } = makeFakeBackends(dataDir);
    const engine = new PolySwarmEngine({ db, config });
    try {
      await engine.refreshBackends();
      const plain = await engine.createSwarm({ title: "plain", repo_root: repo });
      addSeat(db, plain.id, "dev", "author", "codex", repo);
      const plainEval = await engine.evaluateCandidates({ swarmId: plain.id, capability: "verifier", reviewOf: "@dev" });
      const plainGrok = plainEval.find((candidate) => candidate.backend === "grok");
      assert.equal(plainGrok?.sandbox_tier, "policy_readonly");
      assert.equal(plainGrok?.eligible, true);
      assert.ok(plainGrok?.reasons.some((reason) => reason.includes("策略级只读（非 OS 沙箱）")));
      const plainCodex = plainEval.find((candidate) => candidate.backend === "codex");
      assert.equal(plainCodex?.sandbox_tier, "os_sandbox");
      assert.equal(plainCodex?.eligible, false, "same vendor as the author must still fail G6");
      assert.ok(plainCodex?.reasons.some((reason) => reason.includes("OS 级只读沙箱")));

      const strict = await engine.createSwarm({
        title: "strict",
        repo_root: repo,
        policy: { require_os_sandbox_for_formal_merge: true },
      });
      addSeat(db, strict.id, "dev", "author", "codex", repo);
      const strictPolicy = engine.resolvePolicy({ swarmId: strict.id });
      assert.equal(strictPolicy.require_os_sandbox_for_formal_merge, true);
      assert.equal(strictPolicy.require_os_sandbox_for_formal_merge_source?.layer, "session");

      const strictEval = await engine.evaluateCandidates({ swarmId: strict.id, capability: "verifier", reviewOf: "@dev" });
      const strictGrok = strictEval.find((candidate) => candidate.backend === "grok");
      assert.equal(strictGrok?.sandbox_tier, "policy_readonly");
      assert.equal(strictGrok?.eligible, false);
      assert.ok(strictGrok?.gate_failures.some((failure) =>
        failure.gate === "G4" && /Strict OS sandbox/.test(failure.reason)));
      assert.equal(strictEval.find((candidate) => candidate.backend === "codex")?.sandbox_tier, "os_sandbox");

      assert.equal(await engine.selectBackend({
        capability: "verifier", requireReadonly: true, requireOsSandbox: true, policy: strictPolicy,
      }), "codex");
      await assert.rejects(engine.selectBackend({
        capability: "verifier", requireReadonly: true, requireOsSandbox: true, policy: strictPolicy,
        excludeBackends: ["codex"],
      }), /No OS-level readonly sandbox/);
      // Omitting requireOsSandbox must still infer the strict gate from the policy for verifier readonly selection.
      assert.equal(await engine.selectBackend({
        capability: "verifier", requireReadonly: true, policy: strictPolicy,
      }), "codex");
      await assert.rejects(engine.selectBackend({
        capability: "verifier", requireReadonly: true, policy: strictPolicy, excludeBackends: ["codex"],
      }), /No OS-level readonly sandbox/);
      await assert.rejects(engine.addWorker({
        swarm_id: strict.id, name: "rev", role: "verifier", backend: "grok", review_of: "dev",
        workspace_mode: "inherit", brief: "strict review",
      }), /Strict OS sandbox policy/);
      addSeat(db, strict.id, "rev", "verifier", "codex", repo, "dev");
      await assert.rejects(engine.switchWorkerBackend({
        swarm_id: strict.id, name: "rev", backend: "grok",
      }), /Strict OS sandbox policy/);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("blocks merge evidence from a policy-level reviewer but keeps OS-level sandbox reviewers eligible", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-sandbox-merge-");
    const db = new PolySwarmDB(dataDir);
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(path.join(dataDir, "backends.json")) });
    try {
      const swarm = await engine.createSwarm({
        title: "strict merge", repo_root: repo, base_branch: "main",
        policy: { require_os_sandbox_for_formal_merge: true },
      });
      const wm = new WorkspaceManager();
      const work = await wm.prepareWorkspace(repo, swarm.id, "dev", "share");
      db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        model: "gpt-test", workspace_mode: "share", workspace_path: work.workspacePath,
        worktree_branch: work.worktreeBranch,
      });
      db.addWorker({
        swarm_id: swarm.id, name: "reviewer", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: repo, review_of: "dev",
      });
      fs.writeFileSync(path.join(work.workspacePath, "change.txt"), "reviewed");
      await wm.commitAllIfDirty(work.workspacePath, "change");
      const sha = (await runGit(work.workspacePath, ["rev-parse", "HEAD"])).stdout.trim();
      const review = (backend: BackendId, model: string, commit: string) => {
        const turn = db.createTurn({
          swarm_id: swarm.id, worker_name: "reviewer", backend, model, mode: "readonly", prompt_preview: "review",
        });
        const text = `[review_pass] commit: ${commit}`;
        db.completeTurn(turn.id, {
          status: "completed", error_kind: "none", duration_ms: 10, tool_calls_count: 0, output_text: text,
        });
        db.postBoardMessage({ swarm_id: swarm.id, sender: "reviewer", tag: "review_pass", text, turn_id: turn.id });
      };

      assert.match((await engine.mergeWorker(swarm.id, "dev")).message, /review_pass required/);
      review("grok", "grok-test", sha);
      assert.match((await engine.mergeWorker(swarm.id, "dev")).message, /Strict OS sandbox policy/);
      review("codex", "gpt-test", sha);
      assert.match(
        (await engine.mergeWorker(swarm.id, "dev")).message,
        /independent/,
        "an OS-level sandbox reviewer must clear the sandbox gate and only fail the independence gate",
      );
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("persists the reviewing turn's sandbox tier on delivery review records", () => {
    const dir = makeTempDir("poly-sandbox-review-record-");
    const db = new PolySwarmDB(dir);
    try {
      const swarm = db.createSwarm({ title: "record", repo_root: dir });
      const author = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: dir, worktree_branch: "poly-swarm/x/dev",
      });
      const reviewer = db.addWorker({
        swarm_id: swarm.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: dir, review_of: "dev",
      });
      const oid = "c1".repeat(20);
      const deliverable = db.submitDeliverableRevision({ worker_id: author.id, source_oid: oid });
      const saved = db.recordDeliveryReview({
        deliverable_id: deliverable.id,
        reviewed_oid: oid,
        review_epoch: deliverable.review_epoch,
        decision: "pass",
        reviewer_worker_id: reviewer.id,
        board_seq: 7,
        sandbox_tier: "os_sandbox",
      });
      assert.equal(saved.review.sandbox_tier, "os_sandbox");
      assert.equal(db.listDeliverableReviews(deliverable.id)[0]?.sandbox_tier, "os_sandbox");
      const legacy = db.recordDeliveryReview({
        deliverable_id: deliverable.id,
        reviewed_oid: oid,
        review_epoch: deliverable.review_epoch,
        decision: "fail",
        reviewer_worker_id: reviewer.id,
        board_seq: 8,
      });
      assert.equal(legacy.review.sandbox_tier, null);
    } finally {
      db.close();
    }
  });
});

describe("formal review startup gate for existing seats", () => {
  function addExistingSeats(db: PolySwarmDB, swarmId: string, repo: string, reviewerBackend: BackendId): void {
    db.addWorker({
      swarm_id: swarmId, name: "dev", role: "author", capability: "author", backend: "agy",
      model: "gemini-3.8-flash", workspace_mode: "inherit", workspace_path: repo,
    });
    db.addWorker({
      swarm_id: swarmId, name: "rev", role: "verifier", capability: "verifier", backend: reviewerBackend,
      model: reviewerBackend === "codex" ? "gpt-6.2-sol" : "grok-4",
      workspace_mode: "inherit", workspace_path: repo, review_of: "dev",
    });
  }

  it("blocks a pre-existing policy-level verifier after the strict policy is enabled, including retries", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-sandbox-existing-");
    const db = new PolySwarmDB(dataDir);
    const { config, marker } = makeFakeBackends(dataDir);
    const engine = new PolySwarmEngine({ db, config });
    try {
      await engine.refreshBackends();
      const swarm = await engine.createSwarm({ title: "existing seat", repo_root: repo });
      addExistingSeats(db, swarm.id, repo, "grok");

      // The seat predates the strict policy: it was never rejected by addWorker/switchWorkerBackend.
      const strict = await engine.updateDispatchPolicy({
        scope: "session",
        swarm_id: swarm.id,
        patch: { require_os_sandbox_for_formal_merge: true },
      });
      assert.equal(strict.require_os_sandbox_for_formal_merge, true);

      await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", channel: "main", tag: "brief",
        text: "@rev [brief] review the current work",
      });
      await waitForCondition(() => db.listBoardMessagesByFilter(swarm.id, { sender: "rev", tags: ["blocked"] })
        .some((message) => /Strict OS sandbox policy/.test(message.text)));
      assert.equal(db.getLatestWorkerTurn(swarm.id, "rev"), null, "a blocked review must not create a turn");
      assert.equal(fs.existsSync(marker), false, "a blocked review must not launch the adapter");

      const since = db.listBoardMessagesByFilter(swarm.id, { sender: "rev" }).at(-1)?.seq ?? 0;
      await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", channel: "main", tag: "brief",
        text: "@rev [brief] retry the review",
      });
      await waitForCondition(() => db.listBoardMessagesByFilter(swarm.id, {
        sender: "rev", tags: ["blocked"], sinceSeq: since,
      }).some((message) => /Strict OS sandbox policy/.test(message.text)));
      assert.equal(db.getLatestWorkerTurn(swarm.id, "rev"), null, "a retry must still be blocked");
      assert.equal(fs.existsSync(marker), false, "a retry must not launch the adapter");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("blocks a recovered queued review dispatch for an existing policy-level verifier", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-sandbox-recovery-");
    const { config, marker } = makeFakeBackends(dataDir);
    let db = new PolySwarmDB(dataDir);
    let engine = new PolySwarmEngine({ db, config });
    let swarmId = "";
    try {
      await engine.refreshBackends();
      const swarm = await engine.createSwarm({ title: "recovered seat", repo_root: repo });
      swarmId = swarm.id;
      addExistingSeats(db, swarmId, repo, "grok");
      await engine.updateDispatchPolicy({
        scope: "session",
        swarm_id: swarmId,
        patch: { require_os_sandbox_for_formal_merge: true },
      });

      // Simulate a restart with an unclaimed formal review dispatch already queued.
      engine.shutdown();
      const posted = db.postBoardMessage({
        swarm_id: swarmId, sender: "coordinator", channel: "main", tag: "brief",
        text: "@rev [brief] resume the review",
      });
      db.enqueuePendingDispatch(swarmId, "rev", posted.message.seq);
      db.close();

      db = new PolySwarmDB(dataDir);
      engine = new PolySwarmEngine({ db, config });
      await waitForCondition(() => db.listBoardMessagesByFilter(swarmId, { sender: "rev", tags: ["blocked"] })
        .some((message) => /Strict OS sandbox policy/.test(message.text)));
      assert.equal(db.getLatestWorkerTurn(swarmId, "rev"), null, "recovery dispatch must not create a turn");
      assert.equal(fs.existsSync(marker), false, "recovery dispatch must not launch the adapter");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("re-checks the policy after async preparation and never launches a hung policy-level verifier", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-sandbox-toctou-");
    const db = new PolySwarmDB(dataDir);
    const { config, marker } = makeFakeBackends(dataDir);
    const workspace = new WorkspaceManager();
    const originalSnapshot = workspace.snapshotStatus.bind(workspace);
    let snapshotEntered = false;
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    workspace.snapshotStatus = async (target: string) => {
      snapshotEntered = true;
      await snapshotGate;
      return originalSnapshot(target);
    };
    const engine = new PolySwarmEngine({ db, config, workspace });
    try {
      await engine.refreshBackends();
      const swarm = await engine.createSwarm({ title: "toctou", repo_root: repo });
      addExistingSeats(db, swarm.id, repo, "grok");
      await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", channel: "main", tag: "brief",
        text: "@rev [brief] review the current work",
      });
      // The turn exists and its readonly preparation is suspended mid-flight.
      await waitForCondition(() => snapshotEntered);
      assert.notEqual(db.getLatestWorkerTurn(swarm.id, "rev"), null);
      assert.equal(fs.existsSync(marker), false);

      // Enable the strict policy during the suspended preparation window.
      const strict = await engine.updateDispatchPolicy({
        scope: "session",
        swarm_id: swarm.id,
        patch: { require_os_sandbox_for_formal_merge: true },
      });
      assert.equal(strict.require_os_sandbox_for_formal_merge, true);
      releaseSnapshot?.();

      await waitForCondition(() => {
        const turn = db.getLatestWorkerTurn(swarm.id, "rev");
        return turn !== null && turn.status !== "running";
      });
      const turn = db.getLatestWorkerTurn(swarm.id, "rev")!;
      assert.equal(turn.status, "failed");
      assert.equal(turn.error_kind, "config_error");
      assert.match(turn.error_message ?? "", /Strict OS sandbox policy/);
      assert.equal(fs.existsSync(marker), false, "the adapter must not launch after the policy changed");
      await waitForCondition(() => db.listBoardMessagesByFilter(swarm.id, { sender: "rev", tags: ["blocked"] })
        .some((message) => /Strict OS sandbox policy/.test(message.text)));
      await waitForCondition(() => db.getWorker(swarm.id, "rev")?.state === "error");
      assert.equal(db.listSwarmAssignments(swarm.id).some((assignment) => assignment.state === "active"), false);

      // The blocked seat stays usable after switching to an OS sandbox backend.
      await engine.switchWorkerBackend({ swarm_id: swarm.id, name: "rev", backend: "codex" });
      await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", channel: "main", tag: "brief",
        text: "@rev [brief] retry the review with the OS sandbox backend",
      });
      await waitForCondition(() => fs.existsSync(marker), 8_000);
      assert.equal(db.getLatestWorkerTurn(swarm.id, "rev")?.backend, "codex");
      await waitForCondition(() => {
        const latest = db.getLatestWorkerTurn(swarm.id, "rev");
        return latest !== null && latest.backend === "codex" && latest.status !== "running"
          && db.getWorker(swarm.id, "rev")?.state !== "working";
      }, 10_000);
    } finally {
      releaseSnapshot?.();
      await shutdownAndClose(engine, db);
    }
  });

  it("still starts an eligible OS sandbox verifier under the strict policy", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-sandbox-eligible-");
    const db = new PolySwarmDB(dataDir);
    const { config, marker } = makeFakeBackends(dataDir);
    const engine = new PolySwarmEngine({ db, config });
    try {
      await engine.refreshBackends();
      const swarm = await engine.createSwarm({
        title: "eligible seat", repo_root: repo,
        policy: { require_os_sandbox_for_formal_merge: true },
      });
      addExistingSeats(db, swarm.id, repo, "codex");
      await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", channel: "main", tag: "brief",
        text: "@rev [brief] review the current work",
      });
      await waitForCondition(() => db.getLatestWorkerTurn(swarm.id, "rev") !== null);
      try {
        await waitForCondition(() => fs.existsSync(marker), 5_000);
        await waitForCondition(() => {
          const latest = db.getLatestWorkerTurn(swarm.id, "rev");
          return latest !== null && latest.status !== "running"
            && db.getWorker(swarm.id, "rev")?.state !== "working";
        }, 10_000);
      } catch {
        throw new Error(
          `the OS sandbox verifier must actually start the adapter ${JSON.stringify({
            turn: db.getLatestWorkerTurn(swarm.id, "rev"),
            messages: db.listBoardMessagesByFilter(swarm.id, {})
              .map((message) => `${message.sender}:${message.tag}:${message.text.slice(0, 160)}`),
          })}`,
        );
      }
    } finally {
      await shutdownAndClose(engine, db);
    }
  });
});

describe("strict OS sandbox policy in formal review scheduling", () => {
  async function setup(options: { includeOsReviewer?: boolean; holdFirstReview?: Promise<void> } = {}) {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-sandbox-scheduling-");
    const { config } = makeFakeBackends(dataDir);
    const registry = new AdapterRegistry();
    const launches: Array<{ backend: string; sha: string | undefined }> = [];
    for (const backend of ["grok", "codex"] as const) {
      registry.get(backend).runTurn = async ({ prompt }) => {
        const sha = /Review the submitted Git object: ([a-f0-9]{40})\./i.exec(prompt)?.[1];
        launches.push({ backend, sha });
        if (backend === "grok") await options.holdFirstReview;
        const reply = `[review_pass] commit: ${sha}`;
        return {
          ok: true, finalReply: reply, outputText: reply, errorKind: "none",
          durationMs: 1, toolCallsCount: 0, exitCode: 0,
          usage: { accuracy: "estimated", input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        };
      };
    }
    const workspace = new WorkspaceManager();
    const db = new PolySwarmDB(dataDir);
    const engine = new PolySwarmEngine({ db, config, registry, workspace });
    try {
      await engine.refreshBackends();
      const swarm = await engine.createSwarm({ title: "isolated sandbox review", repo_root: repo, base_branch: "main" });
      const work = await workspace.prepareWorkspace(repo, swarm.id, "dev", "share");
      const author = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "agy",
        model: "gemini-3.8-flash", workspace_mode: "share", workspace_path: work.workspacePath,
        worktree_branch: work.worktreeBranch,
      });
      addSeat(db, swarm.id, "a-policy", "verifier", "grok", repo, author.name);
      const addOsReviewer = () => addSeat(db, swarm.id, "z-os", "verifier", "codex", repo, author.name);
      if (options.includeOsReviewer !== false) addOsReviewer();
      const requireSandbox = () => engine.updateDispatchPolicy({
        scope: "session", swarm_id: swarm.id, patch: { require_os_sandbox_for_formal_merge: true },
      });
      const submit = async (revision: string, suppressWake = false) => {
        fs.writeFileSync(path.join(work.workspacePath, "app.ts"), `export const v = "${revision}";\n`);
        await workspace.commitAllIfDirty(work.workspacePath, revision);
        const sha = (await runGit(work.workspacePath, ["rev-parse", "HEAD"])).stdout.trim();
        const result = await engine.postMessage({
          swarm_id: swarm.id, sender: author.name, tag: "done", text: `[done] commit: ${sha}`, suppressWake,
        });
        return { sha, ...result };
      };
      return { db, engine, dataDir, config, registry, workspace, swarm, author, launches, addOsReviewer, requireSandbox, submit };
    } catch (err) {
      engine.shutdown();
      db.close();
      throw err;
    }
  }

  it("selects the existing OS reviewer for a new isolated delivery ahead of the older policy-level reviewer", async () => {
    const { db, engine, swarm, author, launches, requireSandbox, submit } = await setup();
    try {
      await requireSandbox();
      const delivery = await submit("mixed seats");
      assert.deepEqual(delivery.woken, ["z-os"]);
      await waitForCondition(() => db.getOpenDeliverable(author.id)?.state === "approved");
      assert.deepEqual(launches, [{ backend: "codex", sha: delivery.sha }]);
      assert.equal(db.getLatestWorkerTurn(swarm.id, "a-policy"), null);
      const [review] = db.listDeliverableReviews(db.getOpenDeliverable(author.id)!.id);
      assert.equal(review?.sandbox_tier, "os_sandbox");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("reports no eligible OS reviewer and allows explicit recovery on a qualified seat without creating a wrong intent", async () => {
    const { db, engine, swarm, author, launches, addOsReviewer, requireSandbox, submit } =
      await setup({ includeOsReviewer: false });
    try {
      await requireSandbox();
      const delivery = await submit("only policy-level seat");
      assert.deepEqual(delivery.woken, []);
      assert.deepEqual(delivery.review_dispatch?.map(({ status, reason }) => [status, reason]),
        [["blocked", "no_eligible_os_sandbox_reviewer"]]);
      const block = getFormalReviewBlock(db, swarm.id, author.name);
      assert.equal(block?.source_oid, delivery.sha);
      assert.equal(block?.reason, "no_eligible_os_sandbox_reviewer");
      assert.equal(getAuthorReviewSlot(db, swarm.id, author.name)?.active_intent ?? null, null);
      assert.equal(db.getPendingDispatch(swarm.id, "a-policy"), null);

      const reject = await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: "[brief] @a-policy review this delivery",
      });
      assert.deepEqual(reject.woken, []);
      assert.deepEqual(reject.review_dispatch, [
        { reviewer: "a-policy", status: "blocked", reason: "os_sandbox_required" },
      ]);
      assert.deepEqual(launches, []);

      addOsReviewer();
      const retry = await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: "[brief] @z-os review this delivery",
      });
      assert.deepEqual(retry.woken, ["z-os"]);
      await waitForCondition(() => db.getOpenDeliverable(author.id)?.state === "approved");
      assert.deepEqual(launches, [{ backend: "codex", sha: delivery.sha }]);
      assert.equal(getFormalReviewBlock(db, swarm.id, author.name), null);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("reselects for a queued automatic target after policy tightens and refuses to queue an explicit policy-level request", async () => {
    let releaseReview!: () => void;
    const holdFirstReview = new Promise<void>((resolve) => { releaseReview = resolve; });
    const { db, engine, swarm, author, launches, requireSandbox, submit } = await setup({ holdFirstReview });
    try {
      const first = await submit("running under default policy");
      assert.deepEqual(first.woken, ["a-policy"]);
      await waitForCondition(() => launches.length === 1);
      const queued = await submit("queued under default policy");
      assert.deepEqual(queued.woken, []);
      assert.equal(getAuthorReviewSlot(db, swarm.id, author.name)?.pending_target?.trigger_seq, queued.message.seq);
      await requireSandbox();

      const reject = await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: "[brief] @a-policy take the queued revision",
      });
      assert.deepEqual(reject.review_dispatch, [
        { reviewer: "a-policy", status: "blocked", reason: "os_sandbox_required" },
      ]);
      assert.equal(getAuthorReviewSlot(db, swarm.id, author.name)?.pending_target?.trigger_seq, queued.message.seq);
      releaseReview();
      await waitForCondition(() =>
        db.getOpenDeliverable(author.id)?.state === "approved" &&
        !getAuthorReviewSlot(db, swarm.id, author.name)?.active_intent);
      assert.deepEqual(launches, [{ backend: "grok", sha: first.sha }, { backend: "codex", sha: queued.sha }]);
      assert.equal(getAuthorReviewSlot(db, swarm.id, author.name)?.pending_target, null);
      assert.equal(db.getPendingDispatch(swarm.id, "a-policy"), null);
    } finally {
      releaseReview();
      engine.shutdown();
      db.close();
    }
  });

  it("settles a pinned turn and assignment if policy tightens during snapshot, then accepts a fresh OS review", async () => {
    const { db, engine, workspace, swarm, author, launches, requireSandbox, submit } = await setup();
    const originalSnapshot = workspace.snapshotStatus.bind(workspace);
    let snapshotEntered = false;
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    workspace.snapshotStatus = async (target: string) => {
      snapshotEntered = true;
      await snapshotGate;
      return originalSnapshot(target);
    };
    try {
      const delivery = await submit("pinned snapshot");
      assert.deepEqual(delivery.woken, ["a-policy"]);
      await waitForCondition(() => snapshotEntered);
      const intent = getAuthorReviewSlot(db, swarm.id, author.name)?.active_intent;
      assert.equal(intent?.source_oid, delivery.sha);
      assert.ok(intent?.assignment_id && intent.turn_id);
      await requireSandbox();
      releaseSnapshot();
      await waitForCondition(() => !db.getPendingDispatch(swarm.id, "a-policy"));

      const block = getFormalReviewBlock(db, swarm.id, author.name);
      assert.equal(block?.source_oid, delivery.sha);
      assert.equal(block?.intent_id, intent.intent_id);
      assert.equal(block?.turn_id, intent.turn_id);
      assert.match(block?.reason ?? "", /Strict OS sandbox policy/);
      const turn = db.getTurn(intent.turn_id);
      assert.equal(turn?.status, "failed");
      assert.equal(turn?.error_kind, "config_error");
      const assignment = db.listSwarmAssignments(swarm.id).find((item) => item.id === intent.assignment_id);
      assert.equal(assignment?.state, "aborted");
      assert.equal(assignment?.result_kind, "config_error");
      assert.equal(getAuthorReviewSlot(db, swarm.id, author.name)?.active_intent, null);
      assert.deepEqual(launches, []);

      const retry = await engine.postMessage({
        swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: "[brief] @z-os review the same revision",
      });
      assert.deepEqual(retry.woken, ["z-os"]);
      await waitForCondition(() => db.getOpenDeliverable(author.id)?.state === "approved");
      assert.equal(getFormalReviewBlock(db, swarm.id, author.name), null);
      assert.deepEqual(launches, [{ backend: "codex", sha: delivery.sha }]);
    } finally {
      releaseSnapshot();
      engine.shutdown();
      db.close();
    }
  });

  for (const mode of ["auto", "explicit"] as const) {
    it(`rechecks a persisted ${mode} pending target when promoting it on restart`, async () => {
      const fixture = await setup();
      let { db, engine } = fixture;
      const { swarm, author, launches } = fixture;
      try {
        const submitted = await fixture.submit("persisted pending target", true);
        const open = db.getOpenDeliverable(author.id)!;
        engine.shutdown();
        setAuthorReviewSlot(db, {
          version: 1, swarm_id: swarm.id, author_id: author.id, author_name: author.name,
          active_intent: null, updated_at: Date.now(),
          pending_target: {
            deliverable_id: open.id, source_oid: submitted.sha, start_oid: open.start_oid, review_epoch: open.review_epoch,
            trigger_seq: submitted.message.seq, mode, requested_reviewer_name: mode === "explicit" ? "a-policy" : null,
            updated_at: Date.now(),
          },
        });
        await fixture.requireSandbox();
        db.close();

        db = new PolySwarmDB(fixture.dataDir);
        engine = new PolySwarmEngine({ db, config: fixture.config, registry: fixture.registry });
        assert.equal(getAuthorReviewSlot(db, swarm.id, author.name)?.pending_target, null);
        assert.equal(db.getPendingDispatch(swarm.id, "a-policy"), null);
        if (mode === "auto") {
          await waitForCondition(() => db.getOpenDeliverable(author.id)?.state === "approved");
          assert.deepEqual(launches, [{ backend: "codex", sha: submitted.sha }]);
        } else {
          assert.equal(getAuthorReviewSlot(db, swarm.id, author.name)?.active_intent, null);
          assert.equal(getFormalReviewBlock(db, swarm.id, author.name)?.reason, "startup_pending_review_schedule_failed");
          assert.deepEqual(launches, []);
        }
      } finally {
        engine.shutdown();
        db.close();
      }
    });
  }
});

describe("active wave discovery and talent write-lock avoidance", () => {
  it("finds active swarms behind more than 50 newer closed waves and never full-scans", async () => {
    const dir = makeTempDir("poly-active-waves-");
    const db = new PolySwarmDB(dir);
    try {
      const active = db.createSwarm({ title: "live", repo_root: dir });
      db.addWorker({
        swarm_id: active.id, name: "writer", role: "author", capability: "author", backend: "mock",
        workspace_mode: "inherit", workspace_path: dir,
      });
      db.postBoardMessage({
        swarm_id: active.id, sender: "coordinator", tag: "brief", text: "@writer [brief] implement",
      });
      for (let i = 0; i < 60; i += 1) {
        const closed = db.createSwarm({ title: `closed-${i}`, repo_root: dir });
        db.updateSwarmStatus(closed.id, "done");
      }
      const now = Date.now();
      db.db.prepare("UPDATE swarms SET updated_at = ? WHERE id <> ?").run(now + 60_000, active.id);
      db.db.prepare("UPDATE swarms SET updated_at = ? WHERE id = ?").run(now - 60_000, active.id);
      db.db.prepare("UPDATE board_messages SET created_at = ? WHERE swarm_id = ?").run(now - 30_000, active.id);

      assert.equal(db.listSwarms(50).some((swarm) => swarm.id === active.id), false,
        "legacy capped scan must miss the old active wave");
      assert.deepEqual(db.listActiveSwarms().map((swarm) => swarm.id),
        db.listSwarms(-1).filter((swarm) => swarm.status === "active").map((swarm) => swarm.id));
      assert.ok(db.listActiveSwarms().some((swarm) => swarm.id === active.id));

      const engine = {
        db,
        config: { stallThresholdMs: 1_000, watchdogIntervalMs: 60_000 },
        emit: () => true,
        postMessage: async () => ({}),
      } as unknown as PolySwarmEngine;
      const alerts = await new StallWatchdog(engine).tick(now);
      assert.ok(alerts.some((alert) => alert.swarm_id === active.id),
        "watchdog must still inspect the live wave behind >50 closed waves");
    } finally {
      db.close();
    }
  });

  it("does not take the shared talent write lock when no legacy source is pending", () => {
    const dataDir = makeTempDir("poly-talent-main-");
    const talentDir = makeTempDir("poly-talent-shared-");
    const talentFile = path.join(talentDir, "talent.db");
    const missingLegacy = path.join(makeTempDir("poly-talent-legacy-"), "absent.db");

    const first = new PolySwarmDB(dataDir, { file: talentFile, legacyFiles: [missingLegacy] });
    first.close();

    const locker = new DatabaseSync(talentFile);
    try {
      locker.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;");
      // The old code always opened BEGIN IMMEDIATE and would wait out the 5s
      // busy timeout, then fail while another host held the write lock.
      const second = new PolySwarmDB(dataDir, { file: talentFile, legacyFiles: [missingLegacy] });
      second.close();
    } finally {
      locker.exec("ROLLBACK");
      locker.close();
    }
  });

  it("still imports a newly discovered legacy roster", () => {
    const legacyDir = makeTempDir("poly-talent-new-legacy-");
    const legacyFile = path.join(legacyDir, "poly-swarm.db");
    const legacy = new DatabaseSync(legacyFile);
    legacy.exec("CREATE TABLE app_kv (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL)");
    legacy.prepare("INSERT INTO app_kv (key, value_json, updated_at) VALUES (?, ?, ?)").run(
      "staff_roster",
      JSON.stringify([{ id: "staff-new", name: "New Hire", role: "author", backend: "codex" }]),
      Date.now(),
    );
    legacy.close();

    const talentFile = path.join(makeTempDir("poly-talent-import-"), "talent.db");
    const db = new PolySwarmDB(makeTempDir("poly-talent-import-main-"), {
      file: talentFile,
      legacyFiles: [legacyFile],
    });
    try {
      const roster = db.getAppKv<StaffRosterMember[]>(STAFF_ROSTER_KV_KEY) ?? [];
      assert.ok(roster.some((member) => member.id === "staff-new"));
    } finally {
      db.close();
    }
  });
});
