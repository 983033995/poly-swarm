import { requiredOperationPrompt } from "../src/core/prepare_worker_inputs.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createWorkerOperationProofTracker,
  missingRequiredWorkerEvidence,
  missingTrackedWorkerEvidence,
  trackWorkerOperationProof,
  type RequiredWorkerOperation,
} from "../src/core/worker_proof.js";
import type { NormalizedEvent } from "../src/core/adapters/base.js";

const req: RequiredWorkerOperation[] = ["text_search"];
const scope = { text_search: { literal: "NEEDLE-7f13", path: "src/engine.ts" } };
const call = (content: string, callId = "call-1"): NormalizedEvent => ({
  kind: "tool_call", title: "command_execution", content, meta: { callId },
});
const result = (exitCode: number, callId = "call-1", content = ""): NormalizedEvent => ({
  kind: "tool_result", title: "command_execution", content, meta: { callId, exitCode },
});

describe("required operation proof", () => {
  it("requires a successful correlated search call, not a final answer or a read_file", () => {
    assert.deepEqual(missingRequiredWorkerEvidence(req, [
      { kind: "tool_call", title: "read_file", content: "{\"path\":\"src/engine.ts\"}", meta: { callId: "r" } },
      { kind: "tool_result", title: "read_file", content: "source", meta: { callId: "r", status: "completed" } },
      { kind: "text", title: "final", content: "I searched the source and found the bug." },
    ], scope), ["text_search"]);
  });

  it("matches the literal in pattern argv and its scoped file, with a successful exit", () => {
    const events = [
      call("rg -F -e NEEDLE-7f13 src/engine.ts"),
      result(0),
    ];
    assert.deepEqual(missingRequiredWorkerEvidence(req, events, scope), []);
    assert.deepEqual(missingRequiredWorkerEvidence(req, [call("rg -F -e NEEDLE-7f13 other.ts"), result(0)], scope), ["text_search"]);
    assert.deepEqual(missingRequiredWorkerEvidence(req, [call("rg -F -e DIFFERENT src/engine.ts"), result(0)], scope), ["text_search"]);
    assert.deepEqual(missingRequiredWorkerEvidence(req, [call("rg -e NEEDLE-7f13 src/engine.ts"), result(0)], scope), ["text_search"]);
  });

  it("does not interpret quoted text, pipes, or later failed commands as successful searches", () => {
    assert.deepEqual(missingRequiredWorkerEvidence(req, [call("echo 'rg -F -e NEEDLE-7f13 src/engine.ts'"), result(0)], scope), ["text_search"]);
    assert.deepEqual(missingRequiredWorkerEvidence(req, [call("echo NEEDLE-7f13 | rg -F -e NEEDLE-7f13 src/engine.ts"), result(0)], scope), ["text_search"]);
    assert.deepEqual(missingRequiredWorkerEvidence(req, [call("rg -F -e NEEDLE-7f13 src/engine.ts; false"), result(0)], scope), ["text_search"]);
    assert.deepEqual(missingRequiredWorkerEvidence(req, [call("rg -F -e NEEDLE-7f13 src/engine.ts"), result(2, "call-1", "permission denied")], scope), ["text_search"]);
  });

  it("accepts a completed no-match search but never binds an unknown result ID to another call", () => {
    assert.deepEqual(missingRequiredWorkerEvidence(req, [call("rg -F -e NEEDLE-7f13 src/engine.ts"), result(1)], scope), []);
    assert.deepEqual(missingRequiredWorkerEvidence(req,[call("/bin/zsh -lc 'rtk proxy rg -F -e NEEDLE-7f13 -- src/engine.ts'"),result(0)],scope),[]);
    assert.deepEqual(missingRequiredWorkerEvidence(req,[call("rg --help -F -e NEEDLE-7f13 src/engine.ts"),result(0)],scope),["text_search"]);
    const missingCall = result(0, "provider-call-id");
    assert.deepEqual(missingRequiredWorkerEvidence(req, [call("rg -F -e NEEDLE-7f13 src/engine.ts"), missingCall], scope), ["text_search"]);
    const ambiguous = [
      { ...call("rg -F -e NEEDLE-7f13 src/engine.ts"), meta: undefined },
      { ...call("rg -F -e NEEDLE-7f13 src/engine.ts"), meta: undefined },
      { kind: "tool_result" as const, title: "command_execution", content: "", meta: { exitCode: 0 } },
    ];
    assert.deepEqual(missingRequiredWorkerEvidence(req, ambiguous, scope), ["text_search"]);
  });

  it("requires a commit-bound Git read, not a string embedded in another argument or a redirected repository", () => {
    const sha = "a".repeat(40);
    const gitReq: RequiredWorkerOperation[] = ["git_read"];
    const gitScope = { git_read: { commit: sha } };
    const run = (cmd: string) => missingRequiredWorkerEvidence(gitReq, [
      { kind: "tool_call", title: "command_execution", content: cmd, meta: { callId: "g" } },
      { kind: "tool_result", title: "command_execution", content: "", meta: { callId: "g", exitCode: 0 } },
    ], gitScope);
    assert.deepEqual(run("git show " + sha), []);
    assert.deepEqual(run("git show --format " + sha + " HEAD"), ["git_read"]);
    assert.deepEqual(run("git -C /other show " + sha), ["git_read"]);
    assert.deepEqual(run("echo git show " + sha), ["git_read"]);
    assert.deepEqual(run("git status -- " + sha), ["git_read"]);
  });

  it("proves Git commit capability only from a successful direct commit command in the assigned checkout", () => {
    const required: RequiredWorkerOperation[] = ["git_commit"];
    const run = (cmd: string, exitCode: number, content = "") => {
      const tracker = createWorkerOperationProofTracker(required);
      trackWorkerOperationProof(tracker, { kind: "tool_call", title: "command_execution", content: cmd, meta: { callId: "c" } });
      trackWorkerOperationProof(tracker, { kind: "tool_result", title: "command_execution", content, meta: { callId: "c", exitCode } });
      return tracker;
    };
    for (const cmd of ["git commit -m test", "rtk proxy git commit -m test", "/bin/zsh -lc 'rtk proxy git commit -m test'"]) {
      const tracker = run(cmd, 0);
      assert.equal(tracker.gitCommitCommandsSucceeded, 1);
      // A successful CLI exit is necessary, but only engine verification of a
      // new clean child commit can satisfy this operation.
      assert.deepEqual(missingTrackedWorkerEvidence(tracker), ["git_commit"]);
      tracker.satisfied.add("git_commit");
      assert.deepEqual(missingTrackedWorkerEvidence(tracker), []);
    }
    assert.equal(run("git commit -m test", 1, "hook failed").gitCommitCommandsSucceeded, 0);
    assert.equal(run("git commit --dry-run -m test", 0).gitCommitCommandsSucceeded, 1);
    assert.equal(run("git -C /other commit -m test", 0).gitCommitCommandsSucceeded, 0);
    assert.equal(run("GIT_DIR=/other/.git git commit -m test", 0).gitCommitCommandsSucceeded, 0);
    assert.equal(run("echo git commit -m test", 0).gitCommitCommandsSucceeded, 0);
    assert.equal(run("git add . && git commit -m test", 0).gitCommitCommandsSucceeded, 0);
    const denied = run("git commit -m test", 1, "fatal: cannot create '.git/index.lock': Operation not permitted");
    assert.equal(denied.gitWritePermissionDenied, true);
    const lockBusy = run("git add -- marker.txt", 1, "fatal: Unable to create '.git/index.lock': File exists.");
    assert.equal(lockBusy.gitWritePermissionDenied, false);
    assert.equal(lockBusy.gitWriteCommandFailed, true);
    const scoped = createWorkerOperationProofTracker(required, { git_commit: { path: "poly-swarm-capability-1234567890abcdef12345678.txt" } });
    trackWorkerOperationProof(scoped, { kind: "tool_call", title: "command_execution",
      content: "git add -- poly-swarm-capability-1234567890abcdef12345678.txt", meta: { callId: "a" } });
    trackWorkerOperationProof(scoped, { kind: "tool_result", title: "command_execution", content: "", meta: { callId: "a", exitCode: 0 } });
    trackWorkerOperationProof(scoped, { kind: "tool_call", title: "command_execution",
      content: "git add -- other.txt", meta: { callId: "b" } });
    trackWorkerOperationProof(scoped, { kind: "tool_result", title: "command_execution", content: "", meta: { callId: "b", exitCode: 0 } });
    trackWorkerOperationProof(scoped, { kind: "tool_call", title: "command_execution",
      content: "git commit -m 'Poly Swarm capability calibration'", meta: { callId: "c" } });
    trackWorkerOperationProof(scoped, { kind: "tool_result", title: "command_execution", content: "", meta: { callId: "c", exitCode: 0 } });
    assert.equal(scoped.gitAddTargetsSucceeded.has("poly-swarm-capability-1234567890abcdef12345678.txt"), true);
    assert.equal(scoped.gitCommitCommandsSucceeded, 1);
    assert.deepEqual(missingTrackedWorkerEvidence(scoped), ["git_commit"]);
  });

  it("accepts persisted worker-event meta_json used by workflow consumers", () => {
    const events = [
      { kind: "tool_call" as const, title: "command_execution", content: "rg -F -e NEEDLE-7f13 src/engine.ts", meta_json: "{\"callId\":\"db-1\"}" },
      { kind: "tool_result" as const, title: "command_execution", content: "", meta_json: "{\"callId\":\"db-1\",\"exitCode\":0}" },
    ];
    assert.deepEqual(missingRequiredWorkerEvidence(req, events, scope), []);
  });
});


