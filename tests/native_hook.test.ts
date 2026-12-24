import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mapNativeHookPayload } from "../src/server/native_hook.js";

describe("native host hook mapping", () => {
  it("maps Codex subagent lifecycle hooks without copying prompt text", () => {
    const started = mapNativeHookPayload("codex", {
      hook_event_name: "SubagentStart",
      session_id: "session-a",
      cwd: "/repo",
      turn_id: "turn-a",
      agent_id: "agent-a",
      agent_type: "reviewer",
      model: "gpt-6-sol",
      prompt: "must not be persisted",
    });
    assert.deepEqual(started, {
      conversationId: "session-a",
      cwd: "/repo",
      event: {
        agent_id: "agent-a",
        event_id: "SubagentStart:agent-a:turn-a",
        kind: "started",
        turn_id: "turn-a",
        name: "reviewer",
        model: "gpt-6-sol",
      },
    });

    const stopped = mapNativeHookPayload("codex", {
      hook_event_name: "SubagentStop",
      session_id: "session-a",
      cwd: "/repo",
      turn_id: "turn-a",
      agent_id: "agent-a",
      agent_type: "reviewer",
    });
    assert.equal(stopped?.event.kind, "stopped");
    assert.equal(stopped?.event.agent_id, "agent-a");
    assert.equal(mapNativeHookPayload("codex", {
      hook_event_name: "SubagentStop",
      session_id: "session-a",
      cwd: "/repo",
      agent_type: "reviewer",
    }), null);
  });

  it("attributes model usage only when request, attempt, and agent are present", () => {
    const observed = mapNativeHookPayload("codex", {
      hook_event_name: "PostModelRequest",
      session_id: "session-a",
      cwd: "/repo",
      turn_id: "turn-a",
      agent_id: "agent-a",
      agent_type: "coder",
      request_id: "request-a",
      attempt_number: 2,
      model: "gpt-6-sol",
      status: "completed",
      response_id: "response-a",
      token_usage: {
        input_tokens: 120,
        output_tokens: 12,
        cached_input_tokens: 8,
        reasoning_output_tokens: 4,
        total_tokens: 144,
      },
      transcript_path: "/private/transcript.jsonl",
    });
    assert.deepEqual(observed?.event.usage, {
      scope: "request",
      total_tokens: 144,
      input_tokens: 120,
      output_tokens: 12,
      cache_read_tokens: 8,
      reasoning_tokens: 4,
    });
    assert.equal(observed?.event.event_id, "model:request-a:2:complete");

    const unkeyed = mapNativeHookPayload("codex", {
      hook_event_name: "PostModelRequest",
      session_id: "session-a",
      cwd: "/repo",
      agent_id: "agent-a",
      token_usage: { total_tokens: 900 },
    });
    assert.ok(unkeyed);
    assert.deepEqual(unkeyed.event.usage, { scope: "unknown", total_tokens: 900 });

    const responseKeyed = mapNativeHookPayload("codex", {
      hook_event_name: "PostModelRequest",
      session_id: "session-a",
      cwd: "/repo",
      agent_id: "agent-a",
      request_id: "x".repeat(181),
      response_id: "response-a",
      token_usage: { total_tokens: 900 },
    });
    assert.equal(responseKeyed?.event.event_id, "response:response-a:complete");
    assert.equal(responseKeyed?.event.usage?.total_tokens, 900);

    const longRequestWithoutResponse = mapNativeHookPayload("codex", {
      hook_event_name: "PostModelRequest",
      session_id: "session-a",
      cwd: "/repo",
      agent_id: "agent-a",
      request_id: "x".repeat(181),
      attempt_number: 1,
      token_usage: { total_tokens: 900 },
    });
    assert.equal(longRequestWithoutResponse?.event.usage?.scope, "unknown");

    const unattributedChild = mapNativeHookPayload("codex", {
      hook_event_name: "PostModelRequest",
      session_id: "session-a",
      cwd: "/repo",
      agent_type: "unknown-child",
      request_id: "request-a",
      attempt_number: 1,
      token_usage: { total_tokens: 900 },
    });
    assert.equal(unattributedChild, null);
  });

  it("limits Codex tool observations to safe IDs and tool labels", () => {
    const observed = mapNativeHookPayload("codex", {
      hook_event_name: "PostToolUse",
      session_id: "session-a",
      cwd: "/repo",
      agent_id: "agent-a",
      tool_use_id: "call-a",
      tool_name: "Read",
      tool_input: { path: "/private/secret" },
      tool_response: "private output",
    });
    assert.deepEqual(observed?.event, {
      agent_id: "agent-a",
      event_id: "tool:call-a:complete",
      kind: "tool_completed",
      tool: "Read",
    });
    assert.equal(mapNativeHookPayload("codex", {
      hook_event_name: "PostToolUse",
      session_id: "session-a",
      cwd: "/repo",
      agent_id: "agent-a",
      tool_use_id: "call-a",
      tool_name: "run_command\nprivate command",
    }), null);

    const mainTool = mapNativeHookPayload("codex", {
      hook_event_name: "PostToolUse",
      session_id: "session-a",
      cwd: "/repo",
      tool_use_id: "root-call",
      tool_name: "Read",
    });
    assert.equal(mainTool, null, "the parent session ID alone cannot attribute a tool call");
  });

  it("maps Antigravity subagent invocation return under the main agent without inventing a child", () => {
    const payload = {
      hookEventName: "PostToolUse",
      conversationId: "conversation-a",
      cwd: "/repo",
      toolCall: {
        id: "invoke-call-a",
        name: "invoke_subagent",
        args: { name: "researcher", prompt: "private prompt" },
      },
      stepIdx: 4,
      modelName: "gemini-4-hydrogen-xhigh",
    };
    // The parent's tool return does not establish a trusted child identity.
    assert.deepEqual(mapNativeHookPayload("antigravity", payload), {
      conversationId: "conversation-a",
      cwd: "/repo",
      event: {
        agent_id: "__main__",
        event_id: "tool:invoke-call-a",
        kind: "tool_completed",
        tool: "invoke_subagent",
        status: "returned",
      },
    });

    assert.equal(mapNativeHookPayload("antigravity", {
      ...payload,
      toolCall: { ...payload.toolCall, id: "" },
    }), null);

    const failed = mapNativeHookPayload("antigravity", { ...payload, error: "denied" });
    assert.equal(failed?.event.agent_id, "__main__");
    assert.equal(failed?.event.status, "failed");
    assert.equal(failed?.event.usage, undefined);
  });

  it("links an Antigravity child only under an explicit root and waits for full idle", () => {
    const payload = { conversationId: "child", rootConversationId: "root", cwd: "/repo", executionNum: 1 };
    const map = (fields: Record<string, unknown>) => mapNativeHookPayload("antigravity", { ...payload, ...fields });
    assert.deepEqual(map({ hookEventName: "SessionStart" }), {
      conversationId: "root", cwd: "/repo", event: { agent_id: "child", kind: "started", event_id: "session:start" },
    });
    assert.equal(map({ hookEventName: "SessionStart", rootConversationId: undefined }), null);
    assert.equal(map({ hookEventName: "Stop", rootConversationId: "" }), null);
    assert.equal(map({ hookEventName: "Stop", rootConversationId: "child", fullyIdle: true }), null);
    assert.equal(map({ hookEventName: "Stop", fullyIdle: false })?.event.kind, "progress");
    assert.equal(map({ hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL" })?.event.kind, "stopped");
    assert.equal(map({ hookEventName: "Stop", fullyIdle: true, terminationReason: "USER_CANCELED" })?.event.kind, "cancelled");
    assert.equal(map({ hookEventName: "Stop", fullyIdle: true, terminationReason: "ERROR" })?.event.kind, "failed");
    const invocation = map({ hookEventName: "PostInvocation", invocationNum: 0, initialNumSteps: 3, modelName: "agy-test" });
    assert.deepEqual(invocation?.event, { agent_id: "child", event_id: "invocation:3:0", kind: "model_result", model: "agy-test" });
    const toolCall = { id: "123", name: "read_file", args: { file: "private source" } };
    assert.equal(map({ hookEventName: "PostToolUse", toolCall, rootConversationId: "child" }), null);
    const seen = map({ hookEventName: "PostToolUse", toolCall });
    assert.equal(seen?.event.agent_id, "child");
    assert.equal(seen?.event.tool, "read_file");
    assert.doesNotMatch(JSON.stringify(seen), /private source/);
  });

  it("rejects untrusted paths, unsupported hosts, and oversized identifiers", () => {
    assert.equal(mapNativeHookPayload("codex", {
      hook_event_name: "SubagentStart",
      session_id: "session-a",
      cwd: "relative/path",
      agent_id: "agent-a",
    }), null);
    assert.equal(mapNativeHookPayload("workbuddy", {
      hook_event_name: "SubagentStart",
      session_id: "session-a",
      cwd: "/repo",
      agent_id: "agent-a",
    }), null);
    assert.equal(mapNativeHookPayload("codex", {
      hook_event_name: "SubagentStart",
      session_id: "session-a",
      cwd: "/repo",
      agent_id: "x".repeat(181),
      agent_type: "child",
    }), null);
  });
});
