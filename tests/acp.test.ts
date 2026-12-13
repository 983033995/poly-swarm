import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { runAcpTurn } from "../src/core/adapters/acp_client.js";
import type { AdapterApprovalRequest, AdapterTurnApprovalBridge } from "../src/core/adapters/base.js";
import { CodeBuddyAdapter } from "../src/core/adapters/codebuddy.js";
import { ApprovalManager, type ApprovalTurnContext } from "../src/core/approvals.js";
import { PolySwarmDB } from "../src/core/db.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

const AGENT = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";

const scenario = process.env.ACP_SCENARIO || process.argv[2] || "happy";
const logPath = process.env.ACP_LOG || "";
const frames = [];
const inbound = [];
let buf = "";
const send = (obj) => {
  frames.push(obj);
  process.stdout.write(JSON.stringify(obj) + "\\n");
};
const answers = [];
const marks = { promptAt: 0, sigtermAt: 0 };
const dump = () => {
  if (!logPath) return;
  const tmp = logPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({ argv: process.argv.slice(2), inbound, frames, scenario, answers, marks }));
  fs.renameSync(tmp, logPath);
};
const caps = () => {
  if (scenario === "resume") return { session: { resume: true } };
  if (scenario === "resume-obj") return { sessionCapabilities: { resume: {} } };
  if (scenario === "model" || scenario === "argv") {
    return { loadSession: true, methods: ["session/set_config_option"] };
  }
  if (scenario === "both") return { loadSession: true, resumeSession: true };
  return { loadSession: true };
};

let promptId = null;
let sessionId = null;
const permAnswers = [];
let unknownAnswer = null;
let holdExit = scenario === "linger" || scenario === "delivery-fail" || scenario === "oversize-init" || scenario === "reap-hold" || scenario === "reap-cancel" || scenario === "perm-settled" || scenario === "perm-oversize" || scenario === "pipe-hold";
if (scenario === "oversize-init" || scenario === "reap-hold" || scenario === "reap-cancel") {
  setInterval(() => {}, 1000);
}

function finishPrompt(text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });
  if (scenario === "replay" || scenario === "resume") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "usage", usage: { input_tokens: 5, output_tokens: 2 } } },
    });
  }
  send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  dump();
}

function options() {
  return [
    { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
    { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
  ];
}

function permission(id, toolCall, sessionOverride) {
  send({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: { sessionId: sessionOverride === undefined ? sessionId : sessionOverride, toolCall, options: options() },
  });
}

function sendPermissions() {
  if (scenario === "slow" || scenario === "abort") {
    permission("slow-1", {
      toolCallId: "s1", title: "Read", kind: "read", toolName: "Read", rawInput: { file_path: "note.txt" },
    });
    return;
  }
  if (scenario === "policy") {
    const inside = process.env.ACP_INSIDE || "note.txt";
    const outside = process.env.ACP_OUTSIDE || "../secret";
    permission("p-read", {
      toolCallId: "r1", title: "Read note", kind: "read", toolName: "Read",
      rawInput: { file_path: inside }, locations: [{ path: inside }],
    });
    permission(2, {
      toolCallId: "b1", title: "Bash", kind: "execute", toolName: "Bash", rawInput: { command: "ls" },
    });
    permission("p-out", {
      toolCallId: "o1", title: "Read secret", kind: "read", toolName: "Read", rawInput: { path: outside },
    });
    permission("p-write", {
      toolCallId: "w1", title: "Write", kind: "edit", toolName: "Write", rawInput: { file_path: inside },
    });
    return;
  }
  permission("perm-str", {
    toolCallId: "c1", title: "Read", kind: "read", toolName: "Read", rawInput: { file_path: "a.txt" },
  });
  permission(7, { toolCallId: "c2", title: "Edit", kind: "edit", toolName: "Edit" });
  send({ jsonrpc: "2.0", id: "unk-1", method: "fs/read_text_file", params: { path: "a.txt" } });
}

function summarize(answer) {
  const outcome = answer.result && answer.result.outcome;
  return JSON.stringify(answer.id) + ":" + (outcome && outcome.outcome) + ":" + ((outcome && outcome.optionId) || "");
}

function maybeDone() {
  if (scenario === "slow" || scenario === "abort") {
    if (permAnswers.length >= 1) finishPrompt("slow-ok");
    return;
  }
  if (scenario === "policy" && permAnswers.length >= 4) {
    finishPrompt(permAnswers.map(summarize).join(","));
    return;
  }
  if (scenario === "perm-gate" && permAnswers.length >= 3) {
    finishPrompt(permAnswers.map(summarize).join("|"));
    return;
  }
  if (scenario === "perms" && permAnswers.length >= 2 && unknownAnswer) {
    finishPrompt(permAnswers.map(summarize).join("|") + "|err:" + unknownAnswer.code);
  }
  if (scenario === "perm-batch" && permAnswers.length >= 1) {
    answers.push(summarize(permAnswers[0]));
    dump();
    process.exit(0);
  }
  if ((scenario === "perm-settled" || scenario === "perm-oversize") && permAnswers.length >= 1) {
    answers.splice(0, answers.length, ...permAnswers.map(summarize));
    dump();
  }
}

function replayHistory(text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "tool_call", title: "Old tool", toolCallId: "old", kind: "read" } },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "usage", usage: { input_tokens: 999, output_tokens: 9 } } },
  });
}

