import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { runGit } from "../src/core/worktree.js";
import { missingOperation, summarizeCommittedPaths, WORKER_INPUTS } from "../src/core/worker_inputs.js";

it("requires verified non-mock write capability for a personally required Git commit", () => {
  const inputs = WORKER_INPUTS.parse({ requires: ["git_commit"] });
  assert.equal(missingOperation("codex", false, inputs), "git_commit");
  assert.equal(missingOperation("codex", false, inputs, ["git_commit"]), null);
  assert.equal(missingOperation("codex", true, inputs, ["git_commit"]), "git_commit");
  assert.equal(missingOperation("mock", false, inputs, ["git_commit"]), "git_commit");
  assert.equal(missingOperation("agy", false, undefined), null);
});

it("summarizes only bounded safe paths from an immutable commit pair", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "poly-review-summary-"));
  try {
    await runGit(repo, ["init", "-b", "main"]);
    await runGit(repo, ["config", "user.name", "Poly Test"]);
    await runGit(repo, ["config", "user.email", "poly@example.com"]);
    fs.writeFileSync(path.join(repo, "base.ts"), "export const base = true;\n");
    await runGit(repo, ["add", "base.ts"]);
    await runGit(repo, ["commit", "-m", "base"]);
    const base = (await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim();

    const source = path.join(repo, "src");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "a-visible.ts"), "VERY_SENSITIVE_SOURCE_TEXT\n");
    fs.writeFileSync(path.join(repo, ".env"), "SECRET_VALUE\n");
    fs.writeFileSync(path.join(repo, "credentials.json"), "PRIVATE_CREDENTIAL\n");
    for (let i = 0; i < 82; i++) fs.writeFileSync(path.join(source, `item-${i}.ts`), `unread source ${i}\n`);
    await runGit(repo, ["add", "-A"]);
    await runGit(repo, ["add", "-f", ".env"]);
    await runGit(repo, ["commit", "-m", "change source"]);
    const target = (await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim();

    fs.writeFileSync(path.join(repo, "uncommitted.ts"), "not in the pinned revision\n");
    const summary = await summarizeCommittedPaths(repo, target, base);
    assert.ok(summary.includes(`base ${base} and commit ${target}`));
    assert.ok(summary.includes("NOT a diff"));
    assert.ok(summary.includes("src/a-visible.ts"));
    assert.ok(summary.includes("Changed paths (85 total; 83 visible)"), summary);
    assert.ok(summary.includes("path(s) omitted"));
    assert.ok(Buffer.byteLength(summary) < 10 * 1024);
    assert.ok(!summary.includes(".env"));
    assert.ok(!summary.includes("credentials.json"));
    assert.ok(!summary.includes("VERY_SENSITIVE_SOURCE_TEXT"));
    assert.ok(!summary.includes("PRIVATE_CREDENTIAL"));
    assert.ok(!summary.includes("uncommitted.ts"));
    await assert.rejects(summarizeCommittedPaths(repo, "HEAD", base), /full immutable Git commit IDs/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
