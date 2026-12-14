import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  assertIgnoredFileOnDisk,
  runGit,
  WorkspaceManager,
  WorkspaceSnapshot,
} from "../src/core/worktree.js";

const tmpDirs: string[] = [];

async function configureFixtureAuthor(dir: string): Promise<void> {
  await runGit(dir, ["config", "--local", "user.name", "Poly Test"]);
  await runGit(dir, ["config", "--local", "user.email", "poly@example.com"]);
}

async function initTempRepo(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-wt-"));
  tmpDirs.push(dir);
  await runGit(dir, ["init", "-b", "main"]);
  await configureFixtureAuthor(dir);
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n", "utf8");
  fs.writeFileSync(path.join(dir, "shared.txt"), "line1\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "initial"]);
  return dir;
}

async function commitGitignore(repo: string, lines: string[]): Promise<void> {
  fs.writeFileSync(path.join(repo, ".gitignore"), `${lines.join("\n")}\n`, "utf8");
  await runGit(repo, ["add", ".gitignore"]);
  await runGit(repo, ["commit", "-m", "chore: ignore local artifacts"]);
}

async function headOid(dir: string): Promise<string> {
  return (await runGit(dir, ["rev-parse", "HEAD"])).stdout.trim();
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WorkspaceManager (git worktree & readonly guard)", () => {
  it("creates isolated share worktree, excludes managed artifacts, collects diff, and merges", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();

    const prep = await wm.prepareWorkspace(repo, "sw-test01", "author1", "share");
    assert.ok(prep.worktreeBranch);
    assert.ok(fs.existsSync(prep.workspacePath));

    // Main repo status stays clean because the managed worktree is excluded.
    const mainStatus = await runGit(repo, ["status", "--porcelain"]);
    assert.equal(mainStatus.stdout.trim(), "");

    fs.writeFileSync(path.join(prep.workspacePath, "feature.ts"), "export const ok = true;\n", "utf8");
    const diff = await wm.collectDiff(prep.workspacePath, "main");
    assert.ok(diff.files.includes("feature.ts"));

    const mergeRes = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath);
    assert.equal(mergeRes.ok, true);
    assert.ok(fs.existsSync(path.join(repo, "feature.ts")));

    await wm.cleanupWorkspace(repo, prep.workspacePath, "share", prep.worktreeBranch);
    assert.equal(fs.existsSync(prep.workspacePath), false);
  });

  it("upgrades legacy excludes and keeps the project config visible to Git", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const exclude = path.join(repo, ".git", "info", "exclude");
    fs.writeFileSync(exclude, "# keep\n/notes/\n.poly-swarm/\n/.poly-swarm\n/.poly-swarm/worktrees/\n.poly-swarm/worktrees/\n");

    await wm.prepareWorkspace(repo, "sw-exclude", "shared", "share");
    const afterFirst = fs.readFileSync(exclude, "utf8");
    await wm.prepareWorkspace(repo, "sw-exclude", "clone", "branch");
    assert.equal(fs.readFileSync(exclude, "utf8"), afterFirst);
    assert.deepEqual(afterFirst.trimEnd().split("\n"), [
      "# keep", "/notes/", ".poly-swarm/worktrees/", ".poly-swarm/clones/",
    ]);
    fs.writeFileSync(path.join(repo, ".poly-swarm", "config.json"), "{}\n");
    const status = await runGit(repo, ["status", "--porcelain", "-uall"]);
    assert.equal(status.stdout.trim(), "?? .poly-swarm/config.json");
  });

  for (const mode of ["share", "branch"] as const) {
    it(`refuses ${mode} workspace preparation through a redirected parent`, async () => {
      const repo = await initTempRepo();
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "poly-wt-outside-"));
      tmpDirs.push(outside);
      const seat = path.join(outside, "seat");
      fs.mkdirSync(seat);
      const marker = path.join(seat, "keep.txt");
      fs.writeFileSync(marker, "outside\n");
      const parent = path.join(repo, ".poly-swarm", mode === "share" ? "worktrees" : "clones");
      fs.mkdirSync(parent, { recursive: true });
      fs.symlinkSync(outside, path.join(parent, "sw-redirected"), "dir");

      await assert.rejects(new WorkspaceManager().prepareWorkspace(repo, "sw-redirected", "seat", mode), /symbolic link/);
      assert.equal(fs.readFileSync(marker, "utf8"), "outside\n");
    });

    it(`rechecks the ${mode} boundary after the asynchronous Git probe`, async () => {
      const repo = await initTempRepo();
      const parent = path.join(repo, ".poly-swarm", mode === "share" ? "worktrees" : "clones", "sw-prepare-race");
      const seat = path.join(parent, "seat");
      fs.mkdirSync(seat, { recursive: true });
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "poly-wt-outside-"));
      tmpDirs.push(outside);
      fs.mkdirSync(path.join(outside, "seat"));
      const marker = path.join(outside, "seat", "keep.txt");
      fs.writeFileSync(marker, "outside\n");
      class SwappedWorkspaceManager extends WorkspaceManager {
        override async isGitRepo(dir: string): Promise<boolean> {
          if (dir !== seat) return super.isGitRepo(dir);
          fs.renameSync(parent, `${parent}-original`);
          fs.symlinkSync(outside, parent, "dir");
          return false;
        }
      }

      await assert.rejects(new SwappedWorkspaceManager().prepareWorkspace(repo, "sw-prepare-race", "seat", mode), /symbolic link/);
      assert.equal(fs.readFileSync(marker, "utf8"), "outside\n");
    });
  }

  it("keeps the source commit object independent of the write seat's local clone", async () => {
    const repo = await initTempRepo();
    const sourceOid = await headOid(repo);
    const manager = new WorkspaceManager();
    const { workspacePath } = await manager.prepareWorkspace(repo, "sw-independent-clone", "author", "branch");
    assert.equal(manager.verifiedManagedClone(repo, "sw-independent-clone", "author", workspacePath), fs.realpathSync(workspacePath));
    assert.throws(() => manager.verifiedManagedClone(repo, "sw-independent-clone", "second-author", workspacePath));
    // A transfer may repack loose source objects. Neither form should share storage.
    const objectIds = (root: string) => {
      const objects = path.join(root, ".git", "objects");
      return fs.readdirSync(objects, { recursive: true, encoding: "utf8" }).flatMap(file => {
        const stat = fs.statSync(path.join(objects, file), { bigint: true });
        return stat.isFile() ? [String(stat.dev) + ":" + String(stat.ino)] : [];
      });
    };
    const source = new Set(objectIds(repo));
    const copies = objectIds(workspacePath);
    assert.ok(copies.length && copies.every(id => !source.has(id)));
    assert.equal(await headOid(workspacePath), sourceOid);
  });

  it("merges successive clone tips without creating or overwriting a same-named primary branch", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-clone-refresh", "seat", "branch");
    await configureFixtureAuthor(prep.workspacePath);
    const branch = prep.worktreeBranch!;
    const initial = await headOid(repo);
    for (const file of ["first.txt", "second.txt"]) {
      if (file === "second.txt") await runGit(repo, ["branch", branch, initial]);
      fs.writeFileSync(path.join(prep.workspacePath, file), `${file}\n`);
      await wm.commitAllIfDirty(prep.workspacePath, `add ${file}`);
      const source = await headOid(prep.workspacePath);
      const result = await wm.mergeWorkerBranch(repo, branch, prep.workspacePath);
      assert.equal(result.ok, true, result.message);
      assert.equal(result.parent2_oid, source);
      assert.equal(fs.readFileSync(path.join(repo, file), "utf8"), `${file}\n`);
      assert.equal((await runGit(repo, ["branch", "--list", "--format=%(objectname)", branch])).stdout.trim(),
        file === "first.txt" ? "" : initial);
    }
  });

  it("blocks both merge paths through a linked checkout while another process owns the Git common lock", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const worker = await wm.prepareWorkspace(repo, "sw-lock-source", "seat", "share");
    const target = await wm.prepareWorkspace(repo, "sw-lock-target", "seat", "share");
    const branch = worker.worktreeBranch!;
    const targetHead = await headOid(target.workspacePath);
    const lock = path.join(repo, ".git", "poly-swarm-merge.lock");
    fs.writeFileSync(path.join(worker.workspacePath, "new.txt"), "change\n");
    await wm.commitAllIfDirty(worker.workspacePath, "source change");
    const source = await headOid(worker.workspacePath);

    const holder = spawn(process.execPath, ["-e", `
      const fs = require('node:fs');
      const path = require('node:path');
      const lock = process.argv[1];
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, 'owner-70e61d12-9a0a-4bee-bb88-067a62e17811.json'), JSON.stringify({
        pid: process.pid, hostname: require('node:os').hostname(), createdAt: Date.now() - 86_400_000,
      }));
      process.stdout.write('ready');
      process.stdin.resume();
    `, lock], { stdio: ["pipe", "pipe", "inherit"] });
    const exited = once(holder, "exit");
    try {
      await Promise.race([
        once(holder.stdout, "data"),
        exited.then(() => { throw new Error("Lock fixture exited before acquiring the lock"); }),
      ]);
      for (const expectedSha of [undefined, source]) {
        const result = await wm.mergeWorkerBranch(target.workspacePath, branch, worker.workspacePath, { expectedSha });
        assert.equal(result.ok, false, result.message);
        assert.match(result.message, /merge lock.*in progress/i);
        assert.equal(await headOid(target.workspacePath), targetHead);
      }
      assert.ok(fs.existsSync(lock));
    } finally {
      holder.stdin.end();
      assert.deepEqual(await exited, [0, null]);
    }

    const result = await wm.mergeWorkerBranch(target.workspacePath, branch, worker.workspacePath, { expectedSha: source });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.parent2_oid, source);
    assert.equal(fs.existsSync(lock), false);
  });

  it("recovers an expired empty lock and releases it when final authorization throws", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const worker = await wm.prepareWorkspace(repo, "sw-lock-expired", "seat", "share");
    const branch = worker.worktreeBranch!;
    fs.writeFileSync(path.join(worker.workspacePath, "new.txt"), "change\n");
    await wm.commitAllIfDirty(worker.workspacePath, "source change");
    const lock = path.join(repo, ".git", "poly-swarm-merge.lock");
    fs.mkdirSync(lock);
    const old = new Date(Date.now() - 86_400_000);
    fs.utimesSync(lock, old, old);
    const head = await headOid(repo);

    await assert.rejects(wm.mergeWorkerBranch(repo, branch, worker.workspacePath, {
      beforeMerge: () => {
        const owner = fs.readdirSync(lock).find((file) => file.endsWith(".json"));
        assert.ok(owner);
        const metadata = JSON.parse(fs.readFileSync(path.join(lock, owner), "utf8"));
        assert.equal(metadata.pid, process.pid);
        assert.ok(metadata.createdAt > old.getTime());
        throw new Error("review changed");
      },
    }), /review changed/);
    assert.equal(await headOid(repo), head);
    assert.equal(fs.existsSync(lock), false);
  });

  it("serializes real merge processes and preserves an interrupted write lock for inspection", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const first = await wm.prepareWorkspace(repo, "sw-lock-wave-1", "first", "share");
    const second = await wm.prepareWorkspace(repo, "sw-lock-wave-2", "second", "branch");
    await configureFixtureAuthor(second.workspacePath);
    fs.writeFileSync(path.join(first.workspacePath, "first.txt"), "first\n");
    await wm.commitAllIfDirty(first.workspacePath, "first change");
    fs.writeFileSync(path.join(second.workspacePath, "second.txt"), "second\n");
    const lock = path.join(repo, ".git", "poly-swarm-merge.lock");
    const secondHead = await headOid(second.workspacePath);
    const mergeSecond = (interrupt = false) => JSON.parse(execFileSync(process.execPath, [
      "--experimental-strip-types", "--input-type=module", "-e", `
        import { WorkspaceManager } from ${JSON.stringify(new URL("../src/core/worktree.ts", import.meta.url).href)};
        const [repo, branch, workspace, interrupt] = process.argv.slice(1);
        const result = await new WorkspaceManager().mergeWorkerBranch(repo, branch, workspace, {
          beforeMerge: () => { if (interrupt === 'true') process.exit(42); },
        });
        process.stdout.write(JSON.stringify(result));
      `, repo, second.worktreeBranch!, second.workspacePath, String(interrupt),
    ], { encoding: "utf8", timeout: 10_000 }));

    const firstResult = await wm.mergeWorkerBranch(repo, first.worktreeBranch!, first.workspacePath, {
      beforeMerge: () => {
        const blocked = mergeSecond();
        assert.equal(blocked.ok, false, blocked.message);
        assert.match(blocked.message, /merge lock.*in progress/i);
      },
    });
    assert.equal(firstResult.ok, true, firstResult.message);
    assert.equal(await headOid(second.workspacePath), secondHead, "a blocked clone must not auto-commit");
    assert.equal(fs.existsSync(lock), false);

    assert.throws(() => mergeSecond(true), { status: 42 });
    const blockedAfterExit = mergeSecond();
    assert.equal(blockedAfterExit.ok, false, blockedAfterExit.message);
    assert.equal(await headOid(repo), firstResult.merge_oid);
    const files = fs.readdirSync(lock);
    const marker = files.find((file) => file.endsWith(".in-progress"));
    assert.ok(marker);
    assert.ok(files.includes(marker.slice(0, -".in-progress".length)));
    // This fixture exited synchronously before spawning Git; it is safe to
    // acknowledge the interruption and allow the dead owner to be reaped.
    fs.unlinkSync(path.join(lock, marker));

    const secondResult = mergeSecond();
    assert.equal(secondResult.ok, true, secondResult.message);
    assert.equal(secondResult.parent1_oid, firstResult.merge_oid);
    assert.equal(secondResult.parent2_oid, await headOid(second.workspacePath));
    assert.equal(fs.existsSync(lock), false);
  });

  it("detects and rolls back unauthorized writes by readonly verifiers", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();

    // Existing uncommitted edits (both tracked & untracked) that verifier did NOT make
    fs.writeFileSync(path.join(repo, "README.md"), "hello-existing\n", "utf8");
    fs.writeFileSync(path.join(repo, "notes.txt"), "keep-my-notes\n", "utf8");
    const snap = await wm.snapshotStatus(repo);

    // Unauthorized writes AND pre-dirty file tampering/deletion during verifier turn
    fs.writeFileSync(path.join(repo, "evil.txt"), "bad\n", "utf8");
    fs.writeFileSync(path.join(repo, "shared.txt"), "tampered\n", "utf8");
    fs.writeFileSync(path.join(repo, "README.md"), "verifier-overwrote\n", "utf8");
    fs.rmSync(path.join(repo, "notes.txt"));

    const rollback = await wm.detectAndRollbackUnauthorizedWrites(repo, snap);
    assert.ok(rollback.reverted.includes("evil.txt"));
    assert.ok(rollback.reverted.includes("shared.txt"));
    assert.ok(rollback.reverted.includes("README.md"));
    assert.ok(rollback.reverted.includes("notes.txt"));
    assert.deepEqual(rollback.unreverted, []);
    assert.equal(fs.existsSync(path.join(repo, "evil.txt")), false);
    assert.equal(fs.readFileSync(path.join(repo, "shared.txt"), "utf8"), "line1\n");
    assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), "hello-existing\n");
    assert.equal(fs.readFileSync(path.join(repo, "notes.txt"), "utf8"), "keep-my-notes\n");
  });

  it("merges only the reviewed HEAD into the target branch and never commits dirty reviewed work", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const { workspacePath, worktreeBranch } = await wm.prepareWorkspace(repo, "sw-reviewed", "dev", "share");
    const branch = worktreeBranch!;
    const head = async (dir: string) => (await runGit(dir, ["rev-parse", "HEAD"])).stdout.trim();
    const base = await head(repo);
    fs.writeFileSync(path.join(workspacePath, "reviewed.txt"), "reviewed\n");
    await wm.commitAllIfDirty(workspacePath, "reviewed change");
    const reviewed = await head(workspacePath);
    const opts = { targetBranch: "main", expectedSha: reviewed };

    const wrongTarget = await wm.mergeWorkerBranch(repo, branch, workspacePath, { ...opts, targetBranch: "release" });
    assert.equal(wrongTarget.ok, false);
    assert.match(wrongTarget.message, /does not match target branch 'release'/);
    assert.equal(await wm.getCurrentBranch(repo), "main");

    fs.writeFileSync(path.join(workspacePath, "unreviewed file.txt"), "unreviewed\n");
    const diff = await wm.collectDiff(workspacePath, "main");
    assert.equal(diff.head_sha, reviewed.slice(0, diff.head_sha?.length));
    assert.equal(diff.target_branch, "main");
    assert.equal(diff.dirty, true);
    assert.deepEqual(diff.dirty_files, ["unreviewed file.txt"]);
    const dirty = await wm.mergeWorkerBranch(repo, branch, workspacePath, opts);
    assert.equal(dirty.ok, false);
    assert.match(dirty.message, /uncommitted changes/);
    assert.equal(await head(workspacePath), reviewed);
    assert.equal(fs.readFileSync(path.join(workspacePath, "unreviewed file.txt"), "utf8"), "unreviewed\n");

    await wm.commitAllIfDirty(workspacePath, "changed after review");
    const stale = await wm.mergeWorkerBranch(repo, branch, workspacePath, opts);
    assert.equal(stale.ok, false);
    assert.match(stale.message, /does not match expected SHA/);
    assert.equal(await head(repo), base);
    assert.equal(fs.existsSync(path.join(repo, "reviewed.txt")), false);

    const latest = await head(workspacePath);
    const tooShort = await wm.mergeWorkerBranch(repo, branch, workspacePath, {
      ...opts, expectedSha: latest.slice(0, 1),
    });
    assert.equal(tooShort.ok, false);
    assert.match(tooShort.message, /does not match expected SHA/);
    assert.equal(await head(repo), base);
    const merged = await wm.mergeWorkerBranch(repo, branch, workspacePath, {
      ...opts, expectedSha: latest.slice(0, 12),
    });
    assert.equal(merged.ok, true, merged.message);
    assert.equal((await runGit(repo, ["rev-parse", "HEAD^2"])).stdout.trim(), latest);
    assert.equal(fs.readFileSync(path.join(repo, "reviewed.txt"), "utf8"), "reviewed\n");
  });

  it("reports oversized (>2MiB) pre-dirty modifications and deletions as unreverted instead of silently passing or misreporting", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const bigMod = path.join(repo, "big-mod.bin");
    const bigDel = path.join(repo, "big-del.bin");
    fs.writeFileSync(bigMod, Buffer.alloc(2 * 1024 * 1024 + 64, 0x41));
    fs.writeFileSync(bigDel, Buffer.alloc(2 * 1024 * 1024 + 64, 0x42));

    const snap = await wm.snapshotStatus(repo);
    assert.equal(snap.get("big-mod.bin")?.content, undefined);
    assert.equal(snap.get("big-del.bin")?.content, undefined);

    fs.writeFileSync(bigMod, Buffer.alloc(2 * 1024 * 1024 + 64, 0x43));
    fs.rmSync(bigDel);

    const rollback = await wm.detectAndRollbackUnauthorizedWrites(repo, snap);
    assert.deepEqual(rollback.reverted, []);
    assert.ok(rollback.unreverted.includes("big-mod.bin"));
    assert.ok(rollback.unreverted.includes("big-del.bin"));
  });

  it("returns full 40-char merge receipts and detects already-ancestor merges without fabricating commits", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-receipt", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "a.txt"), "a\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "add a");
    const source = await headOid(prep.workspacePath);
    const targetBefore = await headOid(repo);

    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);
    assert.equal(merged.source_oid, source);
    assert.equal(merged.target_before_oid, targetBefore);
    assert.equal(merged.parent1_oid, targetBefore);
    assert.equal(merged.parent2_oid, source);
    assert.equal(merged.merge_oid?.length, 40);
    assert.equal(merged.merged_commit?.length, 7);
    assert.equal(await headOid(repo), merged.merge_oid);
    const parentsLine = (await runGit(repo, [
      "rev-list",
      "--parents",
      "-n",
      "1",
      merged.merge_oid!,
    ])).stdout.trim().split(/\s+/);
    assert.deepEqual(parentsLine, [merged.merge_oid, merged.parent1_oid, merged.parent2_oid]);

    const again = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(again.ok, true, again.message);
    assert.equal(again.already_ancestor, true);
    assert.equal(again.merge_oid, undefined);
    assert.equal(again.source_oid, source);
    assert.equal(again.target_before_oid, merged.merge_oid);
    assert.equal(await headOid(repo), merged.merge_oid);
  });

  it("replays only the worker's own merge and never leaks concurrent target-branch commits", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-replay", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "mine.txt"), "mine\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "worker change");

    // Another author lands an unrelated commit on main between branch and merge.
    fs.writeFileSync(path.join(repo, "other.txt"), "other\n", "utf8");
    await runGit(repo, ["add", "other.txt"]);
    await runGit(repo, ["commit", "-m", "other author"]);

    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);
    const receipts = [
      {
        merge_oid: merged.merge_oid!,
        parent1_oid: merged.parent1_oid!,
        source_oid: merged.source_oid,
      },
    ];

    const replayed = await wm.collectReplayAndLiveDiff({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      baseBranch: "main",
      receipts,
    });
    assert.equal(replayed.mode, "replayed");
    assert.equal(replayed.merged_count, 1);
    assert.ok(replayed.files.includes("mine.txt"));
    assert.equal(replayed.files.includes("other.txt"), false);
    assert.ok(replayed.merged_files?.includes("mine.txt"));
    assert.equal(replayed.merged_files?.includes("other.txt"), false);
    assert.match(replayed.patch_preview, /mine\.txt/);
    assert.doesNotMatch(replayed.patch_preview, /other\.txt/);

    // Replay must survive the seat directory being recycled.
    fs.rmSync(prep.workspacePath, { recursive: true, force: true });
    const afterCleanup = await wm.collectReplayAndLiveDiff({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      baseBranch: "main",
      receipts,
    });
    assert.equal(afterCleanup.mode, "replayed");
    assert.ok(afterCleanup.files.includes("mine.txt"));
    assert.equal(afterCleanup.files.includes("other.txt"), false);
  });

  it("returns a dual diff when the retained seat has fresh unmerged work after a merge", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-dual", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "merged-one.txt"), "one\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "first change");
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);

    fs.writeFileSync(path.join(prep.workspacePath, "fresh.txt"), "fresh\n", "utf8");
    const dual = await wm.collectReplayAndLiveDiff({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      baseBranch: "main",
      receipts: [
        {
          merge_oid: merged.merge_oid!,
          parent1_oid: merged.parent1_oid!,
          source_oid: merged.source_oid,
        },
      ],
    });
    assert.equal(dual.mode, "dual");
    assert.ok(dual.files.includes("fresh.txt"));
    assert.equal(dual.files.includes("merged-one.txt"), false);
    assert.equal(dual.merged_count, 1);
    assert.ok(dual.merged_files?.includes("merged-one.txt"));
    assert.match(dual.merged_patch_preview ?? "", /merged-one\.txt/);
  });

  it("safely GCs a fully merged seat that only holds rebuildable ignored artifacts", async () => {
    const repo = await initTempRepo();
    await commitGitignore(repo, ["node_modules/", "dist/", "*.tsbuildinfo"]);
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-gc", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "done.txt"), "done\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "final change");
    const seatHead = await headOid(prep.workspacePath);
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);

    fs.mkdirSync(path.join(prep.workspacePath, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(prep.workspacePath, "node_modules", "pkg", "index.js"), "x\n");
    fs.mkdirSync(path.join(prep.workspacePath, "node_modules", ".pnpm", "store"), { recursive: true });
    fs.writeFileSync(path.join(prep.workspacePath, "node_modules", ".pnpm", "store", "i.js"), "z\n");
    fs.mkdirSync(path.join(prep.workspacePath, "node_modules", ".bin"), { recursive: true });
    fs.writeFileSync(path.join(prep.workspacePath, "node_modules", ".bin", "tsc"), "#!/bin/sh\n");
    fs.writeFileSync(path.join(prep.workspacePath, "node_modules", ".package-lock.json"), "{}\n");
    fs.mkdirSync(path.join(prep.workspacePath, "dist"), { recursive: true });
    fs.writeFileSync(path.join(prep.workspacePath, "dist", "bundle.js"), "y\n");
    fs.writeFileSync(path.join(prep.workspacePath, "tsconfig.tsbuildinfo"), "{}\n");

    const gc = await wm.safeGcWorktree({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "share",
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "main",
    });
    assert.equal(gc.status, "clean", gc.reason);
    assert.equal(fs.existsSync(prep.workspacePath), false);
    const branchStillExists = await runGit(repo, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${prep.worktreeBranch}`,
    ]).then(
      () => true,
      () => false,
    );
    assert.equal(branchStillExists, false);
  });

  it("retries a pinned merged seat ref after checkout removal, never pruning unrelated registrations", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const seat = await wm.prepareWorkspace(repo, "sw-retry", "dev", "share");
    const params = { repoRoot: repo, workspacePath: seat.workspacePath, mode: "share" as const,
      expectedBranch: seat.worktreeBranch!, expectedHeadOid: await headOid(repo), targetRef: "main" };
    const other = path.join(repo, "outside");
    await runGit(repo, ["worktree", "add", "--detach", other, "main"]);
    fs.rmSync(other, { recursive: true });
    await runGit(repo, ["worktree", "remove", seat.workspacePath]);
    const ref = `refs/heads/${params.expectedBranch}`;
    const result = await wm.safeGcWorktree(params);
    assert.equal(result.status, "clean", result.reason);
    assert.equal((await runGit(repo, ["branch", "--list", params.expectedBranch])).stdout, "");
    assert.ok((await runGit(repo, ["worktree", "list", "--porcelain"])).stdout.includes("/outside\n"));
    assert.equal((await wm.safeGcWorktree(params)).status, "clean");
    await runGit(repo, ["branch", params.expectedBranch, "main"]);
    for (const overrides of [{ expectedHeadOid: null }, { expectedHeadOid: "1".repeat(40) },
      { targetRef: "missing" }, { expectedBranch: "main" }, { workspacePath: `${seat.workspacePath}-other` }]) {
      assert.equal((await wm.safeGcWorktree({ ...params, ...overrides })).status, "pending_manual");
    }
    const occupied = path.join(repo, "occupied");
    await runGit(repo, ["worktree", "add", occupied, params.expectedBranch]);
    assert.equal((await wm.safeGcWorktree(params)).status, "pending_manual");
    await runGit(repo, ["worktree", "remove", occupied]);
    const raced = await wm.safeGcWorktree({ ...params, beforeRefDelete: () => {
      execFileSync("git", ["worktree", "add", "-q", occupied, params.expectedBranch], { cwd: repo });
    } });
    assert.equal(raced.status, "pending_manual", "a new checkout must protect the branch");
    assert.equal(await headOid(occupied), params.expectedHeadOid);
    await runGit(repo, ["worktree", "remove", occupied]);
    await runGit(repo, ["symbolic-ref", ref, "refs/heads/main"]);
    assert.equal((await wm.safeGcWorktree(params)).status, "pending_manual");
    assert.equal(await headOid(repo), params.expectedHeadOid);
    assert.equal((await runGit(repo, ["symbolic-ref", ref])).stdout.trim(), "refs/heads/main");
  });

  it("restores the exact seat tip if another checkout takes it during the ref transaction", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const seat = await wm.prepareWorkspace(repo, "sw-race", "dev", "share");
    const tip = await headOid(repo);
    const ref = `refs/heads/${seat.worktreeBranch}`;
    const other = path.join(repo, "other");
    await runGit(repo, ["worktree", "add", "--detach", other, "main"]);
    // Move a real linked HEAD after the final worktree scan, while Git holds the ref locks.
    const hook = path.join(repo, ".git", "hooks", "reference-transaction");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, `#!/bin/sh
if test "$1" = prepared && grep -q ' ${"0".repeat(tip.length)} ${ref}$'; then
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
  git -C other -c core.hooksPath=/dev/null symbolic-ref HEAD ${ref}
fi
`, { mode: 0o755 });
    const gc = await wm.safeGcWorktree({ repoRoot: repo, mode: "share", workspacePath: seat.workspacePath,
      expectedBranch: seat.worktreeBranch, expectedHeadOid: tip, targetRef: "main" });
    assert.equal((await runGit(other, ["symbolic-ref", "HEAD"])).stdout.trim(), ref);
    assert.equal(gc.status, "pending_manual");
    assert.equal(await headOid(other), tip);
    assert.equal(await headOid(repo), tip);
  });

  it("never removes a live checkout under the wrong managed name", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const seat = await wm.prepareWorkspace(repo, "sw-owned", "author", "share");
    const moved = `${seat.workspacePath}-other`;
    await runGit(repo, ["worktree", "move", seat.workspacePath, moved]);
    const gc = await wm.safeGcWorktree({ repoRoot: repo, mode: "share", workspacePath: moved,
      expectedBranch: seat.worktreeBranch, expectedHeadOid: await headOid(repo), targetRef: "main" });
    assert.equal(gc.status, "pending_manual");
    assert.equal(fs.existsSync(moved), true);
  });

  it("retains unmerged orphan refs and never deletes a primary ref owned outside a clone", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const share = await wm.prepareWorkspace(repo, "sw-orphan", "dev", "share");
    fs.writeFileSync(path.join(share.workspacePath, "private.txt"), "not merged");
    await wm.commitAllIfDirty(share.workspacePath, "not merged");
    const oid = await headOid(share.workspacePath);
    await runGit(repo, ["worktree", "remove", share.workspacePath]);
    assert.equal((await wm.safeGcWorktree({ repoRoot: repo, mode: "share", workspacePath: share.workspacePath,
      expectedBranch: share.worktreeBranch, expectedHeadOid: oid, targetRef: "main" })).status, "pending_manual");
    assert.equal((await runGit(repo, ["rev-parse", share.worktreeBranch!])).stdout.trim(), oid);
    const clone = await wm.prepareWorkspace(repo, "sw-orphan", "other", "branch");
    await runGit(repo, ["branch", clone.worktreeBranch!, "main"]);
    const result = await wm.safeGcWorktree({ repoRoot: repo, mode: "branch", workspacePath: clone.workspacePath,
      expectedBranch: clone.worktreeBranch, expectedHeadOid: await headOid(repo), targetRef: "main" });
    assert.equal(result.status, "clean", result.reason);
    assert.equal((await runGit(repo, ["rev-parse", clone.worktreeBranch!])).stdout.trim(), await headOid(repo));
  });

  it("keeps the seat intact when ignored secrets, unknown files, escaping symlinks, or a drifted HEAD are present", async () => {
    const repo = await initTempRepo();
    await commitGitignore(repo, [".env.local", "*.tmp", "node_modules", "dist"]);
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-gc-guard", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "done.txt"), "done\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "final change");
    const seatHead = await headOid(prep.workspacePath);
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);
    const baseParams = {
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "share" as const,
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "main",
    };

    fs.writeFileSync(path.join(prep.workspacePath, ".env.local"), "SECRET=1\n", "utf8");
    fs.writeFileSync(path.join(prep.workspacePath, "scratch.tmp"), "scratch\n", "utf8");
    const guarded = await wm.safeGcWorktree(baseParams);
    assert.equal(guarded.status, "pending_manual");
    assert.ok(guarded.unknownIgnored?.includes(".env.local"));
    assert.ok(guarded.unknownIgnored?.includes("scratch.tmp"));
    assert.equal(fs.existsSync(prep.workspacePath), true);

    fs.rmSync(path.join(prep.workspacePath, ".env.local"));
    fs.rmSync(path.join(prep.workspacePath, "scratch.tmp"));

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "poly-outside-"));
    tmpDirs.push(outside);
    fs.writeFileSync(path.join(outside, "keep.txt"), "keep\n", "utf8");
    fs.symlinkSync(outside, path.join(prep.workspacePath, "node_modules"), "dir");
    const symlinked = await wm.safeGcWorktree(baseParams);
    assert.equal(symlinked.status, "pending_manual");
    assert.ok(symlinked.unknownIgnored?.includes("node_modules"));
    assert.equal(fs.existsSync(path.join(outside, "keep.txt")), true);
    assert.equal(fs.existsSync(prep.workspacePath), true);
    fs.unlinkSync(path.join(prep.workspacePath, "node_modules"));

    const drifted = await wm.safeGcWorktree({
      ...baseParams,
      expectedHeadOid: "0".repeat(40),
    });
    assert.equal(drifted.status, "pending_manual");
    assert.match(drifted.reason ?? "", /drifted/i);
    assert.equal(fs.existsSync(prep.workspacePath), true);

    const unknownHead = await wm.safeGcWorktree({
      ...baseParams,
      expectedBranch: "some-other-branch",
    });
    assert.equal(unknownHead.status, "pending_manual");
    assert.equal(fs.existsSync(prep.workspacePath), true);
  });

  it("recreates a recycled seat with its branch when reopening a done swarm", async () => {
    const repo = await initTempRepo();
    await commitGitignore(repo, ["node_modules/", "dist/"]);
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-reopen", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "kept.txt"), "kept\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "kept change");
    const seatHead = await headOid(prep.workspacePath);
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);

    const gc = await wm.safeGcWorktree({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "share",
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "main",
    });
    assert.equal(gc.status, "clean", gc.reason);
    assert.equal(fs.existsSync(prep.workspacePath), false);

    const reopened = await wm.ensureWorktreeExistsForReopen({
      repoRoot: repo,
      swarmId: "sw-reopen",
      workerName: "w1",
      mode: "share",
      worktreeBranch: prep.worktreeBranch,
      baseBranch: "main",
    });
    assert.equal(reopened.workspacePath, prep.workspacePath);
    assert.equal(reopened.worktreeBranch, prep.worktreeBranch);
    assert.equal(await wm.getCurrentBranch(reopened.workspacePath), prep.worktreeBranch);
    assert.equal(fs.readFileSync(path.join(reopened.workspacePath, "kept.txt"), "utf8"), "kept\n");
  });

  it("refuses GC when a rebuildable directory hides nested secrets or unknown files", async () => {
    const repo = await initTempRepo();
    await commitGitignore(repo, ["dist/", "node_modules/"]);
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-nested", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "done.txt"), "done\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "done");
    const seatHead = await headOid(prep.workspacePath);
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);

    const distDir = path.join(prep.workspacePath, "dist");
    fs.mkdirSync(path.join(distDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(distDir, "bundle.js"), "ok\n");
    fs.writeFileSync(path.join(distDir, ".env.local"), "SECRET=1\n");
    fs.writeFileSync(path.join(distDir, "assets", "server.key"), "KEY\n");
    fs.mkdirSync(path.join(prep.workspacePath, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(prep.workspacePath, "node_modules", "pkg", "credentials.key"), "KEY\n");
    fs.writeFileSync(path.join(prep.workspacePath, "node_modules", "pkg", "local.env"), "SECRET=1\n");
    fs.writeFileSync(path.join(prep.workspacePath, "node_modules", "pkg", "local.env-prod"), "SECRET=2\n");

    const gc = await wm.safeGcWorktree({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "share",
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "main",
    });
    assert.equal(gc.status, "pending_manual");
    assert.ok(gc.unknownIgnored?.some((p) => p.endsWith("dist/.env.local")), JSON.stringify(gc.unknownIgnored));
    assert.ok(gc.unknownIgnored?.some((p) => p.endsWith("dist/assets/server.key")));
    assert.ok(gc.unknownIgnored?.some((p) => p.endsWith("node_modules/pkg/local.env")));
    assert.ok(gc.unknownIgnored?.some((p) => p.endsWith("node_modules/pkg/local.env-prod")));
    assert.equal(
      fs.existsSync(path.join(prep.workspacePath, "node_modules", "pkg", "local.env-prod")),
      true,
    );
    assert.equal(fs.existsSync(path.join(distDir, ".env.local")), true);
    assert.equal(fs.existsSync(path.join(distDir, "assets", "server.key")), true);
    assert.equal(fs.existsSync(path.join(prep.workspacePath, "node_modules", "pkg", "local.env")), true);
    assert.equal(fs.existsSync(prep.workspacePath), true);
  });

  it("refuses GC when the workspace path is reached through an escaping symlink", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-symlink", "w1", "branch");
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "poly-symlink-out-"));
    tmpDirs.push(outside);
    fs.writeFileSync(path.join(outside, "keep.txt"), "keep\n", "utf8");
    fs.rmSync(prep.workspacePath, { recursive: true, force: true });
    fs.symlinkSync(outside, prep.workspacePath, "dir");

    const gc = await wm.safeGcWorktree({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "branch",
      targetRef: "main",
    });
    assert.equal(gc.status, "pending_manual");
    assert.match(gc.reason ?? "", /symlink|escapes/i);
    assert.equal(fs.existsSync(path.join(outside, "keep.txt")), true);
  });

  it("refuses GC when the target ref cannot be resolved", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-badref", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "done.txt"), "done\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "done");
    await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });

    const gc = await wm.safeGcWorktree({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "share",
      targetRef: "refs/heads/no-such-target",
    });
    assert.equal(gc.status, "pending_manual");
    assert.match(gc.reason ?? "", /target ref/i);
    assert.equal(fs.existsSync(prep.workspacePath), true);
  });

  it("proves merged state against the primary repository for isolated clones", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-clone-gc", "w1", "branch");
    await configureFixtureAuthor(prep.workspacePath);
    fs.writeFileSync(path.join(prep.workspacePath, "clone.txt"), "clone\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "clone change");
    const seatHead = await headOid(prep.workspacePath);

    // The clone's local main is fast-forwarded, but the primary repo's main is not.
    await runGit(prep.workspacePath, ["checkout", "main"]);
    await runGit(prep.workspacePath, ["merge", "--ff-only", prep.worktreeBranch!]);
    await runGit(prep.workspacePath, ["checkout", prep.worktreeBranch!]);

    const gc = await wm.safeGcWorktree({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "branch",
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "main",
    });
    assert.equal(gc.status, "pending_manual");
    assert.match(gc.reason ?? "", /not present|not contained|merged/i);
    assert.equal(fs.existsSync(prep.workspacePath), true);
  });

  it("refuses to reuse a wrong-branch or dirty directory when reopening", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-reopen-guard", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "kept.txt"), "kept\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "kept");
    const seatHead = await headOid(prep.workspacePath);
    await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    const gc = await wm.safeGcWorktree({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "share",
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "main",
    });
    assert.equal(gc.status, "clean", gc.reason);

    await runGit(repo, ["worktree", "add", "-b", "wrong-branch", prep.workspacePath, "main"]);
    await assert.rejects(
      () =>
        wm.ensureWorktreeExistsForReopen({
          repoRoot: repo,
          swarmId: "sw-reopen-guard",
          workerName: "w1",
          mode: "share",
          worktreeBranch: prep.worktreeBranch,
          baseBranch: "main",
        }),
      /checked-out branch .* is not/,
    );
    await runGit(repo, ["worktree", "remove", "--force", prep.workspacePath]);

    await runGit(repo, [
      "worktree",
      "add",
      "-b",
      prep.worktreeBranch!,
      prep.workspacePath,
      "main",
    ]);
    fs.writeFileSync(path.join(prep.workspacePath, "dirty.txt"), "dirty\n", "utf8");
    await assert.rejects(
      () =>
        wm.ensureWorktreeExistsForReopen({
          repoRoot: repo,
          swarmId: "sw-reopen-guard",
          workerName: "w1",
          mode: "share",
          worktreeBranch: prep.worktreeBranch,
          baseBranch: "main",
        }),
      /uncommitted changes/,
    );
  });

  it("reuses an existing seat under a linked worktree but rejects a foreign repository", async () => {
    const repo = await initTempRepo();
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), "poly-wt-linked-"));
    tmpDirs.push(outer);
    await runGit(repo, ["worktree", "add", "-b", "feature", outer, "main"]);
    const wm = new WorkspaceManager();
    const swarmId = "sw-linked";
    const work = await wm.prepareWorkspace(outer, swarmId, "dev", "share");
    const reopen = { repoRoot: outer, swarmId, mode: "share", baseBranch: "feature" } as const;
    assert.deepEqual(await wm.ensureWorktreeExistsForReopen({ ...reopen, workerName: "dev" }), work);

    const foreignBranch = `poly-swarm/${swarmId}/foreign`;
    const foreignPath = path.join(path.dirname(work.workspacePath), "foreign");
    await runGit(repo, ["clone", "--local", repo, foreignPath]);
    await runGit(foreignPath, ["checkout", "-b", foreignBranch]);
    await assert.rejects(
      () => wm.ensureWorktreeExistsForReopen({ ...reopen, workerName: "foreign" }),
      /belongs to a different repository/,
    );
    const gc = await wm.safeGcWorktree({
      repoRoot: outer, workspacePath: foreignPath, mode: "share", targetRef: "feature",
      expectedBranch: foreignBranch, expectedHeadOid: await headOid(foreignPath),
    });
    assert.equal(gc.status, "pending_manual");
    assert.match(gc.reason ?? "", /common-dir mismatch/);
    assert.ok(fs.existsSync(path.join(foreignPath, "README.md")));
  });

  it("reports already-ancestor instead of a fake merge when the target fast-forwards concurrently", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-race", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "race.txt"), "race\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "race change");
    const source = await headOid(prep.workspacePath);
    let fired = false;

    const res = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
      expectedSha: source,
      beforeMerge: () => {
        fired = true;
        execFileSync("git", ["merge", "--ff-only", source], { cwd: repo, stdio: "ignore" });
      },
    });
    assert.equal(fired, true);
    assert.equal(res.ok, true, res.message);
    assert.equal(res.already_ancestor, true);
    assert.equal(res.merge_oid, undefined);
    assert.equal(await headOid(repo), source);
  });

  it("replays two receipts while excluding another author's interleaved merge", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-multi", "w1", "share");

    fs.writeFileSync(path.join(prep.workspacePath, "first.txt"), "first\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "first");
    const first = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(first.ok, true, first.message);

    fs.writeFileSync(path.join(repo, "other.txt"), "other\n", "utf8");
    await runGit(repo, ["add", "other.txt"]);
    await runGit(repo, ["commit", "-m", "other author"]);

    fs.writeFileSync(path.join(prep.workspacePath, "second.txt"), "second\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "second");
    const second = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(second.ok, true, second.message);

    const replayed = await wm.collectReplayAndLiveDiff({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      baseBranch: "main",
      receipts: [
        { merge_oid: first.merge_oid!, parent1_oid: first.parent1_oid! },
        { merge_oid: second.merge_oid!, parent1_oid: second.parent1_oid! },
      ],
    });
    assert.equal(replayed.mode, "replayed");
    assert.equal(replayed.merged_count, 2);
    assert.ok(replayed.files.includes("first.txt"));
    assert.ok(replayed.files.includes("second.txt"));
    assert.equal(replayed.files.includes("other.txt"), false);
    assert.doesNotMatch(replayed.patch_preview, /other\.txt/);
  });

  it("does not re-show already merged work as pending in an isolated clone", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-clone-replay", "w1", "branch");
    await configureFixtureAuthor(prep.workspacePath);
    fs.writeFileSync(path.join(prep.workspacePath, "c1.txt"), "c1\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "c1");
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);
    const receipts = [{ merge_oid: merged.merge_oid!, parent1_oid: merged.parent1_oid!, source_oid: merged.source_oid }];

    const replayed = await wm.collectReplayAndLiveDiff({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      baseBranch: "main",
      receipts,
    });
    assert.equal(replayed.mode, "replayed");
    assert.deepEqual(replayed.files, ["c1.txt"]);

    fs.writeFileSync(path.join(prep.workspacePath, "c2.txt"), "c2\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "c2");
    const dual = await wm.collectReplayAndLiveDiff({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      baseBranch: "main",
      receipts,
    });
    assert.equal(dual.mode, "dual");
    assert.deepEqual(dual.files, ["c2.txt"]);
    assert.ok(dual.merged_files?.includes("c1.txt"));
    assert.equal(dual.merged_files?.includes("c2.txt"), false);
  });

  it("never deletes tracked files inside a build directory and refuses unknown ignored files", async () => {
    const repo = await initTempRepo();
    fs.writeFileSync(path.join(repo, ".gitignore"), "dist/*.js\ndist/*.txt\n", "utf8");
    fs.mkdirSync(path.join(repo, "dist"), { recursive: true });
    fs.writeFileSync(path.join(repo, "dist", "README.md"), "tracked\n", "utf8");
    await runGit(repo, ["add", "-A"]);
    await runGit(repo, ["commit", "-m", "tracked dist readme"]);

    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-tracked", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "done.txt"), "done\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "done");
    const seatHead = await headOid(prep.workspacePath);
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);

    fs.writeFileSync(path.join(prep.workspacePath, "dist", "bundle.js"), "bundle\n", "utf8");
    fs.writeFileSync(path.join(prep.workspacePath, "dist", "notes.txt"), "notes\n", "utf8");
    const params = {
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "share" as const,
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "main",
    };

    const refused = await wm.safeGcWorktree(params);
    assert.equal(refused.status, "pending_manual");
    assert.ok(refused.unknownIgnored?.includes("dist/notes.txt"));
    assert.equal(fs.existsSync(path.join(prep.workspacePath, "dist", "README.md")), true);
    assert.equal(fs.existsSync(path.join(prep.workspacePath, "dist", "bundle.js")), true);

    fs.rmSync(path.join(prep.workspacePath, "dist", "notes.txt"));
    const gc = await wm.safeGcWorktree(params);
    assert.equal(gc.status, "clean", gc.reason);
    assert.equal(fs.existsSync(path.join(repo, "dist", "README.md")), true);
    assert.equal(fs.readFileSync(path.join(repo, "dist", "README.md"), "utf8"), "tracked\n");
  });

  it("refuses GC and reopen when .poly-swarm itself is a symlink to an outside directory", async () => {
    const repo = await initTempRepo();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "poly-outside-poly-"));
    tmpDirs.push(outside);
    const clonePath = path.join(outside, "clones", "sw-polysym", "w1");
    fs.mkdirSync(path.dirname(clonePath), { recursive: true });
    await runGit(repo, ["clone", "--local", repo, clonePath]);
    fs.writeFileSync(path.join(clonePath, "keep.txt"), "keep\n", "utf8");
    fs.symlinkSync(outside, path.join(repo, ".poly-swarm"), "dir");

    const wm = new WorkspaceManager();
    const workspacePath = path.join(repo, ".poly-swarm", "clones", "sw-polysym", "w1");
    const gc = await wm.safeGcWorktree({
      repoRoot: repo,
      workspacePath,
      mode: "branch",
      targetRef: "main",
    });
    assert.equal(gc.status, "pending_manual");
    assert.match(gc.reason ?? "", /symbolic link|symlink/i);
    assert.equal(fs.existsSync(path.join(clonePath, "keep.txt")), true);

    await assert.rejects(
      () =>
        wm.ensureWorktreeExistsForReopen({
          repoRoot: repo,
          swarmId: "sw-polysym",
          workerName: "w1",
          mode: "branch",
          baseBranch: "main",
        }),
      /symbolic link|symlink/i,
    );
    assert.equal(fs.existsSync(path.join(clonePath, "keep.txt")), true);
  });

  it("GCs a merged isolated clone even when its local main is stale", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-clone-lag", "w1", "branch");
    await configureFixtureAuthor(prep.workspacePath);
    fs.writeFileSync(path.join(prep.workspacePath, "lag.txt"), "lag\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "lag change");
    const seatHead = await headOid(prep.workspacePath);
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);

    const gc = await wm.safeGcWorktree({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "branch",
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "main",
    });
    assert.equal(gc.status, "clean", gc.reason);
    assert.equal(fs.existsSync(prep.workspacePath), false);
  });

  it("shows only working-tree edits in the pending segment when HEAD is already merged", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-dirty-merged", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "c1.txt"), "c1\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "c1");
    const first = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(first.ok, true, first.message);

    fs.writeFileSync(path.join(prep.workspacePath, "c2.txt"), "c2\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "c2");
    await runGit(repo, ["merge", "--no-ff", prep.worktreeBranch!, "-m", "merge c2 without receipt"]);

    fs.writeFileSync(path.join(prep.workspacePath, "dirty.txt"), "dirty\n", "utf8");
    const dual = await wm.collectReplayAndLiveDiff({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      baseBranch: "main",
      receipts: [
        { merge_oid: first.merge_oid!, parent1_oid: first.parent1_oid!, source_oid: first.source_oid },
      ],
    });
    assert.equal(dual.mode, "dual");
    assert.deepEqual(dual.files, ["dirty.txt"]);
    assert.equal(dual.files.includes("c2.txt"), false);
    assert.ok(dual.merged_files?.includes("c1.txt"));
  });

  it("keeps the merged-diff preview within 64 KiB including the truncation marker", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-bigdiff", "w1", "share");
    const lines = Array.from({ length: 3000 }, (_, i) => `line ${i} 中文内容 padding padding`);
    fs.writeFileSync(path.join(prep.workspacePath, "big.txt"), `${lines.join("\n")}\n`, "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "big change");
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);

    const replayed = await wm.collectReplayAndLiveDiff({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      baseBranch: "main",
      receipts: [
        { merge_oid: merged.merge_oid!, parent1_oid: merged.parent1_oid!, source_oid: merged.source_oid },
      ],
    });
    assert.equal(replayed.truncated, true);
    assert.ok(Buffer.byteLength(replayed.patch_preview, "utf8") <= 64 * 1024);
  });

  it("rejects ignored files whose intermediate directory is a symlink", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "poly-ancestor-symlink-"));
    tmpDirs.push(workspace);
    const realWorkspace = fs.realpathSync(workspace);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "poly-ancestor-outside-"));
    tmpDirs.push(outside);
    fs.writeFileSync(path.join(outside, "bundle.js"), "outside\n", "utf8");
    fs.symlinkSync(outside, path.join(workspace, "dist"), "dir");

    const check = assertIgnoredFileOnDisk(workspace, realWorkspace, "dist/bundle.js");
    assert.equal(check.ok, false);
    assert.match(check.reason ?? "", /symbolic link ancestor/);
    assert.equal(fs.existsSync(path.join(outside, "bundle.js")), true);

    fs.unlinkSync(path.join(workspace, "dist"));
    fs.mkdirSync(path.join(workspace, "dist", "sub"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "dist", "sub", "bundle.js"), "ok\n", "utf8");
    assert.equal(assertIgnoredFileOnDisk(workspace, realWorkspace, "dist/sub/bundle.js").ok, true);
  });

  it("refuses to clean a locked worktree without deleting its ignored files first", async () => {
    const repo = await initTempRepo();
    await commitGitignore(repo, ["dist/"]);
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-locked", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "done.txt"), "done\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "done");
    const seatHead = await headOid(prep.workspacePath);
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);
    fs.mkdirSync(path.join(prep.workspacePath, "dist"), { recursive: true });
    fs.writeFileSync(path.join(prep.workspacePath, "dist", "bundle.js"), "bundle\n", "utf8");

    await runGit(repo, ["worktree", "lock", "--reason", "test lock", prep.workspacePath]);
    const params = {
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "share" as const,
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "main",
    };
    const refused = await wm.safeGcWorktree(params);
    assert.equal(refused.status, "pending_manual");
    assert.match(refused.reason ?? "", /locked/i);
    assert.equal(fs.existsSync(path.join(prep.workspacePath, "dist", "bundle.js")), true);

    await runGit(repo, ["worktree", "unlock", prep.workspacePath]);
    const gc = await wm.safeGcWorktree(params);
    assert.equal(gc.status, "clean", gc.reason);
  });

  it("proves merge through the repository when the clone lacks the target ref", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-clone-ref", "w1", "branch");
    await configureFixtureAuthor(prep.workspacePath);
    fs.writeFileSync(path.join(prep.workspacePath, "ref.txt"), "ref\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "ref change");
    const seatHead = await headOid(prep.workspacePath);
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);
    await runGit(repo, ["branch", "release", "main"]);
    const cloneKnowsRelease = await runGit(prep.workspacePath, [
      "show-ref",
      "--verify",
      "--quiet",
      "refs/heads/release",
    ]).then(
      () => true,
      () => false,
    );
    assert.equal(cloneKnowsRelease, false);

    const gc = await wm.safeGcWorktree({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "branch",
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "refs/heads/release",
    });
    assert.equal(gc.status, "clean", gc.reason);
  });

  it("refuses to delete a clone that holds stashes or unmerged local branches", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-clone-refs", "w1", "branch");
    await configureFixtureAuthor(prep.workspacePath);
    fs.writeFileSync(path.join(prep.workspacePath, "base.txt"), "base\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "base change");
    const seatHead = await headOid(prep.workspacePath);
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);
    const params = {
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "branch" as const,
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "main",
    };

    await runGit(prep.workspacePath, ["update-ref", "refs/stash", "HEAD"]);
    const stashed = await wm.safeGcWorktree(params);
    assert.equal(stashed.status, "pending_manual");
    assert.match(stashed.reason ?? "", /stash/i);
    assert.equal(fs.existsSync(path.join(prep.workspacePath, "base.txt")), true);

    await runGit(prep.workspacePath, ["update-ref", "-d", "refs/stash"]);
    await runGit(prep.workspacePath, ["checkout", "-b", "side"]);
    fs.writeFileSync(path.join(prep.workspacePath, "side.txt"), "side\n", "utf8");
    await runGit(prep.workspacePath, ["add", "side.txt"]);
    await runGit(prep.workspacePath, [
      "-c",
      "user.name=Poly Test",
      "-c",
      "user.email=poly@example.com",
      "commit",
      "-m",
      "side work",
    ]);
    await runGit(prep.workspacePath, ["checkout", prep.worktreeBranch!]);

    const extraBranch = await wm.safeGcWorktree(params);
    assert.equal(extraBranch.status, "pending_manual");
    assert.match(extraBranch.reason ?? "", /unmerged local branch/i);
    const sideStillExists = await runGit(prep.workspacePath, [
      "show-ref",
      "--verify",
      "--quiet",
      "refs/heads/side",
    ]).then(
      () => true,
      () => false,
    );
    assert.equal(sideStillExists, true);
    assert.equal(fs.existsSync(prep.workspacePath), true);

    await runGit(prep.workspacePath, ["branch", "-D", "side"]);
    const gc = await wm.safeGcWorktree(params);
    assert.equal(gc.status, "clean", gc.reason);
  });

  it("performs zero deletions when the workspace root is swapped for a symlink mid-flight", async () => {
    const repo = await initTempRepo();
    await commitGitignore(repo, ["*.tsbuildinfo"]);
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-root-swap", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "done.txt"), "done\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "done");
    const seatHead = await headOid(prep.workspacePath);
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);
    fs.writeFileSync(path.join(prep.workspacePath, "tsconfig.tsbuildinfo"), "{}\n", "utf8");

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "poly-root-swap-"));
    tmpDirs.push(outside);
    fs.writeFileSync(path.join(outside, "tsconfig.tsbuildinfo"), "outside\n", "utf8");
    const moved = `${prep.workspacePath}.moved`;
    let swapped = false;

    const result = await wm.safeGcWorktree({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "share",
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "main",
      beforeDelete: () => {
        fs.renameSync(prep.workspacePath, moved);
        fs.symlinkSync(outside, prep.workspacePath, "dir");
        swapped = true;
      },
    });
    assert.equal(swapped, true);
    assert.equal(result.status, "pending_manual");
    assert.match(result.reason ?? "", /workspace root|real directory|drift|symbolic/i);
    assert.equal(fs.existsSync(path.join(outside, "tsconfig.tsbuildinfo")), true);
    assert.equal(fs.readFileSync(path.join(outside, "tsconfig.tsbuildinfo"), "utf8"), "outside\n");
    assert.equal(fs.existsSync(path.join(moved, "tsconfig.tsbuildinfo")), true);
  });

  it("performs zero deletions when the worktree becomes locked after preflight", async () => {
    const repo = await initTempRepo();
    await commitGitignore(repo, ["dist/"]);
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-lock-mid", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "done.txt"), "done\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "done");
    const seatHead = await headOid(prep.workspacePath);
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);
    fs.mkdirSync(path.join(prep.workspacePath, "dist"), { recursive: true });
    fs.writeFileSync(path.join(prep.workspacePath, "dist", "bundle.js"), "bundle\n", "utf8");

    const result = await wm.safeGcWorktree({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "share",
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "main",
      beforeDelete: () => {
        execFileSync("git", ["worktree", "lock", "--reason", "midflight", prep.workspacePath], {
          cwd: repo,
          stdio: "ignore",
        });
      },
    });
    assert.equal(result.status, "pending_manual");
    assert.match(result.reason ?? "", /locked/i);
    assert.equal(fs.existsSync(path.join(prep.workspacePath, "dist", "bundle.js")), true);
    assert.equal(fs.readFileSync(path.join(prep.workspacePath, "dist", "bundle.js"), "utf8"), "bundle\n");

    await runGit(repo, ["worktree", "unlock", prep.workspacePath]);
    const gc = await wm.safeGcWorktree({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "share",
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "main",
    });
    assert.equal(gc.status, "clean", gc.reason);
  });

  it("performs zero deletions when an ignored-file-free clone's parent is swapped mid-flight", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const prep = await wm.prepareWorkspace(repo, "sw-clone-parent-swap", "w1", "branch");
    await configureFixtureAuthor(prep.workspacePath);
    fs.writeFileSync(path.join(prep.workspacePath, "clean.txt"), "clean\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "clean change");
    const seatHead = await headOid(prep.workspacePath);
    const merged = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath, {
      targetBranch: "main",
    });
    assert.equal(merged.ok, true, merged.message);

    const swarmParent = path.dirname(prep.workspacePath);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "poly-parent-swap-"));
    tmpDirs.push(outside);
    const outsideWorker = path.join(outside, path.basename(prep.workspacePath));
    fs.mkdirSync(outsideWorker, { recursive: true });
    fs.writeFileSync(path.join(outsideWorker, "marker.txt"), "outside\n", "utf8");
    const movedParent = `${swarmParent}.moved`;
    let swapped = false;

    const result = await wm.safeGcWorktree({
      repoRoot: repo,
      workspacePath: prep.workspacePath,
      mode: "branch",
      expectedBranch: prep.worktreeBranch,
      expectedHeadOid: seatHead,
      targetRef: "main",
      beforeDelete: () => {
        fs.renameSync(swarmParent, movedParent);
        fs.symlinkSync(outside, swarmParent, "dir");
        swapped = true;
      },
    });
    assert.equal(swapped, true);
    assert.equal(result.status, "pending_manual");
    assert.match(result.reason ?? "", /symbolic link|escapes|identity/i);
    assert.equal(fs.existsSync(path.join(outsideWorker, "marker.txt")), true);
    assert.equal(fs.readFileSync(path.join(outsideWorker, "marker.txt"), "utf8"), "outside\n");
    assert.equal(fs.existsSync(path.join(movedParent, path.basename(prep.workspacePath), "clean.txt")), true);
  });

  it("aborts cleanly on merge conflict and returns conflict list", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();

    const prep = await wm.prepareWorkspace(repo, "sw-conf", "w1", "share");
    fs.writeFileSync(path.join(prep.workspacePath, "shared.txt"), "worker-change\n", "utf8");
    await wm.commitAllIfDirty(prep.workspacePath, "worker commit");

    // Conflicting commit on main
    fs.writeFileSync(path.join(repo, "shared.txt"), "main-change\n", "utf8");
    await runGit(repo, ["add", "shared.txt"]);
    await runGit(repo, ["commit", "-m", "main conflict"]);

    const mergeRes = await wm.mergeWorkerBranch(repo, prep.worktreeBranch!, prep.workspacePath);
    assert.equal(mergeRes.ok, false);
    assert.ok(mergeRes.conflicts.includes("shared.txt"));

    // Repo must not stay in mid-merge state
    const status = await runGit(repo, ["status", "--porcelain"]);
    assert.equal(status.stdout.trim(), "");
    assert.equal(fs.existsSync(path.join(repo, ".git", "poly-swarm-merge.lock")), false);
  });

  it("rejects isolated workspace creation with a clear message on unborn repository without commits", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-wt-unborn-"));
    tmpDirs.push(dir);
    await runGit(dir, ["init", "-b", "main"]);
    const wm = new WorkspaceManager();

    await assert.rejects(
      () => wm.prepareWorkspace(dir, "sw-unborn", "w1", "share"),
      /no commits yet/i,
    );
  });

  it("skips rollback when git HEAD changes concurrently during readonly turn", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    fs.writeFileSync(path.join(repo, "wip.ts"), "export const wip = 1;\n", "utf8");
    const before = await wm.snapshotStatus(repo);
    assert.ok(before.headSha);

    // Concurrent commit advances HEAD while readonly worker is running
    fs.writeFileSync(path.join(repo, "committed.ts"), "export const committed = true;\n", "utf8");
    await runGit(repo, ["add", "committed.ts"]);
    await runGit(repo, ["commit", "-m", "external concurrent commit"]);

    const report = await wm.detectAndRollbackUnauthorizedWrites(repo, before);
    assert.equal(report.skippedReason, "head_changed");
    assert.deepEqual(report.reverted, []);
    assert.deepEqual(report.unreverted, []);
    assert.notEqual(report.beforeHeadSha, report.afterHeadSha);
    assert.equal(fs.readFileSync(path.join(repo, "committed.ts"), "utf8"), "export const committed = true;\n");
  });

  it("audits without modifying files when dryRun is enabled on shared workspace", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const before = await wm.snapshotStatus(repo);
    assert.equal(before.isGitRepo, true);
    assert.equal(before.branchVerified, true);
    assert.equal(before.branch, "main");
    assert.ok(before.headSha);

    fs.writeFileSync(path.join(repo, "README.md"), "concurrent human edit\n", "utf8");
    fs.writeFileSync(path.join(repo, "scratch.tmp"), "keep me\n", "utf8");

    const report = await wm.detectAndRollbackUnauthorizedWrites(repo, before, { dryRun: true });
    assert.equal(report.skippedReason, "shared_strict_readonly_audit");
    assert.deepEqual(report.reverted, []);
    assert.deepEqual(report.unreverted, []);
    assert.ok(report.observedChanges?.includes("README.md"));
    assert.ok(report.observedChanges?.includes("scratch.tmp"));
    assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), "concurrent human edit\n");
    assert.equal(fs.readFileSync(path.join(repo, "scratch.tmp"), "utf8"), "keep me\n");
  });

  it("reports head_changed on same-SHA branch drift and fails closed when a Git workspace stops being readable", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();
    const before = await wm.snapshotStatus(repo);
    assert.equal(before.isGitRepo, true);
    assert.equal(before.branch, "main");
    assert.equal(before.branchVerified, true);

    // Same-SHA branch switch must still be treated as head_changed without reverting edits.
    await runGit(repo, ["checkout", "-b", "other-branch"]);
    fs.writeFileSync(path.join(repo, "user-note.txt"), "keep user note\n", "utf8");
    const branchReport = await wm.detectAndRollbackUnauthorizedWrites(repo, before, { dryRun: true });
    assert.equal(branchReport.skippedReason, "head_changed");
    assert.equal(branchReport.beforeHeadSha, branchReport.afterHeadSha);
    assert.deepEqual(branchReport.reverted, []);
    assert.equal(fs.readFileSync(path.join(repo, "user-note.txt"), "utf8"), "keep user note\n");

    // Non-Git directories keep returning an empty report.
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "poly-wt-nongit-"));
    tmpDirs.push(nonGit);
    const nonGitBefore = await wm.snapshotStatus(nonGit);
    assert.equal(nonGitBefore.isGitRepo, false);
    assert.equal(nonGitBefore.branchVerified, false);
    const nonGitReport = await wm.detectAndRollbackUnauthorizedWrites(nonGit, nonGitBefore, { dryRun: true });
    assert.deepEqual(nonGitReport, { reverted: [], unreverted: [] });

    // If a Git workspace loses its .git metadata mid-turn, audit fails closed instead of silently passing.
    const brokenRepo = await initTempRepo();
    const gitBefore = await wm.snapshotStatus(brokenRepo);
    assert.equal(gitBefore.isGitRepo, true);
    fs.rmSync(path.join(brokenRepo, ".git"), { recursive: true, force: true });
    await assert.rejects(
      () => wm.detectAndRollbackUnauthorizedWrites(brokenRepo, gitBefore, { dryRun: true }),
      /no longer a readable Git repository/i,
    );
  });

  it("distinguishes expected deleted paths from unreadable dirty files during readonly audit", async () => {
    const repo = await initTempRepo();
    const wm = new WorkspaceManager();

    // 1. Legitimate deleted paths (unstaged ' D' and staged 'D ') must NOT be flagged as unreadable.
    fs.unlinkSync(path.join(repo, "shared.txt"));
    const unstagedDelSnap = await wm.snapshotStatus(repo);
    assert.equal(unstagedDelSnap.get("shared.txt")?.xy, " D");
    assert.equal(unstagedDelSnap.get("shared.txt")?.state, "deleted");
    assert.deepEqual(unstagedDelSnap.unreadablePaths, []);
    const unstagedDelReport = await wm.detectAndRollbackUnauthorizedWrites(repo, unstagedDelSnap, { dryRun: true });
    assert.deepEqual(unstagedDelReport, { reverted: [], unreverted: [] });

    await runGit(repo, ["add", "-u", "shared.txt"]);
    const stagedDelSnap = await wm.snapshotStatus(repo);
    assert.equal(stagedDelSnap.get("shared.txt")?.xy, "D ");
    assert.equal(stagedDelSnap.get("shared.txt")?.state, "deleted");
    assert.deepEqual(stagedDelSnap.unreadablePaths, []);
    const stagedDelReport = await wm.detectAndRollbackUnauthorizedWrites(repo, stagedDelSnap, { dryRun: true });
    assert.deepEqual(stagedDelReport, { reverted: [], unreverted: [] });

    // Restore shared.txt for unreadable dirty-file checks.
    await runGit(repo, ["reset", "HEAD", "--", "shared.txt"]);
    await runGit(repo, ["checkout", "--", "shared.txt"]);

    // 2. Direct readSnapshotEntry behavior across deleted vs missing vs directory entries.
    const missingDeleted = wm.readSnapshotEntry(path.join(repo, "nonexistent-del.txt"), " D", 1024);
    assert.equal(missingDeleted.state, "deleted");
    const missingStagedDeleted = wm.readSnapshotEntry(path.join(repo, "nonexistent-del.txt"), "D ", 1024);
    assert.equal(missingStagedDeleted.state, "deleted");
    const missingModified = wm.readSnapshotEntry(path.join(repo, "nonexistent-mod.txt"), " M", 1024);
    assert.equal(missingModified.state, "unreadable");
    assert.equal(missingModified.unreadableReason, "ENOENT");
    const missingUntracked = wm.readSnapshotEntry(path.join(repo, "nonexistent-new.txt"), "??", 1024);
    assert.equal(missingUntracked.state, "unreadable");
    fs.mkdirSync(path.join(repo, "dirty-dir"), { recursive: true });
    const dirEntry = wm.readSnapshotEntry(path.join(repo, "dirty-dir"), "??", 1024);
    assert.equal(dirEntry.state, "unreadable");
    assert.equal(dirEntry.unreadableReason, "directory_entry");
    fs.rmSync(path.join(repo, "dirty-dir"), { recursive: true, force: true });

    // 3. Injected unreadable '??' and ' M' dirty files in both before & after snapshots must NOT match null === null.
    fs.writeFileSync(path.join(repo, "unreadable-untracked.txt"), "user secret\n", "utf8");
    fs.writeFileSync(path.join(repo, "shared.txt"), "user modified\n", "utf8");
    const origReadEntry = wm.readSnapshotEntry.bind(wm);
    wm.readSnapshotEntry = (absPath, xy, remainingBudget) => {
      const base = path.basename(absPath);
      if (base === "unreadable-untracked.txt" || base === "shared.txt") {
        return { state: "unreadable", sha256: null, unreadableReason: "EACCES", bytesUsed: 0 };
      }
      return origReadEntry(absPath, xy, remainingBudget);
    };
    try {
      const before = await wm.snapshotStatus(repo);
      assert.deepEqual([...before.unreadablePaths].sort(), ["shared.txt", "unreadable-untracked.txt"]);
      assert.equal(before.get("unreadable-untracked.txt")?.state, "unreadable");
      assert.equal(before.get("shared.txt")?.state, "unreadable");

      const report = await wm.detectAndRollbackUnauthorizedWrites(repo, before, { dryRun: true });
      assert.deepEqual([...(report.unverifiablePaths ?? [])].sort(), ["shared.txt", "unreadable-untracked.txt"]);
      assert.equal(fs.readFileSync(path.join(repo, "unreadable-untracked.txt"), "utf8"), "user secret\n");
      assert.equal(fs.readFileSync(path.join(repo, "shared.txt"), "utf8"), "user modified\n");

      const nonDryReport = await wm.detectAndRollbackUnauthorizedWrites(repo, before, { dryRun: false });
      assert.deepEqual([...(nonDryReport.unverifiablePaths ?? [])].sort(), ["shared.txt", "unreadable-untracked.txt"]);
      assert.deepEqual(nonDryReport.reverted, []);
      assert.equal(fs.readFileSync(path.join(repo, "unreadable-untracked.txt"), "utf8"), "user secret\n");
    } finally {
      wm.readSnapshotEntry = origReadEntry;
    }

    // 4. Legacy manually-constructed snapshots with sha256: null (without explicit state) still fail closed.
    const legacyBefore = new WorkspaceSnapshot();
    legacyBefore.isGitRepo = true;
    legacyBefore.headSha = (await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim();
    legacyBefore.branch = "main";
    legacyBefore.branchVerified = true;
    legacyBefore.set("unreadable-untracked.txt", { xy: "??", sha256: null });
    legacyBefore.set("shared.txt", { xy: " M", sha256: null });
    const legacyOrigRead = wm.readSnapshotEntry.bind(wm);
    wm.readSnapshotEntry = (absPath, xy, remainingBudget) => {
      const base = path.basename(absPath);
      if (base === "unreadable-untracked.txt" || base === "shared.txt") {
        return { state: "unreadable", sha256: null, unreadableReason: "EACCES", bytesUsed: 0 };
      }
      return legacyOrigRead(absPath, xy, remainingBudget);
    };
    try {
      const legacyReport = await wm.detectAndRollbackUnauthorizedWrites(repo, legacyBefore, { dryRun: true });
      assert.deepEqual([...(legacyReport.unverifiablePaths ?? [])].sort(), ["shared.txt", "unreadable-untracked.txt"]);
    } finally {
      wm.readSnapshotEntry = legacyOrigRead;
    }

    // 5. AUDIT-SYMLINK-TARGET-CONTENT: untracked symlink to gitignored target is treated as unverifiable without following it.
    fs.unlinkSync(path.join(repo, "unreadable-untracked.txt"));
    await runGit(repo, ["checkout", "--", "shared.txt"]);
    await commitGitignore(repo, ["ignored-target.txt"]);
    const ignoredTargetPath = path.join(repo, "ignored-target.txt");
    const ignoredLinkPath = path.join(repo, "ignored-link.txt");
    fs.writeFileSync(ignoredTargetPath, "target v1\n", "utf8");
    fs.symlinkSync("ignored-target.txt", ignoredLinkPath);
    try {
      const symlinkBefore = await wm.snapshotStatus(repo);
      assert.equal(symlinkBefore.get("ignored-link.txt")?.xy, "??");
      assert.equal(symlinkBefore.get("ignored-link.txt")?.state, "unreadable");
      assert.equal(symlinkBefore.get("ignored-link.txt")?.sha256, null);
      assert.equal(symlinkBefore.get("ignored-link.txt")?.unreadableReason, "symlink_unverified");
      assert.deepEqual(symlinkBefore.unreadablePaths, ["ignored-link.txt"]);

      // Mutate only the ignored target while keeping the symlink and git status unchanged.
      fs.writeFileSync(ignoredTargetPath, "target v2\n", "utf8");
      const drySymlinkReport = await wm.detectAndRollbackUnauthorizedWrites(repo, symlinkBefore, { dryRun: true });
      assert.deepEqual(drySymlinkReport.unverifiablePaths, ["ignored-link.txt"]);
      assert.deepEqual(drySymlinkReport.reverted, []);
      assert.equal(fs.lstatSync(ignoredLinkPath).isSymbolicLink(), true);
      assert.equal(fs.readlinkSync(ignoredLinkPath), "ignored-target.txt");
      assert.equal(fs.readFileSync(ignoredTargetPath, "utf8"), "target v2\n");

      const nonDrySymlinkReport = await wm.detectAndRollbackUnauthorizedWrites(repo, symlinkBefore, { dryRun: false });
      assert.deepEqual(nonDrySymlinkReport.unverifiablePaths, ["ignored-link.txt"]);
      assert.deepEqual(nonDrySymlinkReport.reverted, []);
      assert.equal(fs.lstatSync(ignoredLinkPath).isSymbolicLink(), true);
      assert.equal(fs.readlinkSync(ignoredLinkPath), "ignored-target.txt");
      assert.equal(fs.readFileSync(ignoredTargetPath, "utf8"), "target v2\n");
    } finally {
      if (fs.existsSync(ignoredLinkPath)) fs.unlinkSync(ignoredLinkPath);
      if (fs.existsSync(ignoredTargetPath)) fs.unlinkSync(ignoredTargetPath);
    }
  });

  it("cleans real pnpm store files, package dotfiles, jose generate_secret assets, and shared repo node_modules symlinks while keeping outside symlinks and JSON secrets protected", async () => {
    const repo = await initTempRepo();
    await commitGitignore(repo, ["node_modules", "node_modules/", "dist/"]);
    fs.mkdirSync(path.join(repo, "node_modules", "kept-pkg"), { recursive: true });
    fs.writeFileSync(path.join(repo, "node_modules", "kept-pkg", "index.js"), "repo\n", "utf8");

    const wm = new WorkspaceManager();
    const prepA = await wm.prepareWorkspace(repo, "sw-pnpm", "w1", "share");
    fs.writeFileSync(path.join(prepA.workspacePath, "a.txt"), "a\n", "utf8");
    await wm.commitAllIfDirty(prepA.workspacePath, "a");
    const headA = await headOid(prepA.workspacePath);
    await wm.mergeWorkerBranch(repo, prepA.worktreeBranch!, prepA.workspacePath, { targetBranch: "main" });

    // Real pnpm metadata + nested package dotfile + nested JS/TS `*secret*.js` library files
    fs.mkdirSync(path.join(prepA.workspacePath, "node_modules", ".pnpm", "isexe@2.0.0", "node_modules", "isexe"), { recursive: true });
    fs.mkdirSync(path.join(prepA.workspacePath, "node_modules", ".pnpm", "jose@6.2.18", "node_modules", "jose", "dist", "types", "key"), { recursive: true });
    fs.writeFileSync(path.join(prepA.workspacePath, "node_modules", ".pnpm-workspace-state-v1.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(prepA.workspacePath, "node_modules", ".pnpm", "isexe@2.0.0", "node_modules", "isexe", ".npmignore"), "test\n", "utf8");
    fs.writeFileSync(path.join(prepA.workspacePath, "node_modules", ".pnpm", "jose@6.2.18", "node_modules", "jose", "dist", "types", "key", "generate_secret.d.ts"), "export {};\n", "utf8");

    // A secret JSON file in a package MUST still block GC
    fs.mkdirSync(path.join(prepA.workspacePath, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(prepA.workspacePath, "node_modules", "pkg", "secret.json"), "{}\n", "utf8");
    const blocked = await wm.safeGcWorktree({
      repoRoot: repo, workspacePath: prepA.workspacePath, mode: "share",
      expectedBranch: prepA.worktreeBranch, expectedHeadOid: headA, targetRef: "main",
    });
    assert.equal(blocked.status, "pending_manual");
    assert.deepEqual(blocked.unknownIgnored, ["node_modules/pkg/secret.json"]);

    fs.rmSync(path.join(prepA.workspacePath, "node_modules", "pkg", "secret.json"));
    const cleanPnpm = await wm.safeGcWorktree({
      repoRoot: repo, workspacePath: prepA.workspacePath, mode: "share",
      expectedBranch: prepA.worktreeBranch, expectedHeadOid: headA, targetRef: "main",
    });
    assert.equal(cleanPnpm.status, "clean", cleanPnpm.reason);
    assert.equal(fs.existsSync(prepA.workspacePath), false);

    // Symlinked `<worktree>/node_modules -> <repoRoot>/node_modules` unlinks cleanly without touching repo node_modules
    const prepB = await wm.prepareWorkspace(repo, "sw-pnpm", "w2", "share");
    fs.writeFileSync(path.join(prepB.workspacePath, "b.txt"), "b\n", "utf8");
    await wm.commitAllIfDirty(prepB.workspacePath, "b");
    const headB = await headOid(prepB.workspacePath);
    await wm.mergeWorkerBranch(repo, prepB.worktreeBranch!, prepB.workspacePath, { targetBranch: "main" });
    fs.symlinkSync(path.join(repo, "node_modules"), path.join(prepB.workspacePath, "node_modules"), "dir");

    const cleanSymlink = await wm.safeGcWorktree({
      repoRoot: repo, workspacePath: prepB.workspacePath, mode: "share",
      expectedBranch: prepB.worktreeBranch, expectedHeadOid: headB, targetRef: "main",
    });
    assert.equal(cleanSymlink.status, "clean", cleanSymlink.reason);
    assert.equal(fs.existsSync(prepB.workspacePath), false);
    assert.equal(fs.readFileSync(path.join(repo, "node_modules", "kept-pkg", "index.js"), "utf8"), "repo\n");
  });
});