function onMessage(msg) {
  if (msg.method) inbound.push({ method: msg.method, id: msg.id, params: msg.params });
  try {
  onMessageBody(msg);
  } finally {
    if (scenario === "cancel-init") dump();
  }
}
function onMessageBody(msg) {
  if (msg.method === "initialize") {
    const reply = () => send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: caps() } });
    if (scenario === "cancel-init") {
      process.stderr.write("ACP_READY\\n");
      dump();
      setTimeout(reply, 150);
      return;
    }
    if (scenario === "oversize-init") {
      process.stdout.write("X".repeat(4 * 1024 * 1024 + 64) + "\\n");
      setTimeout(() => {
        reply();
        dump();
      }, 200);
      return;
    }
    reply();
    return;
  }
  if (msg.method === "session/new") {
    if (scenario === "perm-gate") {
      send({
        jsonrpc: "2.0",
        id: "early-perm",
        method: "session/request_permission",
        params: {
          sessionId: "sess-new",
          toolCall: { toolCallId: "early", title: "Early", kind: "read", toolName: "Read", rawInput: { file_path: "a.txt" } },
          options: options(),
        },
      });
    }
    sessionId = "sess-new";
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/load" || msg.method === "session/resume") {
    if ((scenario === "resume" || scenario === "resume-obj") && msg.method !== "session/resume") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "load not advertised" } });
      return;
    }
    if ((scenario === "replay" || scenario === "both") && msg.method !== "session/load") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "expected load" } });
      return;
    }
    sessionId = msg.params.sessionId;
    replayHistory(scenario === "resume" ? "OLD" : "HISTORICAL");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { applied: msg.params } });
    return;
  }
  if (msg.method === "session/cancel") {
    dump();
    process.exit(0);
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    sessionId = (msg.params && msg.params.sessionId) || sessionId;
    if (scenario === "disconnect") {
      process.stderr.write("socket hang up\\n");
      dump();
      process.exit(1);
    }
    if (scenario === "auth") {
      process.stderr.write("not logged in\\n");
      dump();
      process.exit(1);
    }
    if (scenario === "huge") {
      process.stdout.write("A".repeat(4 * 1024 * 1024 + 64));
      return;
    }
    if (scenario === "timeout") return;
    if (scenario === "linger") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lingered" } } },
      });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      setTimeout(() => {
        dump();
        process.exit(0);
      }, 1800);
      return;
    }
    if (scenario === "delivery-unknown") {
      permission("unk-del", { toolCallId: "u1", title: "Read", kind: "read", toolName: "Read", rawInput: { file_path: "a.txt" } });
      setTimeout(() => {
        dump();
        process.exit(0);
      }, 20);
      return;
    }
    if (scenario === "delivery-fail") {
      holdExit = true;
      permission("fail-1", { toolCallId: "f1", title: "Read", kind: "read", toolName: "Read", rawInput: { file_path: "a.txt" } });
      fs.closeSync(0);
      setTimeout(() => {
        dump();
        process.exit(0);
      }, 500);
      return;
    }
    if (scenario === "perm-gate") {
      permission("wrong-perm", {
        toolCallId: "wrong", title: "Wrong session", kind: "read", toolName: "Read", rawInput: { file_path: "a.txt" },
      }, "other-session");
      permission("live-perm", {
        toolCallId: "live", title: "Live", kind: "read", toolName: "Read", rawInput: { file_path: "a.txt" },
      });
      return;
    }
    if (scenario === "reap-hold" || scenario === "reap-cancel") {
      holdExit = true;
      marks.promptAt = Date.now();
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "held" } } },
      });
      return;
    }
    if (scenario === "perm-settled" || scenario === "perm-oversize") {
      holdExit = true;
      const permLine = JSON.stringify({
        jsonrpc: "2.0",
        id: "late-allow",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "late", title: "Read note", kind: "read", toolName: "Read", rawInput: { file_path: "note.txt" } },
          options: options(),
        },
      });
      const tail = scenario === "perm-settled"
        ? JSON.stringify({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } }) + "\\n"
        : "Y".repeat(4 * 1024 * 1024 + 32) + "\\n";
      process.stdout.write(permLine + "\\n" + tail);
      setTimeout(() => {
        dump();
        process.exit(0);
      }, 800);
      return;
    }
    if (scenario === "late-refusal" || scenario === "late-error" || scenario === "late-ok") {
      holdExit = true;
      const line = scenario === "late-error"
        ? JSON.stringify({ jsonrpc: "2.0", id: promptId, error: { code: -32000, message: "prompt failed" } })
        : JSON.stringify({
          jsonrpc: "2.0",
          id: promptId,
          result: scenario === "late-refusal"
            ? { stopReason: "refusal", message: "refused late" }
            : { stopReason: "end_turn" },
        });
      // Start the drain clock only after the helper is ready; on busy CI a cold
      // Node process can take longer to launch than the entire post-exit window.
      const kid = spawn(process.execPath, ["-e", "process.on('SIGHUP',()=>{}); process.once('disconnect',()=>setTimeout(()=>process.stdout.write(process.argv[1]+String.fromCharCode(10),()=>process.exit(0)),25)); process.send('ready');", line], {
        detached: true, stdio: ["inherit", "inherit", "inherit", "ipc"],
      });
      marks.grandchild = kid.pid || 0;
      dump();
      kid.once("message", () => process.exit(0));
      return;
    }
    if (scenario === "group-exit-cancel" || scenario === "group-exit-ok") {
      holdExit = true;
      if (scenario === "group-exit-ok") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "kept" } } },
        });
        send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      }
      const afterExit = logPath + ".after";
      const disconnected = afterExit + ".disconnected";
      const kidCode = [
        "const fs = require('node:fs');",
        "process.on('SIGTERM', () => {});",
        "process.on('message', (message) => { if (message === 'disconnect') process.send('disconnect-ready'); });",
        "process.once('disconnect', () => {",
        "  fs.writeFileSync(process.argv[1] + '.disconnected', 'disconnected');",
        "  setTimeout(() => fs.writeFileSync(process.argv[1], 'after-exit'), 40);",
        "});",
        "setInterval(() => {}, 1000);",
        "process.send('ready');",
      ].join("\\n");
      const kid = spawn(process.execPath, ["-e", kidCode, afterExit], {
        stdio: ["inherit", "inherit", "inherit", "ipc"],
      });
      marks.grandchild = kid.pid || 0;
      marks.leaderExit = 1;
      dump();
      kid.on("message", (message) => {
        if (message === "ready") {
          kid.send("disconnect");
          return;
        }
        if (message !== "disconnect-ready") return;
        kid.disconnect();
        const deadline = Date.now() + 2000;
        const waitForDisconnect = () => {
          if (require("node:fs").existsSync(disconnected)) {
            process.exit(0);
            return;
          }
          if (Date.now() >= deadline) {
            process.stderr.write("helper IPC disconnect handshake timed out\\n");
            process.exit(1);
            return;
          }
          setTimeout(waitForDisconnect, 5);
        };
        waitForDisconnect();
      });
      return;
    }
    if (scenario === "group-kill") {
      holdExit = true;
      const kid = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{}, 1000);"], {
        stdio: "inherit",
      });
      marks.grandchild = kid.pid || 0;
      dump();
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "group-ready" } } },
      });
      return;
    }
    if (scenario === "pipe-hold") {
      holdExit = true;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "held-pipe" } } },
      });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      const kid = spawn(process.execPath, ["-e", "process.on('SIGHUP',()=>{}); setTimeout(()=>{}, 20000);"], {
        detached: true,
        stdio: "inherit",
      });
      kid.unref();
      marks.grandchild = kid.pid || 0;
      dump();
      setTimeout(() => process.exit(0), 40);
      return;
    }
    if (scenario === "perm-batch") {
      const resultLine = JSON.stringify({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      const permLine = JSON.stringify({
        jsonrpc: "2.0",
        id: "late-perm",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "late", title: "Late", kind: "read", toolName: "Read", rawInput: { file_path: "a.txt" } },
          options: options(),
        },
      });
      process.stdout.write(resultLine + "\\n" + permLine + "\\n");
      return;
    }
    if (scenario === "crlf-split") {
      const prefix = '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"' + sessionId + '","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"';
      const suffix = '"}}}}';
      const pad = 4 * 1024 * 1024 - Buffer.byteLength(prefix + suffix);
      const line = prefix + "S" + "x".repeat(pad - 1) + suffix;
      const rest = () => {
        process.stdout.write("\\n");
        send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
        dump();
      };
      if (process.stdout.write(line + "\\r")) setTimeout(rest, 80);
      else process.stdout.once("drain", () => setTimeout(rest, 40));
      return;
    }
    if (scenario === "exact4" || scenario === "over4") {
      const prefix = '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"' + sessionId + '","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"';
      const suffix = '"}}}}';
      const target = scenario === "exact4" ? 4 * 1024 * 1024 : 4 * 1024 * 1024 + 1;
      const pad = target - Buffer.byteLength(prefix + suffix);
      const line = prefix + "x".repeat(pad) + suffix;
      process.stdout.write('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"' + sessionId + '","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"HEAD"}}}}\\n');
      process.stdout.write(line + "\\n");
      if (scenario === "exact4") send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      dump();
      return;
    }
    if (scenario === "perms" || scenario === "slow" || scenario === "policy" || scenario === "abort") {
      sendPermissions();
      return;
    }
    if (scenario === "replay" || scenario === "resume" || scenario === "resume-obj") {
      finishPrompt("LIVE");
      return;
    }
    if (scenario === "progress-only" || scenario === "nested-agent") {
      const update = data => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: data } });
      update({ sessionUpdate: "agent_message_chunk", text: "[done] progress" });
      if (scenario === "progress-only") update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
      else update({ sessionUpdate: "agent_message_chunk", subagentId: "nested", text: "[done] child" });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      dump();
      return;
    }
    if (scenario === "final-boundary") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[review_fail] commit: " + "a".repeat(40) } } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "tool_call", title: "Read note", toolCallId: "t1", kind: "read" } },
      });
      finishPrompt("[review_pass] commit: " + "b".repeat(40));
      return;
    }
    if (scenario === "truncated-final") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[review_pass] commit: " + "b".repeat(40) } } },
      });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "max_tokens" } });
      dump();
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello ACP" } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "tool_call", title: "Read note", toolCallId: "t1", kind: "read" } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: { type: "text", text: "file" } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "usage", usage: { input_tokens: 11, output_tokens: 4 } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "other-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "IGNORE" } } },
    });
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    dump();
    return;
  }
  if (msg.id !== undefined && (msg.result || msg.error)) {
    if (msg.error) unknownAnswer = msg.error;
    else permAnswers.push(msg);
    maybeDone();
  }
}

