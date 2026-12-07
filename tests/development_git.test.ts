import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";
import {
  confirmDevelopmentCandidate,
  developmentCandidateRef,
  integrateDevelopmentCommit,
  prepareDevelopmentAuthor,
  readDevelopmentSubmission,
  resolveDevelopmentBase,
} from "../src/core/development_git.js";

const roots: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poly-development-git-"));
  roots.push(root);
  return root;
}

function initRepo(directory: string): string {
  fs.mkdirSync(directory, { recursive: true });
  git(directory, "init", "-b", "main");
  git(directory, "config", "user.name", "Poly Swarm Test");
  git(directory, "config", "user.email", "poly-swarm@example.test");
  fs.writeFileSync(path.join(directory, "README.md"), "base\n");
  git(directory, "add", "README.md");
  git(directory, "commit", "-m", "base");
  return git(directory, "rev-parse", "HEAD");
}

function commitFile(directory: string, file: string, contents: string, message: string): string {
  const absolute = path.join(directory, file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, contents);
  git(directory, "add", "--", file);
  git(directory, "commit", "-m", message);
  return git(directory, "rev-parse", "HEAD");
}

after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

it("pins a named base and rejects dirty, wrong-base, or out-of-scope submissions", async () => {
  const root = tempRoot();
  const repo = path.join(root, "repo");
  const base = initRepo(repo);
  const task = path.join(root, "api-author");
  git(repo, "worktree", "add", "-b", "task/api", task, base);
  const resolved = await resolveDevelopmentBase(repo);
  assert.deepEqual(resolved, { branch: "main", sha: base });
  await assert.rejects(readDevelopmentSubmission(task, "task/api", base, ["src/api/"]), /at least one changed path/);
  git(task, "commit", "--allow-empty", "-m", "empty submission");
  await assert.rejects(readDevelopmentSubmission(task, "task/api", base, ["src/api/"]), /at least one changed path/);

  const head = commitFile(task, "src/api/routes.ts", "export const route = true;\n", "route");
  assert.deepEqual(await readDevelopmentSubmission(task, "task/api", base, ["src/api/"]), {
    sha: head,
    tree: git(task, "rev-parse", `${head}^{tree}`),
    changed: ["src/api/routes.ts"],
  });
  await assert.rejects(readDevelopmentSubmission(task, "task/api", "a".repeat(40), ["src/api/"]), /Could not resolve Git commit/);
  await assert.rejects(readDevelopmentSubmission(task, "task/api", base, ["src/ui/"]), /write scope/);
  await assert.rejects(readDevelopmentSubmission(task, "wrong/branch", base, ["src/api/"]), /branch changed/);
  await assert.rejects(readDevelopmentSubmission(task, "task/api", base, ["../"]), /Write scopes cannot contain/);
  fs.writeFileSync(path.join(task, "untracked.txt"), "not committed");
  await assert.rejects(readDevelopmentSubmission(task, "task/api", base, ["src/api/"]), /must be clean/);
});

it("fast-forwards a clean dependent author workspace to the exact candidate", async () => {
  const root = tempRoot();
  const repo = path.join(root, "repo");
  const base = initRepo(repo);
  const author = path.join(root, "author");
  const integration = path.join(root, "integration");
  git(repo, "worktree", "add", "-b", "task/author", author, base);
  git(repo, "worktree", "add", "-b", "integration/run", integration, base);
  const candidate = commitFile(integration, "src/contracts.ts", "export const v = 2;\n", "contract");

  await prepareDevelopmentAuthor(author, "task/author", base, candidate);
  assert.equal(git(author, "rev-parse", "HEAD"), candidate);
  await prepareDevelopmentAuthor(author, "task/author", base, candidate);
  assert.equal(git(author, "rev-parse", "HEAD"), candidate, "retry after the fast-forward is idempotent");
  fs.writeFileSync(path.join(author, "untracked.txt"), "uncommitted");
  await assert.rejects(prepareDevelopmentAuthor(author, "task/author", candidate, base), /clean/);
  assert.equal(git(author, "rev-parse", "HEAD"), candidate);
  fs.unlinkSync(path.join(author, "untracked.txt"));
  const unexpected = commitFile(author, "src/unexpected.ts", "export const unexpected = true;\n", "unexpected");
  await assert.rejects(prepareDevelopmentAuthor(author, "task/author", base, candidate), /expected initial SHA/);
  assert.equal(git(author, "rev-parse", "HEAD"), unexpected, "an unexpected clean HEAD is left untouched");
});

