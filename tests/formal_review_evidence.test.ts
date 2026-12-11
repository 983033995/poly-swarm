import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runGit } from "../src/core/worktree.js";
import { readFixedCommitReviewDiff } from "../src/core/formal_review_evidence.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("fixed commit review evidence", () => {
  it("states the verified first parent or empty-tree root, and rejects non-ancestor bases", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "poly-fixed-review-evidence-"));
    dirs.push(repo);
    await runGit(repo, ["init", "--initial-branch=main"]);
    await runGit(repo, ["config", "user.name", "Poly Swarm Test"]);
    await runGit(repo, ["config", "user.email", "poly-swarm-test@example.invalid"]);
    fs.writeFileSync(path.join(repo, "root.ts"), "export const root = true;\n");
    await runGit(repo, ["add", "root.ts"]);
    await runGit(repo, ["commit", "-m", "root fixture"]);
    const rootOid = (await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim();

    const rootEvidence = await readFixedCommitReviewDiff(repo, rootOid);
    assert.equal(rootEvidence.targetOid, rootOid);
    assert.equal(rootEvidence.baseOid, null);
    assert.equal(rootEvidence.baseLabel, "the empty tree (root commit)");
    assert.ok(rootEvidence.patch.endsWith("+export const root = true;\n"), "preserve exact patch bytes including its ending");

    fs.writeFileSync(path.join(repo, "root.ts"), "export const root = false;\n");
    await runGit(repo, ["add", "root.ts"]);
    await runGit(repo, ["commit", "-m", "child fixture"]);
    const childOid = (await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim();
    const childEvidence = await readFixedCommitReviewDiff(repo, childOid);
    assert.equal(childEvidence.baseOid, rootOid);
    assert.match(childEvidence.patch, /-export const root = true/);
    assert.match(childEvidence.patch, /\+export const root = false/);

    await runGit(repo, ["replace", childOid, rootOid]);
    const replacementEvidence = await readFixedCommitReviewDiff(repo, childOid);
    assert.equal(replacementEvidence.targetOid, childOid);
    assert.match(replacementEvidence.patch, /\+export const root = false/);
    assert.doesNotMatch(replacementEvidence.patch, /\+export const root = true/);

    await assert.rejects(readFixedCommitReviewDiff(repo, rootOid, childOid), /not an ancestor/);
    await assert.rejects(readFixedCommitReviewDiff(repo, "HEAD"), /full immutable commit IDs/);
  });
});