process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    if (line.trim()) onMessage(JSON.parse(line));
    idx = buf.indexOf("\\n");
  }
});
process.stdin.on("end", () => {
  if (holdExit) return;
  dump();
  process.exit(0);
});
process.on("SIGTERM", () => {
  marks.sigtermAt = Date.now();
  dump();
  process.exit(0);
});
`;

function writeAgent(dir: string): string {
  const file = path.join(dir, "acp-agent.mjs");
  fs.writeFileSync(file, AGENT, { mode: 0o755 });
  return file;
}

function baseTurn(command: string, cwd: string, patch: Record<string, unknown> = {}) {
  return {
    command,
    args: ["happy"],
    cwd,
    prompt: "say hello",
    timeoutMs: 5000,
    onEvent: () => {},
    ...patch,
  };
}

describe("ACP client", () => {
  it("completes initialize, session/new, prompt, and live session updates", async () => {
    const dir = makeTempDir("poly-acp-happy-");
    const log = path.join(dir, "log.json");
    const result = await runAcpTurn(baseTurn(writeAgent(dir), dir, {
      args: ["happy"],
      env: { ACP_LOG: log },
    }));
    assert.equal(result.ok, true);
    assert.equal(result.outputText, "Hello ACP");
    assert.equal(result.sessionId, "sess-new");
    assert.equal(result.toolCallsCount, 1);
    assert.equal(result.usage.input_tokens, 11);
    assert.equal(result.usage.output_tokens, 4);
    assert.equal(result.outputText.includes("IGNORE"), false);
    assert.equal(result.outputText.includes("thinking"), false);
    assert.equal(result.finalReply, null, "a pre-tool response cannot stand in for the terminal reply");
    const trace = JSON.parse(fs.readFileSync(log, "utf8")) as {
      inbound: Array<{ method: string; params?: { clientCapabilities?: unknown } }>;
    };
    assert.deepEqual(trace.inbound.slice(0, 3).map((message) => message.method), ["initialize", "session/new", "session/prompt"]);
    assert.deepEqual(trace.inbound[0]?.params?.clientCapabilities, {});
  });

  it("binds an ACP terminal reply to end_turn and the last post-tool message only", async () => {
    const dir = makeTempDir("poly-acp-terminal-reply-");
    const terminal = await runAcpTurn(baseTurn(writeAgent(dir), dir, {
      args: ["final-boundary"],
    }));
    assert.equal(terminal.ok, true);
    assert.equal(terminal.finalReply, "[review_pass] commit: " + "b".repeat(40));

    const truncated = await runAcpTurn(baseTurn(writeAgent(dir), dir, {
      args: ["truncated-final"],
    }));
    assert.equal(truncated.ok, true);
    assert.equal(truncated.finalReply, null);
    for (const scenario of ["progress-only", "nested-agent"]) {
      const progress = await runAcpTurn(baseTurn(writeAgent(dir), dir, { args: [scenario] }));
      assert.equal(progress.ok, true);
      assert.equal(progress.outputText, "[done] progress");
      assert.equal(progress.finalReply, null, scenario);
    }
  });

  it("ignores historical session/load and session/resume updates", async () => {
    const dir = makeTempDir("poly-acp-replay-");
    const load = await runAcpTurn(baseTurn(writeAgent(dir), dir, {
      args: ["replay"],
      sessionId: "sess-old",
    }));
    assert.equal(load.ok, true);
    assert.equal(load.outputText, "LIVE");
    assert.equal(load.sessionId, "sess-old");
    assert.equal(load.toolCallsCount, 0);
    assert.equal(load.usage.input_tokens, 5);
    assert.equal(load.outputText.includes("HISTORICAL"), false);

    const resume = await runAcpTurn(baseTurn(writeAgent(dir), dir, {
      args: ["resume"],
      sessionId: "sess-resume",
    }));
    assert.equal(resume.ok, true);
    assert.equal(resume.outputText, "LIVE");
    assert.equal(resume.outputText.includes("OLD"), false);
    assert.equal(resume.usage.input_tokens, 5);

    const bothLog = path.join(dir, "both.json");
    const both = await runAcpTurn(baseTurn(writeAgent(dir), dir, {
      args: ["both"],
      sessionId: "sess-both",
      env: { ACP_LOG: bothLog },
    }));
    assert.equal(both.ok, true);
    const trace = JSON.parse(fs.readFileSync(bothLog, "utf8")) as { inbound: Array<{ method: string }> };
    const methods = trace.inbound.map((message) => message.method);
    assert.ok(methods.includes("session/load"));
    assert.equal(methods.includes("session/resume"), false);
  });

  it("sets the model when session/set_config_option is advertised", async () => {
    const dir = makeTempDir("poly-acp-model-");
    const log = path.join(dir, "log.json");
    const result = await runAcpTurn(baseTurn(writeAgent(dir), dir, {
      args: ["model"],
      model: "glm-x",
      env: { ACP_LOG: log },
    }));
    assert.equal(result.ok, true);
    assert.equal(result.actualModel, "glm-x");
    const trace = JSON.parse(fs.readFileSync(log, "utf8")) as {
      inbound: Array<{ method: string }>;
      frames: Array<{ id?: number; result?: { applied?: { configId?: string; value?: string } } }>;
    };
    assert.ok(trace.inbound.some((message) => message.method === "session/set_config_option"));
    const applied = trace.frames.find((frame) => frame.result?.applied?.configId === "model");
    assert.equal(applied?.result?.applied?.value, "glm-x");
  });

  it("answers concurrent permission requests, rejects unknown reverse RPC, and pauses idle time", async () => {
    const dir = makeTempDir("poly-acp-perm-");
    let active = 0;
    let maxActive = 0;
    const deliveries: Array<[string, string]> = [];
    const bridge: AdapterTurnApprovalBridge = {
      async requestApproval(req: AdapterApprovalRequest) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 40));
        active -= 1;
        if (req.rpcId === "perm-str") {
          return {
            approvalId: "appr-allow",
            decision: "allow_once",
            selectedOptionId: "allow-once",
            reasonCode: "user_approved",
          };
        }
        return {
          approvalId: "appr-reject",
          decision: "reject_once",
          selectedOptionId: "reject-once",
          reasonCode: "user_rejected",
        };
      },
      markDelivery(id, status) {
        deliveries.push([id, status]);
      },
    };
    const result = await runAcpTurn(baseTurn(writeAgent(dir), dir, {
      args: ["perms"],
      approvalBridge: bridge,
    }));
    assert.equal(result.ok, true);
    assert.ok(maxActive >= 2);
    assert.match(result.outputText, /"perm-str":selected:allow-once/);
    assert.match(result.outputText, /7:selected:reject-once/);
    assert.match(result.outputText, /err:-32601/);
    assert.deepEqual(deliveries.map((row) => row[1]), ["sent", "sent"]);

    const slow = await runAcpTurn(baseTurn(writeAgent(dir), dir, {
      args: ["slow"],
      idleTimeoutMs: 1200,
      timeoutMs: 8000,
      approvalBridge: {
        async requestApproval() {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          return {
            approvalId: "appr-slow",
            decision: "allow_once" as const,
            selectedOptionId: "allow-once",
            reasonCode: "user_approved" as const,
          };
        },
        markDelivery() {},
      },
    }));
    assert.equal(slow.ok, true, slow.errorMessage ?? "");
    assert.equal(slow.outputText, "slow-ok");
    assert.equal(slow.errorKind, "none");
  });

  it("cancels on abort, times out, rejects oversized frames, and classifies a dead process", async () => {
    const dir = makeTempDir("poly-acp-fail-");
    const command = writeAgent(dir);
    const controller = new AbortController();
    const aborting = runAcpTurn(baseTurn(command, dir, {
      args: ["abort"],
      timeoutMs: 5000,
      signal: controller.signal,
      approvalBridge: {
        requestApproval(_req: AdapterApprovalRequest, signal?: AbortSignal) {
          return new Promise((resolve) => {
            const finish = () => resolve({
              approvalId: "appr-abort",
              decision: "cancelled" as const,
              selectedOptionId: null,
              reasonCode: "turn_cancelled" as const,
            });
            if (signal?.aborted) finish();
            else signal?.addEventListener("abort", finish, { once: true });
          });
        },
      },
    }));
    setTimeout(() => controller.abort(), 80);
    const aborted = await aborting;
    assert.equal(aborted.ok, false);
    assert.equal(aborted.errorKind, "cancelled");

    const timed = await runAcpTurn(baseTurn(command, dir, { args: ["timeout"], timeoutMs: 400 }));
    assert.equal(timed.ok, false);
    assert.equal(timed.errorKind, "timeout");

    const huge = await runAcpTurn(baseTurn(command, dir, { args: ["huge"], timeoutMs: 5000 }));
    assert.equal(huge.ok, false);
    assert.match(huge.errorMessage ?? "", /4 MiB/);

    const dropped = await runAcpTurn(baseTurn(command, dir, { args: ["disconnect"], timeoutMs: 4000 }));
    assert.equal(dropped.ok, false);
    assert.match(dropped.errorMessage ?? "", /closed|socket hang up/);

    const auth = await runAcpTurn(baseTurn(command, dir, { args: ["auth"], timeoutMs: 4000 }));
    assert.equal(auth.ok, false);
    assert.equal(auth.errorKind, "auth_error");
  });

  it("launches CodeBuddy ACP with default permissions and lets the approval manager decide", async () => {
    const dir = makeTempDir("poly-acp-cb-");
    const command = writeAgent(dir);
    const argvLog = path.join(dir, "argv.json");
    const readonlyArgs = await new CodeBuddyAdapter().runTurn({
      cwd: dir,
      prompt: "inspect",
      mode: "readonly",
      model: "glm-test",
      timeoutMs: 5000,
      hookMetricsDir: dir,
      override: { protocol: "acp", command, env: { ACP_SCENARIO: "argv", ACP_LOG: argvLog } },
      onEvent: () => {},
    });
    assert.equal(readonlyArgs.ok, true, readonlyArgs.errorMessage ?? "");
    const readonlyTrace = JSON.parse(fs.readFileSync(argvLog, "utf8")) as { argv: string[] };
    assert.ok(readonlyTrace.argv.includes("--acp"));
    assert.ok(readonlyTrace.argv.includes("--strict-mcp-config"));
    const modeIdx = readonlyTrace.argv.indexOf("--permission-mode");
    assert.equal(readonlyTrace.argv[modeIdx + 1], "default");
    assert.equal(readonlyTrace.argv.includes("dontAsk"), false);
    assert.deepEqual(readonlyTrace.argv.slice(readonlyTrace.argv.indexOf("--model"), readonlyTrace.argv.indexOf("--model") + 2), ["--model", "glm-test"]);

    const writeLog = path.join(dir, "write.json");
    const writeArgs = await new CodeBuddyAdapter().runTurn({
      cwd: dir,
      prompt: "edit",
      mode: "write",
      timeoutMs: 5000,
      hookMetricsDir: dir,
      override: { protocol: "acp", command, env: { ACP_SCENARIO: "argv", ACP_LOG: writeLog } },
      onEvent: () => {},
    });
    assert.equal(writeArgs.ok, true, writeArgs.errorMessage ?? "");
    const writeTrace = JSON.parse(fs.readFileSync(writeLog, "utf8")) as { argv: string[] };
    const writeMode = writeTrace.argv.indexOf("--permission-mode");
    assert.equal(writeTrace.argv[writeMode + 1], "acceptEdits");

    fs.writeFileSync(path.join(dir, "note.txt"), "hello");
    const db = new PolySwarmDB(dir);
    const swarm = db.createSwarm({ title: "acp", repo_root: dir });
    db.addWorker({
      swarm_id: swarm.id,
      name: "author",
      role: "author",
      capability: "author",
      backend: "codebuddy",
      workspace_mode: "share",
      workspace_path: dir,
    });
    const turn = db.createTurn({
      swarm_id: swarm.id,
      worker_name: "author",
      backend: "codebuddy",
      mode: "readonly",
      prompt_preview: "read",
      protocol: "acp",
    });
    const ctx: ApprovalTurnContext = {
      swarmId: swarm.id,
      workerName: "author",
      turnId: turn.id,
      ownerInstanceId: "inst-acp",
      backend: "codebuddy",
      protocol: "acp",
      connectionId: "acp-test",
      mode: "readonly",
      workspacePath: dir,
      sessionId: null,
    };
    const manager = new ApprovalManager(db);
    const policy = await new CodeBuddyAdapter().runTurn({
      cwd: dir,
      prompt: "read the note",
      mode: "readonly",
      timeoutMs: 5000,
      hookMetricsDir: dir,
      override: {
        protocol: "acp",
        command,
        env: { ACP_SCENARIO: "policy", ACP_INSIDE: "note.txt", ACP_OUTSIDE: "../secret" },
      },
      approvalBridge: {
        requestApproval: (req, signal) => manager.requestApproval(ctx, req, signal),
        markDelivery: (id, status) => manager.markDelivery(id, status),
      },
      onEvent: () => {},
    });
    assert.equal(policy.ok, true, policy.errorMessage ?? "");
    assert.match(policy.outputText, /"p-read":selected:allow-once/);
    assert.equal(policy.outputText.includes("allow-always"), false);
    assert.match(policy.outputText, /2:selected:reject-once/);
    assert.match(policy.outputText, /"p-out":selected:reject-once/);
    assert.match(policy.outputText, /"p-write":selected:reject-once/);
    const rows = db.listTurnApprovals(turn.id);
    assert.equal(rows.length, 4);
    const read = rows.find((row) => row.title === "Read note");
    assert.equal(read?.decision, "allow_once");
    assert.equal(read?.reason_code, "readonly_safe_tool");
    assert.equal(read?.delivery_status, "sent");
    assert.ok(rows.filter((row) => row.title !== "Read note").every((row) => row.decision === "reject_once" && row.reason_code === "readonly_blocked"));
    db.close();
  });

  it("resumes when sessionCapabilities.resume is an object and ignores a cancelled handshake", async () => {
    const dir = makeTempDir("poly-acp-resume-obj-");
    const command = writeAgent(dir);
    const resumeLog = path.join(dir, "resume.json");
    const resumed = await runAcpTurn(baseTurn(command, dir, {
      args: ["resume-obj"],
      sessionId: "sess-obj",
      env: { ACP_LOG: resumeLog },
    }));
    assert.equal(resumed.ok, true, resumed.errorMessage ?? "");
    assert.equal(resumed.outputText, "LIVE");
    const resumeTrace = JSON.parse(fs.readFileSync(resumeLog, "utf8")) as { inbound: Array<{ method: string }> };
    const resumeMethods = resumeTrace.inbound.map((message) => message.method);
    assert.ok(resumeMethods.includes("session/resume"));
    assert.equal(resumeMethods.includes("session/load"), false);

    const cancelLog = path.join(dir, "cancel.json");
    const controller = new AbortController();
    const pending = runAcpTurn(baseTurn(command, dir, {
      args: ["cancel-init"],
      signal: controller.signal,
      env: { ACP_LOG: cancelLog },
      timeoutMs: 8000,
      onEvent: (ev: { title?: string; content: string }) => {
        if (!controller.signal.aborted && ev.title === "stderr" && ev.content.includes("ACP_READY")) controller.abort();
      },
    }));
    const abortTimer = setTimeout(() => controller.abort(), 3000);
    const cancelled = await pending;
    clearTimeout(abortTimer);
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.errorKind, "cancelled");
    const cancelTrace = JSON.parse(fs.readFileSync(cancelLog, "utf8")) as { inbound: Array<{ method: string }> };
    assert.deepEqual(cancelTrace.inbound.map((message) => message.method), ["initialize"]);
  });

  it("keeps a completed prompt successful while the process exits slowly", async () => {
    const dir = makeTempDir("poly-acp-linger-");
    const log = path.join(dir, "linger.json");
    const result = await runAcpTurn(baseTurn(writeAgent(dir), dir, {
      args: ["linger"],
      idleTimeoutMs: 1500,
      timeoutMs: 8000,
      env: { ACP_LOG: log },
    }));
    assert.equal(result.ok, true, result.errorMessage ?? "");
    assert.equal(result.errorKind, "none");
    assert.equal(result.outputText, "lingered");
    const trace = JSON.parse(fs.readFileSync(log, "utf8")) as { inbound: Array<{ method: string }> };
    assert.equal(trace.inbound.some((message) => message.method === "session/cancel"), false);
  });

  it("cancels permission requests outside the active prompt and records failed or unknown delivery", async () => {
    const dir = makeTempDir("poly-acp-gate-");
    const command = writeAgent(dir);
    const calls: string[] = [];
    const gated = await runAcpTurn(baseTurn(command, dir, {
      args: ["perm-gate"],
      approvalBridge: {
        async requestApproval(req: AdapterApprovalRequest) {
          calls.push(String(req.rpcId));
          return {
            approvalId: "appr-live",
            decision: "allow_once" as const,
            selectedOptionId: "allow-once",
            reasonCode: "user_approved" as const,
          };
        },
        markDelivery() {},
      },
    }));
    assert.equal(gated.ok, true, gated.errorMessage ?? "");
    assert.deepEqual(calls, ["live-perm"]);
    assert.match(gated.outputText, /"early-perm":cancelled:/);
    assert.match(gated.outputText, /"wrong-perm":cancelled:/);
    assert.match(gated.outputText, /"live-perm":selected:allow-once/);

    const unknownDelivery = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("unknown delivery was not recorded")), 2000);
      void runAcpTurn(baseTurn(command, dir, {
        args: ["delivery-unknown"],
        timeoutMs: 4000,
        approvalBridge: {
          requestApproval() {
            return new Promise((done) => {
              setTimeout(() => done({
                approvalId: "appr-unknown",
                decision: "allow_once" as const,
                selectedOptionId: "allow-once",
                reasonCode: "user_approved" as const,
              }), 150);
            });
          },
          markDelivery(_id: string, status: "sent" | "failed" | "unknown") {
            clearTimeout(timer);
            resolve(status);
          },
        },
      })).catch((err: unknown) => reject(err instanceof Error ? err : new Error(String(err))));
    });
    assert.equal(await unknownDelivery, "unknown");

    const failedDelivery = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("failed delivery was not recorded")), 2000);
      void runAcpTurn(baseTurn(command, dir, {
        args: ["delivery-fail"],
        timeoutMs: 4000,
        approvalBridge: {
          async requestApproval() {
            await new Promise((resolve) => setTimeout(resolve, 80));
            return {
              approvalId: "appr-failed",
              decision: "allow_once" as const,
              selectedOptionId: "allow-once",
              reasonCode: "user_approved" as const,
            };
          },
          markDelivery(_id: string, status: "sent" | "failed" | "unknown") {
            clearTimeout(timer);
            resolve(status);
          },
        },
      })).catch((err: unknown) => reject(err instanceof Error ? err : new Error(String(err))));
    });
    assert.equal(await failedDelivery, "failed");
  });

  it("accepts a JSON line of exactly 4 MiB and rejects one extra byte", async () => {
    const dir = makeTempDir("poly-acp-frame-");
    const command = writeAgent(dir);
    const exact = await runAcpTurn(baseTurn(command, dir, { args: ["exact4"], timeoutMs: 8000 }));
    assert.equal(exact.ok, true, exact.errorMessage ?? "");
    assert.equal(exact.outputText.startsWith("HEAD"), true);
    assert.ok(exact.outputText.length > 1024 * 1024);

    const over = await runAcpTurn(baseTurn(command, dir, { args: ["over4"], timeoutMs: 5000 }));
    assert.equal(over.ok, false);
    assert.match(over.errorMessage ?? "", /4 MiB/);
  });

  it("stops the handshake when a frame exceeds 4 MiB and does not wait for close", async () => {
    const dir = makeTempDir("poly-acp-oversize-init-");
    const log = path.join(dir, "oversize.json");
    const started = Date.now();
    const result = await Promise.race([
      runAcpTurn(baseTurn(writeAgent(dir), dir, {
        args: ["oversize-init"],
        idleTimeoutMs: 600_000,
        timeoutMs: 15_000,
        env: { ACP_LOG: log },
      })),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error("oversized handshake hung waiting for close")), 6000);
      }),
    ]);
    assert.equal(result.ok, false);
    assert.match(result.errorMessage ?? "", /4 MiB/);
    assert.notEqual(result.errorKind, "timeout");
    assert.ok(Date.now() - started < 5000, `hung for ${Date.now() - started}ms`);
    const trace = JSON.parse(fs.readFileSync(log, "utf8")) as { inbound: Array<{ method: string }> };
    assert.deepEqual(trace.inbound.map((message) => message.method), ["initialize"]);
  });

  it("does not bridge a permission request batched after the prompt result", async () => {
    const dir = makeTempDir("poly-acp-perm-batch-");
    const log = path.join(dir, "batch.json");
    const calls: string[] = [];
    const result = await runAcpTurn(baseTurn(writeAgent(dir), dir, {
      args: ["perm-batch"],
      timeoutMs: 5000,
      env: { ACP_LOG: log },
      approvalBridge: {
        async requestApproval(req: AdapterApprovalRequest) {
          calls.push(String(req.rpcId));
          return {
            approvalId: "appr-late",
            decision: "allow_once" as const,
            selectedOptionId: "allow-once",
            reasonCode: "user_approved" as const,
          };
        },
        markDelivery() {},
      },
    }));
    assert.equal(result.ok, true, result.errorMessage ?? "");
    assert.deepEqual(calls, []);
    const trace = JSON.parse(fs.readFileSync(log, "utf8")) as { answers: string[] };
    assert.deepEqual(trace.answers, ['"late-perm":cancelled:']);
  });

  it("reaps a finished turn within a short grace and keeps success when cancelled afterwards", async () => {
    const dir = makeTempDir("poly-acp-reap-");
    const command = writeAgent(dir);
    const holdLog = path.join(dir, "hold.json");
    const holdStarted = Date.now();
    const held = await Promise.race([
      runAcpTurn(baseTurn(command, dir, {
        args: ["reap-hold"],
        idleTimeoutMs: 600_000,
        timeoutMs: 15_000,
        env: { ACP_LOG: holdLog },
      })),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error("successful turn waited on the idle timeout")), 6000);
      }),
    ]);
    assert.equal(held.ok, true, held.errorMessage ?? "");
    assert.equal(held.errorKind, "none");
    assert.equal(held.outputText, "held");
    assert.equal(held.finalReply, null, "text received after end_turn is only a trace");
    assert.ok(Date.now() - holdStarted < 5000);
    const holdTrace = JSON.parse(fs.readFileSync(holdLog, "utf8")) as {
      marks: { promptAt: number; sigtermAt: number };
      inbound: Array<{ method: string }>;
    };
    const holdDelta = holdTrace.marks.sigtermAt - holdTrace.marks.promptAt;
    assert.ok(holdDelta >= 1200 && holdDelta < 4500, `reap delta ${holdDelta}ms`);
    assert.equal(holdTrace.inbound.some((message) => message.method === "session/cancel"), false);

    const cancelLog = path.join(dir, "cancel.json");
    const controller = new AbortController();
    const cancelStarted = Date.now();
    const cancelled = await Promise.race([
      runAcpTurn(baseTurn(command, dir, {
        args: ["reap-cancel"],
        idleTimeoutMs: 600_000,
        timeoutMs: 15_000,
        signal: controller.signal,
        env: { ACP_LOG: cancelLog },
        onEvent: (ev: { kind?: string; content: string }) => {
          if (ev.kind === "text" && ev.content === "held") controller.abort();
        },
      })),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error("post-success cancel did not reap the process")), 6000);
      }),
    ]);
    assert.equal(cancelled.ok, true, cancelled.errorMessage ?? "");
    assert.equal(cancelled.errorKind, "none");
    assert.notEqual(cancelled.errorMessage, "Cancelled");
    assert.ok(Date.now() - cancelStarted < 4000);
    const cancelTrace = JSON.parse(fs.readFileSync(cancelLog, "utf8")) as {
      marks: { promptAt: number; sigtermAt: number };
      inbound: Array<{ method: string }>;
    };
    const cancelDelta = cancelTrace.marks.sigtermAt - cancelTrace.marks.promptAt;
    assert.ok(cancelDelta < 1100, `cancel delta ${cancelDelta}ms`);
    assert.equal(cancelTrace.inbound.some((message) => message.method === "session/cancel"), false);
  });

  it("accepts an exact 4 MiB frame when CR and LF arrive in separate chunks", async () => {
    const dir = makeTempDir("poly-acp-crlf-");
    const result = await runAcpTurn(baseTurn(writeAgent(dir), dir, {
      args: ["crlf-split"],
      timeoutMs: 8000,
    }));
    assert.equal(result.ok, true, result.errorMessage ?? "");
    assert.equal(result.outputText.slice(0, 1), "S");
    assert.ok(result.outputText.length > 1024 * 1024);
  });

  it("does not deliver a granted approval after the prompt settles or an oversized frame", async () => {
    const command = writeAgent(makeTempDir("poly-acp-agent-"));
    const runGranted = async (scenario: "perm-settled" | "perm-oversize") => {
      const dir = makeTempDir(`poly-acp-${scenario}-`);
      fs.writeFileSync(path.join(dir, "note.txt"), "hello");
      const log = path.join(dir, "approvals.json");
      const db = new PolySwarmDB(dir);
      const swarm = db.createSwarm({ title: "acp", repo_root: dir });
      db.addWorker({
        swarm_id: swarm.id,
        name: "author",
        role: "author",
        capability: "author",
        backend: "codebuddy",
        workspace_mode: "share",
        workspace_path: dir,
      });
      const turn = db.createTurn({
        swarm_id: swarm.id,
        worker_name: "author",
        backend: "codebuddy",
        mode: "readonly",
        prompt_preview: "read",
        protocol: "acp",
      });
      const manager = new ApprovalManager(db);
      const ctx: ApprovalTurnContext = {
        swarmId: swarm.id,
        workerName: "author",
        turnId: turn.id,
        ownerInstanceId: "inst-acp",
        backend: "codebuddy",
        protocol: "acp",
        connectionId: "acp-test",
        mode: "readonly",
        workspacePath: dir,
        sessionId: null,
      };
      try {
        const result = await Promise.race([
          runAcpTurn(baseTurn(command, dir, {
            args: [scenario],
            timeoutMs: 8000,
            env: { ACP_LOG: log },
            approvalBridge: {
              async requestApproval(req: AdapterApprovalRequest, signal?: AbortSignal) {
                const resolution = await manager.requestApproval(ctx, req, signal);
                // A split oversized frame arrives after this grant. Hold it so the
                // client must notice the turn has already stopped before writing.
                await new Promise((resolve) => setTimeout(resolve, 250));
                return resolution;
              },
              markDelivery(id: string, status: "sent" | "failed" | "unknown") {
                manager.markDelivery(id, status);
              },
            },
          })),
          new Promise<never>((_resolve, reject) => {
            setTimeout(() => reject(new Error(`${scenario} hung after the approval was settled`)), 6000);
          }),
        ]);
        const rows = db.listTurnApprovals(turn.id);
        const trace = JSON.parse(fs.readFileSync(log, "utf8")) as { answers: string[] };
        return { result, rows, answers: trace.answers ?? [] };
      } finally {
        db.close();
      }
    };

    const settled = await runGranted("perm-settled");
    assert.equal(settled.result.ok, true, settled.result.errorMessage ?? "");
    assert.equal(settled.rows.length, 1);
    assert.equal(settled.rows[0]?.decision, "allow_once");
    assert.equal(settled.rows[0]?.delivery_status, "unknown");
    assert.equal(settled.answers.some((answer) => answer.includes("selected")), false);

    const oversize = await runGranted("perm-oversize");
    assert.equal(oversize.result.ok, false);
    assert.match(oversize.result.errorMessage ?? "", /4 MiB/);
    assert.equal(oversize.rows.length, 1);
    assert.equal(oversize.rows[0]?.decision, "allow_once");
    assert.equal(oversize.rows[0]?.delivery_status, "unknown");
    assert.equal(oversize.answers.some((answer) => answer.includes("selected")), false);
  });

  it("finishes the turn when a grandchild keeps the stdio pipes open", async () => {
    const dir = makeTempDir("poly-acp-pipe-");
    const log = path.join(dir, "pipe.json");
    const started = Date.now();
    let grandchild = 0;
    try {
      const result = await Promise.race([
        runAcpTurn(baseTurn(writeAgent(dir), dir, {
          args: ["pipe-hold"],
          timeoutMs: 15_000,
          env: { ACP_LOG: log },
        })),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error("turn waited for an inherited pipe to close")), 4000);
        }),
      ]);
      assert.equal(result.ok, true, result.errorMessage ?? "");
      assert.equal(result.errorKind, "none");
      assert.equal(result.outputText, "held-pipe");
      assert.ok(Date.now() - started < 3500, `waited ${Date.now() - started}ms`);
    } finally {
      try {
        const trace = JSON.parse(fs.readFileSync(log, "utf8")) as { marks: { grandchild?: number } };
        grandchild = trace.marks.grandchild ?? 0;
      } catch {
        grandchild = 0;
      }
      if (grandchild > 0) {
        try { process.kill(grandchild, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  });

  it("does not treat a refusal or RPC error delivered after exit as success", async () => {
    const command = writeAgent(makeTempDir("poly-acp-late-agent-"));
    const runLate = async (scenario: "late-refusal" | "late-error" | "late-ok") => {
      const dir = makeTempDir(`poly-acp-${scenario}-`);
      const log = path.join(dir, "late.json");
      let grandchild = 0;
      try {
        return await Promise.race([
          runAcpTurn(baseTurn(command, dir, {
            args: [scenario],
            timeoutMs: 8000,
            env: { ACP_LOG: log },
          })),
          new Promise<never>((_resolve, reject) => {
            setTimeout(() => reject(new Error(`${scenario} hung after the child exited`)), 4000);
          }),
        ]);
      } finally {
        try {
          const trace = JSON.parse(fs.readFileSync(log, "utf8")) as { marks: { grandchild?: number } };
          grandchild = trace.marks.grandchild ?? 0;
        } catch {
          grandchild = 0;
        }
        if (grandchild > 0) {
          try { process.kill(grandchild, "SIGKILL"); } catch { /* already gone */ }
        }
      }
    };

    const refusal = await runLate("late-refusal");
    assert.equal(refusal.ok, false);
    assert.match(refusal.errorMessage ?? "", /refus/);

    const failed = await runLate("late-error");
    assert.equal(failed.ok, false);
    assert.match(failed.errorMessage ?? "", /prompt failed/);

    const succeeded = await runLate("late-ok");
    assert.equal(succeeded.ok, true, succeeded.errorMessage ?? "");
    assert.equal(succeeded.errorKind, "none");
  });

  it("kills a same-group helper that ignores SIGTERM after the leader exits", async () => {
    const dir = makeTempDir("poly-acp-group-");
    const log = path.join(dir, "group.json");
    const controller = new AbortController();
    let helper = 0;
    try {
      const result = await Promise.race([
        runAcpTurn(baseTurn(writeAgent(dir), dir, {
          args: ["group-kill"],
          timeoutMs: 8000,
          signal: controller.signal,
          env: { ACP_LOG: log },
          onEvent: (ev: { kind?: string; content: string }) => {
            if (ev.kind === "text" && ev.content === "group-ready") controller.abort();
          },
        })),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error("cancel waited for a same-group helper")), 5000);
        }),
      ]);
      assert.equal(result.ok, false);
      assert.equal(result.errorKind, "cancelled");
      const trace = JSON.parse(fs.readFileSync(log, "utf8")) as { marks: { grandchild?: number } };
      helper = trace.marks.grandchild ?? 0;
      assert.ok(helper > 0);
      assert.throws(
        () => process.kill(helper, 0),
        (err: NodeJS.ErrnoException) => err.code === "ESRCH",
      );
    } finally {
      if (helper > 0) {
        try { process.kill(helper, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  });

  it("kills the process group when cancel arrives after the leader has exited", async () => {
    const command = writeAgent(makeTempDir("poly-acp-exit-cancel-agent-"));
    const runExitThenCancel = async (scenario: "group-exit-cancel" | "group-exit-ok") => {
      const dir = makeTempDir(`poly-acp-${scenario}-`);
      const log = path.join(dir, "group.json");
      const controller = new AbortController();
      let helper = 0;
      const pending = runAcpTurn(baseTurn(command, dir, {
        args: [scenario],
        timeoutMs: 8000,
        signal: controller.signal,
        env: { ACP_LOG: log },
      }));
      try {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          try {
            const trace = JSON.parse(fs.readFileSync(log, "utf8")) as { marks: { grandchild?: number; leaderExit?: number } };
            const afterExit = fs.readFileSync(`${log}.after`, "utf8");
            if ((trace.marks.grandchild ?? 0) > 0 && trace.marks.leaderExit && afterExit === "after-exit") {
              helper = trace.marks.grandchild ?? 0;
              break;
            }
          } catch {
            // The leader has not exited, or the helper has not confirmed the pipe is still open.
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.ok(helper > 0, "leader did not exit before the same-group helper stayed alive");
        controller.abort();
        const result = await Promise.race([
          pending,
          new Promise<never>((_resolve, reject) => {
            setTimeout(() => reject(new Error(`${scenario} returned before the group was killed`)), 5000);
          }),
        ]);
        assert.throws(
          () => process.kill(helper, 0),
          (err: NodeJS.ErrnoException) => err.code === "ESRCH",
        );
        return result;
      } finally {
        if (helper > 0) {
          try { process.kill(helper, "SIGKILL"); } catch { /* already gone */ }
        }
      }
    };

    const inflight = await runExitThenCancel("group-exit-cancel");
    assert.equal(inflight.ok, false);
    assert.equal(inflight.errorKind, "cancelled");

    const finished = await runExitThenCancel("group-exit-ok");
    assert.equal(finished.ok, true, finished.errorMessage ?? "");
    assert.equal(finished.errorKind, "none");
    assert.equal(finished.outputText, "kept");
  });
});