it("creates only run-owned integration refs, validates exact scopes, and CAS-confirms an unwatched target", async () => {
  const root = tempRoot();
  const repo = path.join(root, "repo");
  const base = initRepo(repo);
  const author = path.join(root, "author");
  const integration = path.join(root, "integration");
  const detached = path.join(root, "detached");
  git(repo, "worktree", "add", "-b", "task/author", author, base);
  git(repo, "worktree", "add", "-b", "integration/run", integration, base);
  const source = commitFile(author, "src/api/route.ts", "export const route = 2;\n", "api");

  const first = await integrateDevelopmentCommit(repo, base, source, base, ["src/api/"], "run-1");
  assert.equal(git(repo, "rev-parse", "main"), base, "integration does not move main");
  assert.equal(git(repo, "rev-parse", developmentCandidateRef("run-1")), first.sha);
  assert.equal(git(repo, "rev-parse", `${first.sha}^`), base);
  assert.deepEqual(first.changed, ["src/api/route.ts"]);
  await assert.rejects(integrateDevelopmentCommit(repo, base, source, base, ["src/ui/"], "out-of-scope"), /write scope/);

  const reviewer = path.join(root, "reviewer");
  git(repo, "worktree", "add", "-b", "task/dependent", reviewer, first.sha);
  const sourceTwo = commitFile(reviewer, "src/ui/filter.ts", "export const filter = 2;\n", "ui");
  const second = await integrateDevelopmentCommit(repo, first.sha, sourceTwo, first.sha, ["src/ui/"], "run-1");
  assert.equal(git(repo, "rev-parse", developmentCandidateRef("run-1")), second.sha);
  assert.equal(git(repo, "rev-parse", `${second.sha}^`), first.sha);
  assert.equal(second.sha, sourceTwo, "a dependency submission fast-forwards the integration candidate");

  git(repo, "worktree", "add", "-b", "detached-work", detached, base);
  let confirmationRecorded = false;
  const confirmed = await confirmDevelopmentCandidate(repo, "main", base, second.sha, "run-1", {
    resume: false,
    beforeMerge: () => {
      assert.equal(git(repo, "rev-parse", "refs/heads/main"), base);
      confirmationRecorded = true;
    },
  });
  assert.equal(confirmationRecorded, true);
  assert.deepEqual(confirmed, {
    sha: second.sha, targetRef: "refs/heads/main", integrationRef: developmentCandidateRef("run-1"),
  });
  assert.equal(git(repo, "rev-parse", "HEAD"), second.sha);
  assert.equal(git(detached, "rev-parse", "HEAD"), base, "other worktree remains unchanged");
  await assert.rejects(confirmDevelopmentCandidate(repo, "main", base, second.sha, "run-1"), /moved after preview/);
  const replay = await confirmDevelopmentCandidate(repo, "main", base, second.sha, "run-1", {
    resume: confirmationRecorded,
    beforeMerge: () => assert.fail("a recorded successful merge must not run Git merge again"),
  });
  assert.deepEqual(replay, confirmed);
  await assert.rejects(confirmDevelopmentCandidate(repo, "main", base, first.sha, "run-1"), /candidate changed/);
  await assert.rejects(confirmDevelopmentCandidate(repo, "detached-work", base, second.sha, "run-1"), /must be checked out/);
});

it("refuses merge conflicts without advancing the run-owned candidate", async () => {
  const root = tempRoot();
  const repo = path.join(root, "repo");
  const base = initRepo(repo);
  const author = path.join(repo, ".poly-swarm", "worktrees", "run", "author");
  const integration = path.join(repo, ".poly-swarm", "worktrees", "run", "integration");
  git(repo, "worktree", "add", "-b", "task/author", author, base);
  git(repo, "worktree", "add", "-b", "integration/run", integration, base);
  const source = commitFile(author, "src/shared.ts", "same-path task version\n", "task");
  const candidate = commitFile(integration, "src/shared.ts", "same-path integration version\n", "integration");
  await assert.rejects(integrateDevelopmentCommit(repo, candidate, source, base, ["src/"], "run-conflict"), /Integration conflict/);
  assert.throws(() => git(repo, "show-ref", "--verify", "--hash", developmentCandidateRef("run-conflict")));
});

it("recovers a post-CAS parallel merge only for the exact parents and recomputed tree", async () => {
  const root = tempRoot();
  const repo = path.join(root, "repo");
  const base = initRepo(repo);
  const firstAuthor = path.join(root, "first-author");
  const secondAuthor = path.join(root, "second-author");
  git(repo, "worktree", "add", "-b", "task/first", firstAuthor, base);
  git(repo, "worktree", "add", "-b", "task/second", secondAuthor, base);
  const firstSource = commitFile(firstAuthor, "src/api.ts", "export const api = true;\n", "api");
  const secondSource = commitFile(secondAuthor, "src/ui.ts", "export const ui = true;\n", "ui");

  const first = await integrateDevelopmentCommit(repo, base, firstSource, base, ["src/"], "run-recovery");
  const merged = await integrateDevelopmentCommit(repo, first.sha, secondSource, base, ["src/"], "run-recovery");
  assert.deepEqual(git(repo, "rev-list", "--parents", "-n", "1", merged.sha).split(" "), [
    merged.sha, first.sha, secondSource,
  ]);
  assert.deepEqual(
    await integrateDevelopmentCommit(repo, first.sha, secondSource, base, ["src/"], "run-recovery"),
    merged,
    "retry after candidate-ref CAS returns the exact integrated commit",
  );

  const wrongLineage = git(repo, "commit-tree", `${merged.sha}^{tree}`, "-p", first.sha, "-m", "wrong lineage");
  git(repo, "update-ref", developmentCandidateRef("run-recovery"), wrongLineage, merged.sha);
  await assert.rejects(
    integrateDevelopmentCommit(repo, first.sha, secondSource, base, ["src/"], "run-recovery"),
    /run-owned integration ref moved/,
  );
});
