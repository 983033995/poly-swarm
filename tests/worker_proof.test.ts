import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  missingRequiredWorkerEvidence,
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

  it("accepts persisted worker-event meta_json used by workflow consumers", () => {
    const events = [
      { kind: "tool_call" as const, title: "command_execution", content: "rg -F -e NEEDLE-7f13 src/engine.ts", meta_json: "{\"callId\":\"db-1\"}" },
      { kind: "tool_result" as const, title: "command_execution", content: "", meta_json: "{\"callId\":\"db-1\",\"exitCode\":0}" },
    ];
    assert.deepEqual(missingRequiredWorkerEvidence(req, events, scope), []);
  });
});