describe("AGY run_command receipts", () => {
  it("recognizes successful compound shell calls without inferring individual operations", () => {
    const start = { kind: "tool_call", title: "run_command", content: JSON.stringify({ CommandLine: "node --test && git status" }) } as const;
    const done = { kind: "tool_result", title: "run_command", content: "Command exited with code 0.\n\nCommand output:\nok", meta_json: '{"status":"completed"}' } as const;
    assert.deepEqual(missingRequiredWorkerEvidence(["workspace_shell", "git_read", "git_commit"], [start, done]), ["git_read", "git_commit"]);
    for (const events of [
      [start, { ...done, content: "Command exited with code 1.\n" + done.content }],
      [start, { ...done, content: "done" }], [start, start, done],
      [{ ...start, content: "{}" }, done], [start, { ...done, meta: { status: "completed", exitCode: 1 } }],
      [start, { ...done, kind: "error" as const }], [start, { ...done, meta: { status: "completed", callId: "unmatched" } }],
    ]) assert.deepEqual(missingRequiredWorkerEvidence(["workspace_shell"], events), ["workspace_shell"]);
  });
});


it("distinguishes CLI execution from native write proof before a side effect", () => {
  const prompt = requiredOperationPrompt({ requires: ["workspace_write", "workspace_shell"] });
  assert.match(prompt, /native file-edit event.*CLI changes.*\[blocked\] before making changes/);
  assert.doesNotMatch(requiredOperationPrompt({ requires: ["workspace_shell"] }), /native file-edit event/);
  const events = [call("skill-hub update example"), result(0)];
  assert.deepEqual(missingRequiredWorkerEvidence(["workspace_shell", "workspace_write"], events), ["workspace_write"]);
  assert.deepEqual(missingRequiredWorkerEvidence(["workspace_write"], [
    { ...call("{}"), title: "apply_patch" }, { ...result(0), title: "apply_patch" },
  ]), []);
});

it("counts a verified compound shell receipt without crediting its individual commands", () => {
  const start = call("cd demo && git add -- a && git commit -m fix && git show HEAD && rg -F example .");
  const done = { ...result(0), meta: { callId: "call-1", status: "completed", exitCode: 0 } };
  const tracker = createWorkerOperationProofTracker(["workspace_shell", "git_commit", "text_search", "git_read", "workspace_write"]);
  for (const event of [start, done]) trackWorkerOperationProof(tracker, event);
  assert.deepEqual([...tracker.satisfied], ["workspace_shell"]);
  assert.equal(tracker.gitCommitCommandsSucceeded, 0);
  assert.equal(tracker.gitAddCommandSucceeded, false);
  for (const meta of [{ exitCode: 1 }, { callId: "another" }, { sandboxDenied: true }, { status: "failed" }, { unverified: true }]) {
    assert.deepEqual(missingRequiredWorkerEvidence(["workspace_shell"], [start, { ...done, meta: { ...done.meta, ...meta } }]), ["workspace_shell"]);
  }
});
