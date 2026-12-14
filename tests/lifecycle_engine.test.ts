import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { WorkerRecord } from "../src/shared/types.js";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { FinishBlockedError, PolySwarmEngine } from "../src/core/engine.js";
import { runGit, WorkspaceManager } from "../src/core/worktree.js";
import { createPolySwarmMcpServer } from "../src/server/mcp.js";
import { startDashboardHttpServer } from "../src/server/http.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function initTempRepo(): Promise<string> {
  const dir = makeTempDir("poly-lifecycle-repo-");
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Poly Test"]);
  await runGit(dir, ["config", "user.email", "poly@example.com"]);
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "init"]);
  return fs.realpathSync(dir);
}

async function waitForCondition(fn: () => boolean, timeoutMs = 6000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function newNode(engine: PolySwarmEngine, swarmId: string, name: string, role: "author" | "verifier", workspacePath: string, patch: { review_of?: string | null } = {}): WorkerRecord {
  return engine.db.addWorker({
    swarm_id: swarmId,
    name,
    role,
    capability: role === "author" ? "author" : "verifier",
    backend: "mock",
    workspace_mode: "inherit",
    workspace_path: workspacePath,
    ...patch,
  });
}

describe("Lifecycle engine: review_of wake, finish/GC, merge ledger, diff replay", () => {
  it("auto-wakes the review_of verifier on [done] and trips [stall] after five consecutive [review_fail]", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-wake-"));
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig("/nonexistent-path") });
    try {
      const swarm = await engine.createSwarm({ title: "wake", repo_root: repo, base_branch: "main" });
      newNode(engine, swarm.id, "dev", "author", repo);
      newNode(engine, swarm.id, "rev", "verifier", repo, { review_of: "dev" });

      const scheduled: string[] = [];
      (engine as unknown as { scheduleWorkerRun: (...args: unknown[]) => void }).scheduleWorkerRun =
        (_swarmId: unknown, workerName: unknown) => {
          scheduled.push(String(workerName));
        };

      const head = (await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim();
      scheduled.length = 0;
      await engine.postMessage({ swarm_id: swarm.id, sender: "dev", tag: "done", text: `[done] @coordinator commit: ${head}` });
      assert.ok(scheduled.includes("rev"), "verifier with review_of should be auto-woken on author [done]");
      assert.ok(!scheduled.includes("dev"), "sender must never wake itself");

      for (let round = 1; round <= 4; round += 1) {
        scheduled.length = 0;
        await engine.postMessage({
          swarm_id: swarm.id,
          sender: "rev",
          tag: "review_fail",
          text: `[review_fail] @dev commit: ${head} round ${round}`,
        });
        assert.deepEqual(scheduled, ["dev"], `round ${round} should wake the target author once`);
      }

      scheduled.length = 0;
      await engine.postMessage({
        swarm_id: swarm.id,
        sender: "rev",
        tag: "review_fail",
        text: `[review_fail] @dev commit: ${head} round 5`,
      });
      assert.ok(!scheduled.includes("dev"), "the fifth consecutive review_fail must not wake the author");
      const stall = db.readBoardTail(swarm.id).find((message) => message.tag === "stall");
      assert.ok(stall, "a [stall] escalation must be posted at the fuse");
      assert.match(stall!.text, /@coordinator/);
      await engine.postMessage({ swarm_id: swarm.id, sender: "rev", text: "[review_fail] again @dev" });
      assert.deepEqual(scheduled, []);
      assert.equal(db.readBoardTail(swarm.id).filter((m) => m.tag === "stall").length, 1);
      for (const tag of ["update", "system", "merged", "review_pass"] as const) {
        await engine.postMessage({ swarm_id: swarm.id, sender: "rev", tag, text: `[${tag}] status` });
        assert.deepEqual(scheduled, []);
      }
      await engine.postMessage({ swarm_id: swarm.id, sender: "rev", text: "[review_fail] new cycle" });
      assert.deepEqual(scheduled, ["dev"]);
      scheduled.length = 0;
      await engine.retireWorker(swarm.id, "rev");
      await engine.postMessage({ swarm_id: swarm.id, sender: "dev", text: "[done] @rev" });
      await engine.postMessage({ swarm_id: swarm.id, sender: "rev", text: "[review_fail] @dev" });
      assert.deepEqual(scheduled, []);
      await engine.finishSwarm(swarm.id);
      await assert.rejects(engine.postMessage({ swarm_id: swarm.id, sender: "dev", text: "[done]" }), /read-only/);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("blocks finish on an unmerged isolated worktree, then discards it and finishes with clean GC", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-finish-"));
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig("/nonexistent-path") });
    const wm = new WorkspaceManager();
    try {
      const swarm = await engine.createSwarm({ title: "finish", repo_root: repo, base_branch: "main" });
      const work = await wm.prepareWorkspace(repo, swarm.id, "dev", "share");
      db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: work.workspacePath, worktree_branch: work.worktreeBranch,
      });
      fs.writeFileSync(path.join(work.workspacePath, "feature.ts"), "export const feature = 1;\n", "utf8");
      await wm.commitAllIfDirty(work.workspacePath, "feature");
      const head = (await runGit(work.workspacePath, ["rev-parse", "HEAD"])).stdout.trim();

      await assert.rejects(
        () => engine.finishSwarm(swarm.id),
        (err: unknown) => {
          assert.ok(err instanceof FinishBlockedError);
          assert.equal(err.items.length, 1);
          assert.equal(err.items[0]!.worker_name, "dev");
          assert.equal(err.items[0]!.head_sha, head);
          return true;
        },
      );
      assert.equal(db.getSwarm(swarm.id)?.status, "active");

      await engine.finishSwarm(swarm.id, {
        discardUnmerged: [{ worker_name: "dev", expected_head: head, reason: "abandon feature" }],
      });
      const finished = db.getSwarm(swarm.id)!;
      assert.equal(finished.status, "done");
      assert.equal(finished.closing_state, "closed");
      assert.equal(finished.gc_status, "clean");
      assert.equal(fs.existsSync(work.workspacePath), false, "clean GC removes the isolated worktree");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("recycles a merged seat when the swarm runs from a linked worktree", async () => {
    const repo = await initTempRepo();
    const outer = makeTempDir("poly-lifecycle-linked-");
    await runGit(repo, ["worktree", "add", "-b", "feature", outer, "main"]);
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-linked-db-"));
    const wm = new WorkspaceManager();
    const config = { ...loadPolySwarmConfig("/nonexistent-path"), requireIndependentReviewForMerge: false };
    const engine = new PolySwarmEngine({ db, config, workspace: wm });
    try {
      const swarm = await engine.createSwarm({ title: "finish from linked worktree", repo_root: outer });
      const work = await wm.prepareWorkspace(swarm.repo_root, swarm.id, "dev", "share");
      db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: work.workspacePath, worktree_branch: work.worktreeBranch,
      });
      fs.writeFileSync(path.join(work.workspacePath, "feature.ts"), "export const feature = 1;\n", "utf8");
      const merge = await engine.mergeWorker(swarm.id, "dev");
      assert.equal(merge.ok, true, merge.message);

      await engine.finishSwarm(swarm.id);

      const finished = db.getSwarm(swarm.id)!;
      assert.equal(finished.closing_state, "closed");
      assert.equal(finished.gc_status, "clean", finished.gc_pending_json ?? undefined);
      assert.equal(fs.existsSync(work.workspacePath), false);
      const { stdout: ref } = await runGit(repo, ["branch", "--list", work.worktreeBranch!]);
      assert.equal(ref.trim(), "", "GC also removes the unchanged seat branch");
      assert.equal(await wm.getCurrentBranch(outer), "feature");
      assert.equal(fs.readFileSync(path.join(outer, "feature.ts"), "utf8"), "export const feature = 1;\n");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("rechecks isolated writes after cancellation before committing finish", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-drain-"));
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig("/nonexistent-path") });
    const original = engine.registry.get.bind(engine.registry);
    let writing = false;
    engine.registry.get = (id) => id !== "mock" ? original(id) : {
      ...original(id),
      async runTurn(input) {
        writing = true;
        await new Promise<void>((resolve) => input.signal!.addEventListener("abort", () => resolve(), { once: true }));
        fs.writeFileSync(path.join(input.cwd, "late.ts"), "late content");
        return original(id).runTurn(input);
      },
    };
    try {
      const swarm = await engine.createSwarm({ title: "drain", repo_root: repo, base_branch: "main" });
      const { worker } = await engine.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", backend: "mock", workspace_mode: "share",
        brief: "Start fixture.",
      });
      await waitForCondition(() => writing);
      await assert.rejects(engine.finishSwarm(swarm.id), (err) =>
        err instanceof FinishBlockedError && err.items[0]?.dirty === true);
      assert.equal(db.getSwarm(swarm.id)?.status, "active");
      assert.equal(db.getSwarm(swarm.id)?.closing_state, "open");
      assert.equal(fs.readFileSync(path.join(worker.workspace_path, "late.ts"), "utf8"), "late content");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("keeps the tree and its new branch tip when HEAD changes inside GC", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-gc-drift-"));
    const wm = new WorkspaceManager();
    const engine = new PolySwarmEngine({ db, workspace: wm, config: loadPolySwarmConfig("/nonexistent-path") });
    const gc = wm.safeGcWorktree.bind(wm);
    try {
      const swarm = await engine.createSwarm({ title: "drift", repo_root: repo, base_branch: "main" });
      const work = await wm.prepareWorkspace(repo, swarm.id, "dev", "share");
      const worker = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: work.workspacePath, worktree_branch: work.worktreeBranch,
      });
      fs.writeFileSync(path.join(work.workspacePath, "feature.ts"), "feature");
      await wm.commitAllIfDirty(work.workspacePath, "feature");
      const head = (await runGit(work.workspacePath, ["rev-parse", "HEAD"])).stdout.trim();
      wm.safeGcWorktree = (options) => gc({
        ...options,
        beforeDelete: async () => {
          await assert.rejects(engine.reopenSwarm(swarm.id), /still closing/);
          fs.writeFileSync(path.join(work.workspacePath, "new.ts"), "new content");
          await wm.commitAllIfDirty(work.workspacePath, "racing new commit");
          await options.beforeDelete?.();
        },
      });
      await engine.finishSwarm(swarm.id, { discardUnmerged: [{ worker_name: "dev", expected_head: head, reason: "discard original" }] });
      assert.equal(db.getSwarm(swarm.id)?.gc_status, "pending_manual");
      assert.equal(db.listWorkerDeliverables(worker.id).at(-1)?.source_oid, head);
      assert.equal(fs.readFileSync(path.join(work.workspacePath, "new.ts"), "utf8"), "new content");
      wm.safeGcWorktree = gc;
      assert.equal((await engine.gcSwarm(swarm.id, "dev")).status, "pending_manual");
      assert.equal(fs.existsSync(work.workspacePath), true, "the original discard must not authorize the new HEAD");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("reports a failed seat ref deletion and retries the pinned SHA after the directory is gone", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-gc-retry-"));
    const wm = new WorkspaceManager();
    const engine = new PolySwarmEngine({ db, workspace: wm, config: loadPolySwarmConfig("/nonexistent-path") });
    try {
      const swarm = await engine.createSwarm({ title: "retry", repo_root: repo, base_branch: "main" });
      const seat = await wm.prepareWorkspace(repo, swarm.id, "dev", "share");
      db.addWorker({ swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: seat.workspacePath, worktree_branch: seat.worktreeBranch });
      const ref = `refs/heads/${seat.worktreeBranch}`;
      const head = (await runGit(repo, ["rev-parse", ref])).stdout.trim();
      const lock = path.join(repo, ".git", `${ref}.lock`);
      fs.writeFileSync(lock, "busy");
      await engine.finishSwarm(swarm.id);
      assert.equal(db.getSwarm(swarm.id)?.gc_status, "pending_manual");
      assert.equal(fs.existsSync(seat.workspacePath), false);
      assert.equal((await runGit(repo, ["rev-parse", ref])).stdout.trim(), head);
      fs.unlinkSync(lock);
      fs.writeFileSync(path.join(repo, "new.txt"), "newer, also merged");
      await wm.commitAllIfDirty(repo, "newer");
      await runGit(repo, ["update-ref", ref, "HEAD"]);
      assert.equal((await engine.gcSwarm(swarm.id)).status, "pending_manual", "must not adopt a new tip on retry");
      await runGit(repo, ["update-ref", ref, head]);
      assert.equal((await engine.reconcileAndGcHistoricalSwarms(repo)).gc[swarm.id], "clean");
      assert.equal((await runGit(repo, ["branch", "--list", seat.worktreeBranch!])).stdout, "");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("recovers the last explicit discard pin after deferred GC loses the checkout", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-discard-retry-"));
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig("/nonexistent-path") });
    try {
      const swarm = await engine.createSwarm({ title: "defer", repo_root: repo, base_branch: "main" });
      const seat = await engine.workspace.prepareWorkspace(repo, swarm.id, "dev", "share");
      db.addWorker({ swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: seat.workspacePath, worktree_branch: seat.worktreeBranch });
      fs.writeFileSync(path.join(seat.workspacePath, "draft.txt"), "unmerged");
      await engine.workspace.commitAllIfDirty(seat.workspacePath, "draft");
      const tip = (await runGit(seat.workspacePath, ["rev-parse", "HEAD"])).stdout.trim();
      await engine.finishSwarm(swarm.id, { skipGc: true,
        discardUnmerged: [{ worker_name: "dev", expected_head: tip, reason: "discard this revision" }] });
      await runGit(repo, ["worktree", "remove", seat.workspacePath]);
      const ref = `refs/heads/${seat.worktreeBranch}`;
      await runGit(repo, ["update-ref", ref, "main"]);
      assert.equal((await engine.gcSwarm(swarm.id)).status, "pending_manual", "never adopt a replacement tip");
      await runGit(repo, ["update-ref", ref, tip]);
      assert.equal((await engine.gcSwarm(swarm.id)).status, "clean");
      assert.equal((await runGit(repo, ["branch", "--list", seat.worktreeBranch!])).stdout, "");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("uses the same safe cleanup when releasing a seat with a dirty checkout", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-release-"));
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig("/nonexistent-path") });
    try {
      const swarm = await engine.createSwarm({ title: "release", repo_root: repo, base_branch: "main" });
      const seat = await engine.workspace.prepareWorkspace(repo, swarm.id, "dev", "share");
      db.addWorker({ swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: seat.workspacePath, worktree_branch: seat.worktreeBranch });
      const draft = path.join(seat.workspacePath, "draft.txt");
      fs.writeFileSync(draft, "keep");
      await engine.killWorker(swarm.id, "dev", true);
      assert.equal(db.getSwarm(swarm.id)?.gc_status, "pending_manual");
      assert.equal(fs.readFileSync(draft, "utf8"), "keep");
      fs.unlinkSync(draft);
      assert.equal((await engine.gcSwarm(swarm.id, "dev")).status, "clean");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("limits historical cleanup to its own managed worktree and preserves unmerged killed seats", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-history-"));
    const wm = new WorkspaceManager();
    const engine = new PolySwarmEngine({ db, workspace: wm, config: loadPolySwarmConfig("/nonexistent-path") });
    try {
      const swarm = await engine.createSwarm({ title: "history", repo_root: repo, base_branch: "main" });
      const register = (name: string, dir: string, branch: string | null) => db.addWorker({
        swarm_id: swarm.id, name, role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: dir, worktree_branch: branch,
      });
      const safe = await wm.prepareWorkspace(repo, swarm.id, "clean", "share");
      register("clean", safe.workspacePath, safe.worktreeBranch);
      const killed = await wm.prepareWorkspace(repo, swarm.id, "killed", "share");
      register("killed", killed.workspacePath, killed.worktreeBranch);
      db.updateWorkerState(swarm.id, "killed", "killed", null);
      fs.writeFileSync(path.join(killed.workspacePath, "preserve.ts"), "content");
      await wm.commitAllIfDirty(killed.workspacePath, "unmerged");
      const outsiders = [".poly-swarm/pr42", ".agents/worktrees/reviewer", ".poly-swarm/worktrees/sw-other/person"];
      for (const [index, relative] of outsiders.entries()) {
        const dir = path.join(repo, relative);
        await runGit(repo, ["worktree", "add", "-b", `external-${index}`, dir, "main"]);
        register(`external-${index}`, dir, `external-${index}`);
      }
      db.updateSwarmStatus(swarm.id, "done");
      const result = await engine.reconcileAndGcHistoricalSwarms(repo);
      assert.equal(result.gc[swarm.id], "pending_manual");
      assert.equal(fs.existsSync(safe.workspacePath), false);
      assert.equal(fs.existsSync(path.join(killed.workspacePath, "preserve.ts")), true);
      for (const relative of outsiders) assert.equal(fs.existsSync(path.join(repo, relative)), true);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("preserves unknown ignored files and reports gc_pending_manual on finish", async () => {
    const repo = await initTempRepo();
    fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules\ndist\n.env\n", "utf8");
    await runGit(repo, ["add", "-A"]);
    await runGit(repo, ["commit", "-m", "ignore"]);
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-gcpending-"));
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig("/nonexistent-path") });
    const wm = new WorkspaceManager();
    try {
      const swarm = await engine.createSwarm({ title: "gc pending", repo_root: repo, base_branch: "main" });
      const work = await wm.prepareWorkspace(repo, swarm.id, "dev", "share");
      db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: work.workspacePath, worktree_branch: work.worktreeBranch,
      });
      fs.writeFileSync(path.join(work.workspacePath, ".env"), "SECRET=1\n", "utf8");
      fs.mkdirSync(path.join(work.workspacePath, "node_modules", "pkg"), { recursive: true });
      fs.writeFileSync(path.join(work.workspacePath, "node_modules", "pkg", "index.js"), "module.exports=1\n", "utf8");

      await engine.finishSwarm(swarm.id);
      const finished = db.getSwarm(swarm.id)!;
      assert.equal(finished.status, "done");
      assert.equal(finished.gc_status, "pending_manual");
      assert.equal(fs.existsSync(path.join(work.workspacePath, ".env")), true, "unknown ignored secrets must survive");
      const pending = JSON.parse(finished.gc_pending_json ?? "[]") as Array<{ worker_name: string }>;
      assert.ok(pending.some((item) => item.worker_name === "dev"));
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("records multiple merges, serves dual diff while dirty and replayed diff after GC", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-merge-"));
    const config = { ...loadPolySwarmConfig("/nonexistent-path"), requireIndependentReviewForMerge: false };
    const engine = new PolySwarmEngine({ db, config });
    const wm = new WorkspaceManager();
    try {
      const swarm = await engine.createSwarm({ title: "multi merge", repo_root: repo, base_branch: "main" });
      const work = await wm.prepareWorkspace(repo, swarm.id, "dev", "share");
      const worker = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: work.workspacePath, worktree_branch: work.worktreeBranch,
      });

      fs.writeFileSync(path.join(work.workspacePath, "c1.ts"), "export const c1 = 1;\n", "utf8");
      const first = await engine.mergeWorker(swarm.id, "dev");
      assert.equal(first.ok, true, first.message);
      assert.equal(db.listWorkerMergeReceipts(worker.id).length, 1);

      // C2 dirty: receipts exist and the working tree is dirty -> dual view.
      fs.writeFileSync(path.join(work.workspacePath, "c2.ts"), "export const c2 = 2;\n", "utf8");
      const dual = await engine.getWorkerDetail(swarm.id, "dev");
      assert.equal(dual.diff?.mode, "dual");
      assert.notEqual(engine.getDispatchGraph(swarm.id).nodes.find((node) => node.id === "dev")?.state, "merged");

      const second = await engine.mergeWorker(swarm.id, "dev");
      assert.equal(second.ok, true, second.message);
      assert.equal(db.listWorkerMergeReceipts(worker.id).length, 2);
      const snapshot = await engine.getDashboardSnapshot(swarm.id);
      assert.equal(snapshot.deliverables?.dev?.merged_count, 2);
      assert.equal(snapshot.merge_receipts?.filter((r) => r.worker_name === "dev").length, 2);

      await engine.finishSwarm(swarm.id);
      assert.equal(fs.existsSync(work.workspacePath), false);
      const replayed = await engine.getWorkerDetail(swarm.id, "dev");
      assert.equal(replayed.diff?.mode, "replayed");
      assert.equal(replayed.diff?.merged_count, 2);
      assert.ok((replayed.diff?.merged_files ?? []).some((file) => file.includes("c1.ts")));
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("binds an automatic review turn to its assignment and attaches the review to the merge receipt", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-assignment-"));
    const wm = new WorkspaceManager();
    const config = { ...loadPolySwarmConfig("/nonexistent-path"), requireIndependentReviewForMerge: false };
    const engine = new PolySwarmEngine({ db, workspace: wm, config });
    try {
      const swarm = await engine.createSwarm({ title: "review ledger", repo_root: repo, base_branch: "main" });
      const work = await wm.prepareWorkspace(repo, swarm.id, "dev", "share");
      const author = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: work.workspacePath, worktree_branch: work.worktreeBranch,
      });
      const verifier = newNode(engine, swarm.id, "rev", "verifier", repo, { review_of: "dev" });
      fs.writeFileSync(path.join(work.workspacePath, "review.ts"), "ready");
      await wm.commitAllIfDirty(work.workspacePath, "review");
      const head = (await runGit(work.workspacePath, ["rev-parse", "HEAD"])).stdout.trim();
      const original = engine.registry.get.bind(engine.registry);
      engine.registry.get = (id) => id !== "mock" ? original(id) : {
        ...original(id),
        async runTurn(input) {
          const result = await original(id).runTurn(input);
          return { ...result, outputText: `[review_pass] commit: ${head} @coordinator` };
        },
      };
      const { message, woken } = await engine.postMessage({ swarm_id: swarm.id, sender: "dev", text: "[done] @coordinator" });
      assert.deepEqual(woken, ["rev"]);
      const deliverableId = db.getOpenDeliverable(author.id)!.id;
      await waitForCondition(() => db.getOpenDeliverable(author.id)?.state === "approved");
      const [review] = db.listDeliverableReviews(deliverableId);
      const [assignment] = db.listSwarmAssignments(swarm.id, { worker_id: verifier.id });
      const turn = db.getLatestWorkerTurn(swarm.id, "rev");
      assert.equal(turn?.trigger_seq, message.seq);
      assert.equal(turn?.assignment_id, assignment?.id);
      assert.equal(assignment?.target_deliverable_id, deliverableId);
      assert.equal(assignment?.state, "completed");
      assert.equal(review?.assignment_id, assignment?.id);
      assert.equal(review?.turn_id, turn?.id);
      assert.equal(review?.applied_to_state, 1);
      assert.equal((await engine.mergeWorker(swarm.id, "dev")).ok, true);
      const [receipt] = db.listSwarmMerges(swarm.id);
      assert.equal(receipt?.review_id, review?.id);
      assert.equal((await engine.getDashboardSnapshot(swarm.id)).merge_receipts?.[0]?.review_seq, review?.board_seq);
      db.ensureDraftDeliverable({ worker_id: author.id, swarm_id: swarm.id, start_oid: head, target_ref: "main" });
      const noop = await engine.mergeWorker(swarm.id, "dev");
      assert.equal(noop.already_ancestor, true);
      assert.equal(db.getOpenDeliverable(author.id), null);
      assert.equal(db.listWorkerMergeReceipts(author.id).length, 1);
      assert.equal((await engine.getDashboardSnapshot(swarm.id)).deliverables?.dev?.lifecycle_state, "merged");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("keeps [done] without a new commit out of review before and after a merge", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-empty-draft-"));
    const wm = new WorkspaceManager();
    const config = { ...loadPolySwarmConfig("/nonexistent-path"), requireIndependentReviewForMerge: false };
    const engine = new PolySwarmEngine({ db, workspace: wm, config });
    try {
      const swarm = await engine.createSwarm({ title: "empty draft", repo_root: repo, base_branch: "main" });
      const work = await wm.prepareWorkspace(repo, swarm.id, "dev", "share");
      const worker = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: work.workspacePath, worktree_branch: work.worktreeBranch,
      });
      let step = "";
      const original = engine.registry.get.bind(engine.registry);
      engine.registry.get = (id) => id !== "mock" ? original(id) : {
        ...original(id),
        async runTurn(input) {
          if (step === "commit") await wm.commitAllIfDirty(input.cwd, "actual commit");
          const result = await original(id).runTurn(input);
          return { ...result, outputText: `[done] @coordinator ${step}` };
        },
      };
      const run = async (label: string) => {
        step = label;
        await engine.postMessage({ swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: `@dev ${label}` });
        await waitForCondition(() => db.readBoardTail(swarm.id).some((message) =>
          message.sender === "dev" && message.tag === "done" && message.text.endsWith(` ${label}`)));
      };

      await run("empty");
      assert.equal(db.getOpenDeliverable(worker.id)?.state, "draft");
      assert.equal(db.getOpenDeliverable(worker.id)?.source_oid, null);

      const file = path.join(work.workspacePath, "actual.ts");
      fs.writeFileSync(file, "export {};");
      await run("commit");
      assert.equal(db.getOpenDeliverable(worker.id)?.state, "submitted");
      assert.equal((await engine.mergeWorker(swarm.id, "dev")).ok, true);

      await run("followup");
      const snapshot = await engine.getDashboardSnapshot(swarm.id);
      assert.equal(db.getOpenDeliverable(worker.id), null);
      assert.equal(snapshot.workers.find((item) => item.name === "dev")?.deliverable_state, "merged");
      assert.equal(snapshot.deliverables?.dev?.lifecycle_state, "merged");
      assert.equal(snapshot.dispatch_graph?.nodes.find((node) => node.id === "dev")?.state, "merged");
      assert.equal((await engine.mergeWorker(swarm.id, "dev")).already_ancestor, true);
      assert.equal(db.listWorkerMergeReceipts(worker.id).length, 1);

      fs.appendFileSync(file, "\n// unfinished");
      await run("dirty");
      assert.equal(db.getOpenDeliverable(worker.id)?.state, "draft");
      assert.equal(db.getOpenDeliverable(worker.id)?.source_oid, null);
      assert.equal((await engine.getDashboardSnapshot(swarm.id)).deliverables?.dev?.dirty, true);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("reopenSwarm recreates a GC'd write worktree before the next write turn", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-reopen-"));
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig("/nonexistent-path") });
    const wm = new WorkspaceManager();
    try {
      const swarm = await engine.createSwarm({ title: "reopen", repo_root: repo, base_branch: "main" });
      const work = await wm.prepareWorkspace(repo, swarm.id, "dev", "share");
      db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: work.workspacePath, worktree_branch: work.worktreeBranch,
      });
      await engine.finishSwarm(swarm.id);
      assert.equal(fs.existsSync(work.workspacePath), false);

      const reopened = await engine.reopenSwarm(swarm.id);
      assert.equal(reopened.status, "active");
      await engine.postMessage({
        swarm_id: swarm.id,
        sender: "coordinator",
        channel: "main",
        tag: "brief",
        text: '@dev resume [MOCK:{"text":"@coordinator resumed"}]',
      });
      await waitForCondition(() => engine.db.readBoardTail(swarm.id).some((m) => m.sender === "dev" && m.text.includes("resumed")));
      assert.equal(fs.existsSync(work.workspacePath), true, "write turn must recreate the worktree");
      assert.equal(db.getWorker(swarm.id, "dev")?.state, "waiting");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("does not fabricate active_risks for an already-merged deliverable and marks the graph node merged", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-risks-"));
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig("/nonexistent-path") });
    const wm = new WorkspaceManager();
    try {
      const swarm = await engine.createSwarm({ title: "risks", repo_root: repo, base_branch: "main" });
      const work = await wm.prepareWorkspace(repo, swarm.id, "dev", "share");
      const worker = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: work.workspacePath, worktree_branch: work.worktreeBranch,
      });
      const base = (await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim();
      const src = "a".repeat(40);
      const before = "b".repeat(40);
      const merge = "c".repeat(40);
      db.ensureDraftDeliverable({ worker_id: worker.id, swarm_id: swarm.id, start_oid: base, target_ref: "main" });
      db.submitDeliverableRevision({ worker_id: worker.id, swarm_id: swarm.id, source_oid: src, target_ref: "main" });
      db.recordDeliverableMerge({
        swarm_id: swarm.id, worker_id: worker.id, deliverable_id: db.getOpenDeliverable(worker.id)?.id ?? "",
        repo_key: repo, target_ref: "main", source_oid: src, target_before_oid: before,
        merge_oid: merge, parent1_oid: before, parent2_oid: src, origin: "engine", evidence_quality: "verified",
      });
      // A stale historical fail post must not resurrect a resolved risk.
      db.postBoardMessage({ swarm_id: swarm.id, sender: "reviewer", tag: "review_fail", text: `[review_fail] @dev commit: ${src}` });
      db.postBoardMessage({ swarm_id: swarm.id, sender: "coordinator", tag: "merged", text: `[merged] @dev merged (${merge.slice(0, 7)})` });

      const snapshot = await engine.getDashboardSnapshot(swarm.id);
      assert.ok(!(snapshot.active_risks ?? []).some((risk) => risk.kind === "review_failed"));
      assert.equal(snapshot.deliverables?.dev?.lifecycle_state, "merged");
      const graph = engine.getDispatchGraph(swarm.id);
      const node = graph.nodes.find((n) => n.id === "dev");
      assert.equal(node?.state, "merged");
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("exposes the aligned lifecycle actions over HTTP /api/worker-action with finish_blocked then discard", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-http-"));
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig("/nonexistent-path") });
    const wm = new WorkspaceManager();
    const server = startDashboardHttpServer(engine, 0);
    try {
      if (!server.listening) await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const origin = `http://127.0.0.1:${address.port}`;
      const base = `${origin}/api/worker-action`;
      const post = async (body: Record<string, unknown>) => {
        const response = await fetch(base, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Origin: origin,
            "X-Poly-Swarm-Action-Token": engine.getUiActionToken(),
          },
          body: JSON.stringify(body),
        });
        return { status: response.status, json: (await response.json()) as Record<string, unknown> };
      };

      const swarm = await engine.createSwarm({ title: "http", repo_root: repo, base_branch: "main" });
      const work = await wm.prepareWorkspace(repo, swarm.id, "dev", "share");
      db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: work.workspacePath, worktree_branch: work.worktreeBranch,
      });
      fs.writeFileSync(path.join(work.workspacePath, "h.ts"), "export const h = 1;\n", "utf8");
      await wm.commitAllIfDirty(work.workspacePath, "h");
      const head = (await runGit(work.workspacePath, ["rev-parse", "HEAD"])).stdout.trim();

      const retired = newNode(engine, swarm.id, "old", "author", repo);
      db.ensureDraftDeliverable({ worker_id: retired.id, swarm_id: swarm.id, target_ref: "main" });
      assert.equal((await post({ action: "discard", swarm_id: swarm.id, name: "old", reason: "obsolete" })).status, 200);
      assert.equal(db.listWorkerDeliverables(retired.id).at(-1)?.state, "discarded");
      assert.equal((await post({ action: "retire", swarm_id: swarm.id, name: "old" })).status, 200);
      assert.equal(db.getSeatLifecycle(retired.id)?.seat_state, "retired");
      const replaced = newNode(engine, swarm.id, "replaced", "author", repo);
      assert.equal((await post({ action: "supersede", swarm_id: swarm.id, name: "replaced", replaced_by: "dev" })).status, 200);
      assert.equal(db.getSeatLifecycle(replaced.id)?.seat_state, "superseded");

      for (const options of [
        { discard_unmerged: true },
        { discard_unmerged: [{ worker_name: "dev", reason: " " }] },
        { skip_gc: "false" },
      ]) {
        assert.equal((await post({ action: "finish", swarm_id: swarm.id, ...options })).status, 400);
      }
      const blocked = await post({ action: "finish", swarm_id: swarm.id });
      assert.equal(blocked.status, 409);
      const items = blocked.json.finish_blocked as Array<{ worker_name: string }>;
      assert.ok(Array.isArray(items) && items.some((item) => item.worker_name === "dev"));

      const discarded = await post({
        action: "finish",
        swarm_id: swarm.id,
        discard_unmerged: [{ worker_name: "dev", expected_head: head, reason: "http discard" }],
      });
      assert.equal(discarded.status, 200);
      assert.equal(discarded.json.gc_status, "clean");
      assert.equal(db.getSwarm(swarm.id)?.status, "done");

      const gc = await post({ action: "gc", swarm_id: swarm.id });
      assert.equal(gc.status, 200);
      assert.ok(["clean", "pending_manual", "none"].includes(String(gc.json.status)));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      engine.shutdown();
      db.close();
    }
  });

  it("routes finish/gc/retire/discard through the MCP app_worker_action handler", async () => {
    const repo = await initTempRepo();
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-mcp-"));
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig("/nonexistent-path") });
    const mcp = createPolySwarmMcpServer(engine);
    try {
      const tools = (mcp as unknown as {
        _registeredTools: Record<string, { handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> }>;
      })._registeredTools;
      const handler = tools.app_worker_action!.handler;
      const invoke = (args: Record<string, unknown>) => handler(args, {});

      const swarm = await engine.createSwarm({ title: "mcp", repo_root: repo, base_branch: "main" });
      const worker = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "inherit", workspace_path: repo,
      });
      const src = "d".repeat(40);
      db.ensureDraftDeliverable({ worker_id: worker.id, swarm_id: swarm.id, target_ref: "main" });
      db.submitDeliverableRevision({ worker_id: worker.id, swarm_id: swarm.id, source_oid: src, target_ref: "main" });

      const discard = await invoke({ action: "discard", swarm_id: swarm.id, name: "dev", reason: "mcp discard" });
      assert.ok(!discard.isError, discard.content[0]?.text);
      assert.equal(db.getOpenDeliverable(worker.id), null);

      const retire = await invoke({ action: "retire", swarm_id: swarm.id, name: "dev", reason: "mcp retire" });
      assert.ok(!retire.isError, retire.content[0]?.text);
      assert.equal(db.getSeatLifecycle(worker.id)?.seat_state, "retired");

      const gc = await invoke({ action: "gc", swarm_id: swarm.id });
      assert.ok(!gc.isError, gc.content[0]?.text);

      const wm = new WorkspaceManager();
      const work = await wm.prepareWorkspace(repo, swarm.id, "isolated", "share");
      db.addWorker({
        swarm_id: swarm.id, name: "isolated", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: work.workspacePath, worktree_branch: work.worktreeBranch,
      });
      fs.writeFileSync(path.join(work.workspacePath, "preserve.ts"), "unmerged");
      await wm.commitAllIfDirty(work.workspacePath, "mcp feature");
      const head = (await runGit(work.workspacePath, ["rev-parse", "HEAD"])).stdout.trim();
      const blocked = await invoke({ action: "finish", swarm_id: swarm.id });
      assert.equal(blocked.isError, true);
      assert.equal(JSON.parse(blocked.content[0]!.text).finish_blocked[0].head_sha, head);
      const finish = await invoke({
        action: "finish", swarm_id: swarm.id, skip_gc: true,
        discard_unmerged: [{ worker_name: "isolated", expected_head: head, reason: "mcp explicit discard" }],
      });
      assert.ok(!finish.isError, finish.content[0]?.text);
      assert.match(finish.content[0]!.text, /skipped/);
      assert.equal(db.getSwarm(swarm.id)?.status, "done");
      assert.equal(fs.existsSync(work.workspacePath), true, "skip_gc keeps the worktree");
      const cleanup = await invoke({ action: "gc", swarm_id: swarm.id, name: "isolated" });
      assert.ok(!cleanup.isError, cleanup.content[0]?.text);
      assert.equal(fs.existsSync(work.workspacePath), false);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("reconcileAndGcHistoricalSwarms prunes empty managed sw-* folders while keeping unregistered sw-other and pr* untouched", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const db = new PolySwarmDB(makeTempDir("poly-lifecycle-prune-"));
    const config = { ...loadPolySwarmConfig("/nonexistent-path"), requireIndependentReviewForMerge: false };
    const engine = new PolySwarmEngine({ db, config });
    try {
      const swarm = await engine.createSwarm({ title: "prune-me", repo_root: repo, base_branch: "main" });
      const prep = await wm.prepareWorkspace(repo, swarm.id, "seat", "share");
      db.addWorker({
        swarm_id: swarm.id, name: "seat", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: prep.workspacePath, worktree_branch: prep.worktreeBranch,
      });
      fs.writeFileSync(path.join(prep.workspacePath, "work.ts"), "export const x = 1;\n", "utf8");
      await wm.commitAllIfDirty(prep.workspacePath, "merged work");
      await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, { targetBranch: "main" });
      db.updateSwarmStatus(swarm.id, "done");

      // Unregistered `sw-foreign` and non-sw `.poly-swarm/pr1-fix` must stay untouched.
      const foreign = await wm.prepareWorkspace(repo, "sw-foreign", "other", "share");
      const prDir = path.join(repo, ".poly-swarm", "pr1-fix");
      fs.mkdirSync(prDir, { recursive: true });
      fs.writeFileSync(path.join(prDir, "keep.txt"), "keep\n", "utf8");

      const res = await engine.reconcileAndGcHistoricalSwarms(repo);
      assert.equal(res.gc[swarm.id], "clean");
      assert.equal(fs.existsSync(prep.workspacePath), false);
      assert.equal(fs.existsSync(path.join(repo, ".poly-swarm", "worktrees", swarm.id)), false);
      assert.equal(fs.existsSync(foreign.workspacePath), true);
      assert.equal(fs.existsSync(path.join(prDir, "keep.txt")), true);
    } finally {
      engine.shutdown();
      db.close();
    }
  });
});
