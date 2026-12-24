import { StallWatchdog } from "../src/core/watchdog.js";
import { evaluatePostInvocationHook } from "../src/server/hook.js";
import { spawnSync } from "node:child_process";
import { ingestNativeHook, nativeMessagePage, nativeSnapshot } from "../src/core/native_store.js";
import { nativeAction, nativeRequest } from "../src/server/native_actions.js";
import type { NativeHost, NativeObservation } from "../src/shared/native.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { afterEach, it } from "node:test";
import type { AddressInfo } from "node:net";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { startDashboardHttpServer } from "../src/server/http.js";
import { createPolySwarmMcpServer } from "../src/server/mcp.js";

interface ToolResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ text?: string }>;
}
interface TestTool {
  handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>;
}
interface TestServer {
  engine: PolySwarmEngine;
  db: PolySwarmDB;
  repoRoot: string;
  swarmId: string;
  mcp: ReturnType<typeof createPolySwarmMcpServer>;
  close(): void;
  tools: Record<string, TestTool>;
}

const fixtures: Array<{ server?: TestServer; dir: string }> = [];

async function makeServer(host: NativeHost = "codex"): Promise<TestServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-native-mcp-"));
  const configPath = path.join(dir, "backends.json");
  fs.writeFileSync(configPath, "{}\n", "utf8");
  const db = new PolySwarmDB(path.join(dir, "poly-swarm", "data"));
  const engine = new PolySwarmEngine({
    db,
    config: loadPolySwarmConfig(configPath),
    explicitHost: host,
  });
  // These integration tests exercise only local orchestration and must never
  // probe installed provider CLIs or authenticated model endpoints.
  (engine as unknown as { ensureHealthChecked: () => Promise<[]> }).ensureHealthChecked = async () => [];
  const swarm = await engine.createSwarm({
    title: "Native integration fixture",
    repo_root: dir,
    conversation_id: "native-bound-conversation",
  });
  const mcp = createPolySwarmMcpServer(engine, undefined, host === "codex", { host });
  const tools = (mcp as unknown as { _registeredTools: Record<string, TestTool> })._registeredTools;
  const server: TestServer = {
    engine,
    db,
    repoRoot: dir,
    swarmId: swarm.id,
    mcp,
    tools,
    close: () => {
      engine.shutdown();
      db.close();
    },
  };
  fixtures.push({ server, dir });
  return server;
}

afterEach(() => {
  while (fixtures.length) {
    const item = fixtures.pop()!;
    item.server?.close();
    fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

function hostMeta(conversationId = "native-bound-conversation"): Record<string, unknown> {
  return { _meta: { conversationId } };
}

function nativeFor(result: ToolResult): Record<string, unknown> {
  return result.structuredContent?.native as Record<string, unknown>;
}

it("reserves one native execution per request and validates the host conversation binding", async () => {
  const fixture = await makeServer();
  const tool = fixture.tools.poly_native;
  assert.ok(tool, "poly_native is registered as a model tool");
  const input = {
    op: "reserve",
    swarm_id: fixture.swarmId,
    conversation_id: "native-bound-conversation",
    request_id: "native-request-1",
    name: "Architecture reviewer",
    mode: "native",
    native_available: true,
    purpose: "research",
  };

  const { conversation_id: _conversationId, ...withoutConversation } = input;
  const missingBinding = await tool.handler(withoutConversation, {});
  assert.equal(missingBinding.isError, true);
  const mismatchedBinding = await tool.handler(input, hostMeta("different-conversation"));
  assert.equal(mismatchedBinding.isError, true);

  const first = await tool.handler(input, {});
  assert.equal(first.isError, undefined);
  const firstReceipt = first.structuredContent!;
  assert.equal(firstReceipt.route, "native");
  assert.equal(firstReceipt.should_delegate, true);
  assert.equal(typeof firstReceipt.execution_id, "string");

  const retry = await tool.handler(input, hostMeta());
  assert.equal(retry.isError, undefined);
  assert.equal(retry.structuredContent?.execution_id, firstReceipt.execution_id);
  assert.equal(retry.structuredContent?.should_delegate, false);

  const metadataOnly = await tool.handler({
    ...withoutConversation,
    request_id: "native-request-from-metadata",
  }, hostMeta());
  assert.equal(metadataOnly.isError, undefined);
  assert.equal(metadataOnly.structuredContent?.route, "native");
});

it("reports native lifecycle, queues stop controls without faking cancellation, and includes the run in compact and full snapshots", async () => {
  const fixture = await makeServer();
  const polyNative = fixture.tools.poly_native;
  const appAction = fixture.tools.app_native_action;
  assert.ok(polyNative, "poly_native is registered");
  assert.ok(appAction, "app_native_action is registered for workbench controls");

  const reservation = await polyNative.handler({
    op: "reserve",
    swarm_id: fixture.swarmId,
    conversation_id: "native-bound-conversation",
    request_id: "native-request-2",
    name: "Test engineer",
    mode: "native",
    native_available: true,
    purpose: "research",
  }, hostMeta());
  const executionId = reservation.structuredContent?.execution_id;
  assert.equal(typeof executionId, "string");

  const started = await polyNative.handler({
    op: "report",
    swarm_id: fixture.swarmId,
    conversation_id: "native-bound-conversation",
    request_id: "native-request-2",
    event: {
      agent_id: "codex-agent-7",
      event_id: "subagent-start-1",
      kind: "started",
      model: "gpt-test",
    },
  }, hostMeta());
  assert.equal(started.isError, undefined);
  assert.equal(started.structuredContent?.state, "running");

  const stopRequest = await appAction.handler({
    swarm_id: fixture.swarmId,
    action: "stop",
    execution_id: executionId as string,
    request_id: "stop-request-1",
  }, {});
  assert.equal(stopRequest.isError, undefined);
  const stopSnapshot = nativeFor(stopRequest);
  const afterRequest = stopSnapshot.executions as Array<Record<string, unknown>>;
  assert.equal(afterRequest[0]?.state, "running", "a stop request cannot claim the host already stopped the agent");
  const controls = afterRequest[0]?.controls as Array<Record<string, unknown>>;
  assert.equal(controls.at(-1)?.kind, "stop");
  assert.equal(controls.at(-1)?.state, "requested");

  const controlId = controls.at(-1)?.id;
  assert.equal(typeof controlId, "string");
  const acknowledged = await polyNative.handler({
    op: "ack",
    swarm_id: fixture.swarmId,
    conversation_id: "native-bound-conversation",
    control_id: controlId,
    outcome: "acknowledged",
  }, hostMeta());
  assert.equal(acknowledged.isError, undefined);
  assert.equal(acknowledged.structuredContent?.control_id, controlId);
  assert.equal(acknowledged.structuredContent?.state, "acknowledged");

  const afterAck = await polyNative.handler({
    op: "status",
    swarm_id: fixture.swarmId,
    conversation_id: "native-bound-conversation",
  }, hostMeta());
  const acknowledgedSnapshot = nativeFor(afterAck);
  const acknowledgedExecutions = acknowledgedSnapshot.executions as Array<Record<string, unknown>>;
  assert.equal(acknowledgedExecutions[0]?.state, "running", "acknowledging a request does not confirm host cancellation");
  const acknowledgedControls = acknowledgedExecutions[0]?.controls as Array<Record<string, unknown>>;
  assert.equal(acknowledgedControls.at(-1)?.state, "acknowledged");

  const cancelled = await polyNative.handler({
    op: "report",
    swarm_id: fixture.swarmId,
    conversation_id: "native-bound-conversation",
    request_id: "native-request-2",
    event: {
      agent_id: "codex-agent-7",
      event_id: "subagent-cancelled-1",
      kind: "cancelled",
      status: "host_confirmed",
    },
  }, hostMeta());
  assert.equal(cancelled.isError, undefined);
  assert.equal(cancelled.structuredContent?.state, "cancelled");

  const fullSnapshot = await fixture.engine.getDashboardSnapshot(fixture.swarmId, {
    surface: "workbench",
    conversationId: "native-bound-conversation",
    clientName: "codex",
  });
  assert.equal(fullSnapshot.native?.executions.length, 1);
  const compactSnapshot = await fixture.engine.getModelSnapshot(fixture.swarmId, {
    conversationId: "native-bound-conversation",
    clientName: "codex",
    surface: "workbench",
  });
  assert.equal(compactSnapshot.projected, true);
  assert.equal(compactSnapshot.native?.executions.length, 1);
});

it("protects the native HTTP action with same-origin, action-token, and strict request validation", async () => {
  const fixture = await makeServer();
  const reserve = await fixture.tools.poly_native!.handler({
    op: "reserve",
    swarm_id: fixture.swarmId,
    conversation_id: "native-bound-conversation",
    request_id: "native-http-request",
    name: "HTTP observation fixture",
    mode: "native",
    native_available: true,
  }, hostMeta());
  assert.equal(reserve.isError, undefined);

  const httpServer = startDashboardHttpServer(fixture.engine, 0);
  try {
    await once(httpServer, "listening");
    const address = httpServer.address() as AddressInfo;
    const origin = `http://127.0.0.1:${address.port}`;
    const post = (body: unknown, headers: Record<string, string> = {}) => fetch(`${origin}/api/native`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, ...headers },
      body: JSON.stringify(body),
    });
    const action = {
      swarm_id: fixture.swarmId,
      action: "observe",
      enabled: true,
    };

    assert.equal((await post(action)).status, 403, "missing UI action token must not change observation settings");
    const deniedState = await fixture.tools.poly_native!.handler({
      op: "status",
      swarm_id: fixture.swarmId,
      conversation_id: "native-bound-conversation",
    }, hostMeta());
    assert.equal(nativeFor(deniedState).observing, false);

    const token = fixture.engine.getUiActionToken();
    assert.equal((await post(action, { "X-Poly-Swarm-Action-Token": token, Origin: "http://example.com" })).status, 403);
    assert.equal((await post({ ...action, action: "delete" }, { "X-Poly-Swarm-Action-Token": token })).status, 400);

    const accepted = await post(action, { "X-Poly-Swarm-Action-Token": token });
    assert.equal(accepted.status, 200);
    const payload = await accepted.json() as Record<string, unknown>;
    assert.equal((payload.native as Record<string, unknown>).observing, true);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

const conversation_id = "native-bound-conversation";
function harness(f: TestServer) {
  const swarm_id = f.swarmId;
  const request = (data: Record<string, unknown>) => nativeRequest(f.engine, { swarm_id, conversation_id, ...data });
  const reserve = (key: string, args = {}) => {
    const result = request({ op: "reserve", request_id: key, name: "scout", native_available: true, ...args });
    assert.ok("route" in result);
    return result;
  };
  const report = (key: string, info: Partial<NativeObservation> & { summary?: string } = {}) => request({
    op: "report", request_id: key, event: { agent_id: "child", event_id: "first", kind: "started", ...info },
  });
  const observe = (enabled = true) => nativeAction(f.engine, { action: "observe", swarm_id, enabled });
  const hook = (event: Partial<NativeObservation>, cwd = f.repoRoot, cid = conversation_id) =>
    ingestNativeHook(f.db.db, "codex", cid, cwd, { agent_id: "child", event_id: "notice", kind: "started", ...event });
  const snapshot = () => nativeSnapshot(f.db.db, "codex", swarm_id, "dashboard");
  return { reserve, report, observe, hook, snapshot, request };
}

it("validates message role, child identity, board association and safe text before committing a report", async () => {
  const f = await makeServer();
  const { reserve, snapshot, request } = harness(f);
  reserve("r");
  const base = { agent_id: "child", event_id: "s", turn_id: "t", kind: "started" };
  const task = { kind: "task", text: "visible" };
  const report = (event: object) => request({ op: "report", request_id: "r", event: { ...base, message: task, ...event } });
  for (const extra of [
    { agent_id: conversation_id }, { agent_id: "__main__" }, { turn_id: undefined }, { turn_id: "password=hidden" },
    { kind: "tool_completed" }, { kind: "model_request" }, { message: { ...task, kind: "final" } },
    { message: { ...task, source: "host_hook" } }, { message: { ...task, trigger_seq: 999999 } },
    ...["  ", "x".repeat(16_001), "\u0000", "<analysis>hidden</analysis>", "OPENAI_API_KEY=dummy", "token: dummy", "Cookie: dummy"]
      .map((text) => ({ message: { ...task, text } })),
  ]) assert.throws(() => report(extra));
  const child = snapshot().executions[0]!;
  assert.equal(child.state, "reserved");
  assert.equal(child.event_count, 0);
  assert.equal(child.message_count, 0);
  assert.equal(child.agent_id, null);
  report({});
  assert.throws(() => report({ agent_id: "sibling", event_id: "different" }), /conflicting agent_id/);
  assert.throws(() => report({ message: undefined }), /Conflicting native message/);
});

it("tracks only explicitly recorded workbench requests and binds a follow-up once on host acknowledgement", async () => {
  const f = await makeServer();
  const { reserve, report, request, snapshot } = harness(f);
  const execution_id = String(reserve("r").execution_id);
  report("r");
  const action = { action: "message", execution_id, swarm_id: f.swarmId, request_id: "new", message: "new instruction", record_in_chat: true };
  const legacy = { ...action, request_id: "legacy", message: "old instruction", record_in_chat: undefined };
  const old = nativeAction(f.engine, legacy).native.executions[0]!.controls[0]!;
  const sent = nativeAction(f.engine, action).native.executions[0]!;
  const follow = sent.controls[1]!;
  const page = () => nativeMessagePage(f.db.db, "codex", f.swarmId, execution_id).messages;
  assert.equal(nativeAction(f.engine, action).native.executions[0]!.message_count, 1);
  assert.throws(() => nativeAction(f.engine, { ...legacy, record_in_chat: true }), /Conflicting/);
  assert.doesNotMatch(JSON.stringify(sent), /new instruction|old instruction/);
  assert.equal(page().length, 1);
  const status = request({ op: "status" });
  assert.ok("native" in status);
  assert.deepEqual(status.native.executions[0]!.controls.map((c) => c.record_in_chat), [undefined, true]);
  assert.deepEqual([page()[0]?.source, page()[0]?.turn_id, page()[0]?.text, page()[0]?.control_state],
    ["workbench", null, "new instruction", "requested"]);
  const ack = { op: "ack", control_id: follow.id, outcome: "acknowledged", turn_id: "real-turn" };
  assert.throws(() => request({ ...ack, control_id: old.id }), /workbench message turn/);
  assert.throws(() => request({ ...ack, outcome: "rejected" }), /workbench message turn/);
  assert.equal(page()[0]?.control_state, "requested");
  request(ack);
  request(ack);
  assert.throws(() => request({ ...ack, turn_id: "other" }), /conflicting/);
  assert.equal(page()[0]?.control_state, "acknowledged");
  assert.equal(page()[0]?.turn_id, "real-turn");
  assert.equal(snapshot().executions[0]!.controls[1]!.turn_id, "real-turn");
  assert.doesNotMatch(JSON.stringify(request({ op: "status" })), /new instruction/);
  const stop = nativeAction(f.engine, { action: "stop", execution_id, swarm_id: f.swarmId, request_id: "stop" }).native;
  assert.throws(() => request({ ...ack, control_id: stop.executions[0]!.controls.at(-1)!.id }), /workbench message turn/);
  assert.equal(page().length, 1);
});

it("Codex saves only opted-in child stop replies, merges early callbacks and never backfills a replay", async () => {
  const f = await makeServer();
  const { reserve, observe, report, snapshot } = harness(f);
  const capture = (enabled: boolean) => nativeAction(f.engine, { action: "capture_replies", swarm_id: f.swarmId, enabled });
  const stop = (turn_id: string | undefined, text: string, extra = {}) => {
    const result = spawnSync(process.execPath, [path.resolve("dist/hook.mjs"), "--native-codex"], {
      env: { CODEX_HOME: f.repoRoot }, encoding: "utf8", timeout: 5000,
      input: JSON.stringify({ hook_event_name: "SubagentStop", session_id: conversation_id, cwd: f.repoRoot,
        agent_id: "child", turn_id, last_assistant_message: text, prompt: "RAW_INPUT", transcript_path: "PRIVATE_PATH",
        tool_input: "RAW_TOOL", reasoning: "PRIVATE_THOUGHT", ...extra }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {});
    assert.doesNotMatch(result.stderr, /observation failed|PRIVATE|RAW_|VERBATIM/);
  };
  assert.throws(() => capture(true), /observation/);
  observe();
  assert.equal(snapshot().capture_replies, false);
  const id = String(reserve("r").execution_id);
  stop("off", "disabled");
  capture(true);
  stop("off", "no backfill");
  stop("long", "长".repeat(30_000));
  stop("secret", "OPENAI_API_KEY=dummy");
  stop("reasoning", "<think>PRIVATE</think>");
  stop(undefined, "unattributed");
  stop("tool", "not a stop", { hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "call" });
  stop("other", "wrong root", { cwd: path.dirname(f.repoRoot) });
  stop("one", "VERBATIM reply");
  stop("one", "duplicate");
  assert.equal(snapshot().executions.length, 2, "stop arrived while the reservation was still unbound");
  report("r", { turn_id: "one" });
  const x = snapshot().executions[0]!;
  assert.equal(x.id, id);
  assert.equal(x.state, "stopped", "a last reply is not a successful delivery");
  assert.ok(x.events.some((event) => event.turn_id === "long" && event.kind === "stopped"));
  assert.equal(x.message_count, 1);
  assert.doesNotMatch(JSON.stringify(snapshot()), /RAW_|PRIVATE|VERBATIM|disabled|duplicate|wrong root/);
  assert.equal(snapshot().capture_replies, true);
  capture(false);
  stop("two", "disabled again");
  capture(true);
  observe(false);
  observe();
  assert.equal(snapshot().capture_replies, false);
  stop("three", "disabled by stopping observation");
  capture(true);
  await f.engine.finishSwarm(f.swarmId);
  assert.equal(f.db.db.prepare("SELECT count(*) AS n FROM native_reply_capture").get()?.n, 0);
  const page = nativeMessagePage(f.db.db, "codex", f.swarmId, id);
  assert.deepEqual(page.messages.map((m) => [m.source, m.kind, m.turn_id, m.text]), [["host_hook", "reply", "one", "VERBATIM reply"]]);
});

it("keeps a newer hook metadata-only until the daemon has migrated the native database", async () => {
  const f = await makeServer();
  harness(f).observe();
  f.db.db.exec("DROP TRIGGER native_clear_capture; DROP TABLE native_reply_capture; DROP TABLE native_messages;");
  assert.equal(ingestNativeHook(f.db.db, "codex", conversation_id, f.repoRoot, {
    agent_id: "child", event_id: "old-stop", kind: "stopped", turn_id: "one",
  }, "not authorized"), true);
  assert.doesNotMatch(String(f.db.db.prepare("SELECT payload FROM native_events").get()?.payload), /not authorized/);
});

it("merges hook-first and report-first children by ID, not name, without double billing or terminal rollback", async () => {
  const f = await makeServer();
  const { reserve, report, hook, observe, snapshot } = harness(f);
  assert.equal(hook({}), false);
  observe();
  assert.equal(hook({}, ""), false);
  assert.equal(hook({}, path.dirname(f.repoRoot)), false);
  assert.equal(hook({}, f.repoRoot, "sibling"), false);
  assert.equal(ingestNativeHook(f.db.db, "antigravity", conversation_id, f.repoRoot, {
    agent_id: "child", event_id: "other-host", kind: "started",
  }), false);
  const id = reserve("r1").execution_id;
  const usage = { scope: "request" as const, total_tokens: 12 };
  const event = { kind: "model_result" as const, usage, model: "actual", turn_id: "same-turn" };
  assert.equal(hook({ ...event, event_id: "attempt-1" }), true);
  assert.equal(hook({ ...event, event_id: "attempt-1" }), false);
  assert.equal(hook({ ...event, event_id: "attempt-2" }), true);
  hook({ kind: "stopped", event_id: "stop" });
  report("r1", { model: "claimed", parent_agent_id: "root", usage });
  const child = snapshot().executions[0]!;
  assert.equal(child.id, id);
  assert.equal(child.origin, "delegated");
  assert.equal(child.actual_model, "actual");
  assert.equal(child.state, "stopped");
  assert.equal(child.parent_agent_id, "root");
  assert.equal(child.usage.known_tokens, 24);
  assert.equal(child.usage.reported_tokens, null);
  assert.equal(child.model_requests, 2);
  const done = { kind: "completed" as const, event_id: "end", summary: "done" };
  report("r1", done);
  assert.equal((report("r1", done) as { replay: boolean }).replay, true);
  assert.throws(() => report("r1", { ...done, kind: "failed" }), /Conflicting/);
  assert.throws(() => report("r1", { agent_id: "other" }), /conflicting/);
  hook({ kind: "started", event_id: "late" });
  assert.equal(snapshot().executions[0]?.state, "completed");
  const second = reserve("r2");
  assert.notEqual(second.execution_id, id);
  assert.throws(() => report("r2"), /different reservation/);
  report("r2", { agent_id: "other" });
  hook({ ...event, agent_id: "other" });
  observe(false);
  assert.equal(hook({ ...event, event_id: "after-disable" }), false);
  assert.equal(snapshot().totals.executions, 2);
  assert.equal(snapshot().totals.known_tokens, 36);
  assert.equal(f.db.listWorkers(f.swarmId).length, 0);
  assert.equal(f.db.aggregateUsage(f.swarmId, "all")[0]?.total_tokens, 0);
  assert.deepEqual((await f.engine.postMessage({ swarm_id: f.swarmId, sender: "coordinator", text: "@all @scout" })).woken, []);
});

it("keeps native, external, formal and pinned staff routes distinct, even on retries and disconnection", async () => {
  const f = await makeServer();
  const { reserve, report, snapshot } = harness(f);
  assert.equal(reserve("external", { mode: "external" }).route, "external");
  assert.equal(reserve("auto", { native_available: false }).route, "external");
  assert.equal(reserve("formal", { purpose: "formal" }).route, "external");
  assert.throws(() => reserve("force", { mode: "native", purpose: "formal" }), /formal_workflow/);
  assert.throws(() => reserve("formal", { purpose: "draft" }), /conflicts/);
  assert.throws(() => report("external"), /reservation/);
  const template = f.engine.getStaffRoster()[0]!;
  f.db.setAppKv("staff_roster", [
    { ...template, id: "other", name: "foreign", backend: "agy", enabled: true, company_id: null },
    { ...template, id: "assigned", name: "pinned", backend: "codex", enabled: true, company_id: "codex-personal" },
    { ...template, id: "local", name: "native", backend: "codex", enabled: true, company_id: null, model: "selected" },
  ]);
  assert.equal(reserve("other", { staff_id: "other" }).reason, "different_backend");
  assert.equal(reserve("pinned", { name: "pinned" }).reason, "pinned_company_requires_external");
  assert.throws(() => reserve("disabled", { staff_id: "absent" }), /disabled/);
  assert.throws(() => reserve("wrong-model", { staff_id: "local", model: "other" }), /Model differs/);
  assert.equal(snapshot().executions.length, 0);
  reserve("work", { staff_id: "local" });
  report("work", { kind: "disconnected" });
  assert.equal(reserve("work", { staff_id: "local" }).should_delegate, false);
  const external = { swarm_id: f.swarmId, name: "scout", backend: "mock" as const, role: "researcher" as const,
    workspace_mode: "inherit" as const, capability: "research" as const, workspace_path: f.repoRoot };
  await assert.rejects(f.engine.addWorker({ ...external, brief: "must not run" }), /Native assignment/);
  assert.throws(() => f.db.addWorker({ ...external, name: "alias", staff_id: "local" }), /Native assignment/);
  assert.equal(f.db.listWorkers(f.swarmId).length, 0);
  f.db.addWorker({ ...external, name: "other-cli" });
  assert.throws(() => reserve("duplicate", { name: "other-cli" }), /External worker/);
  assert.throws(() => reserve("alias", { name: "@Other-CLI" }), /External worker/);
});

it("drops stale hooks, reservations and control receipts on close, reopen and wave switch", async () => {
  const f = await makeServer();
  const { reserve, report, observe, hook, snapshot, request } = harness(f);
  observe();
  const id = reserve("original").execution_id;
  report("original");
  const action = { action: "message", execution_id: id, message: "private follow-up", request_id: "m", swarm_id: f.swarmId };
  const control = nativeAction(f.engine, action).native.executions[0]!.controls[0]!;
  assert.equal(control.message, undefined);
  assert.equal(nativeAction(f.engine, action).native.executions[0]?.controls.length, 1);
  assert.throws(() => nativeAction(f.engine, { ...action, message: "changed" }), /Conflicting/);
  assert.match(JSON.stringify(request({ op: "status" })), /private follow-up/);
  assert.doesNotMatch(JSON.stringify(await f.engine.getModelSnapshot(f.swarmId)), /private follow-up/);
  await f.engine.finishSwarm(f.swarmId);
  assert.equal(snapshot().can_manage, false);
  assert.equal(snapshot().observing, false);
  assert.equal(snapshot().executions[0]?.state, "disconnected");
  assert.equal(hook({}), false);
  assert.throws(() => observe(), /active wave/);
  await f.engine.reopenSwarm(f.swarmId);
  assert.equal(snapshot().observing, false);
  assert.throws(() => reserve("original"), /generation/);
  assert.throws(() => report("original"), /reservation/);
  assert.throws(() => request({ op: "ack", control_id: control.id, outcome: "acknowledged" }), /control receipt/);
  assert.throws(() => nativeAction(f.engine, action), /Conflicting/);
  observe();
  assert.equal(hook({}), false);
  reserve("retry");
  assert.throws(() => report("retry"), /previous wave/);
  report("retry", { agent_id: "reopened" });
  const next = await f.engine.createSwarm({ title: "next wave", conversation_id, repo_root: f.repoRoot });
  assert.equal(snapshot().executions.find((x) => x.agent_id === "reopened")?.state, "disconnected");
  assert.throws(() => observe(), /active wave/);
  nativeAction(f.engine, { swarm_id: next.id, action: "observe", enabled: true });
  assert.equal(hook({ agent_id: "child", kind: "stopped" }), false);
  assert.equal(hook({ agent_id: "fresh" }), true);
});

it("rejects forged evidence, foreign context, raw tool payloads and invalid controls", async () => {
  const f = await makeServer();
  const { reserve, report, request, snapshot, observe, hook } = harness(f);
  reserve("r");
  const base = { op: "report", request_id: "r", event: { agent_id: "child", kind: "started", event_id: "first" } };
  for (const extra of [{ source: "host_hook" }, { tool_input: "not allowed" }, { summary: "Bearer dummy" },
    { usage: { scope: "request", total_tokens: -1 } }, { agent_id: "__main__" }]) {
    assert.throws(() => request({ ...base, event: { ...base.event, ...extra } }));
  }
  assert.throws(() => nativeRequest(f.engine, { ...base, swarm_id: f.swarmId, conversation_id }, { repoRoot: path.dirname(f.repoRoot) }));
  assert.throws(() => report("r", { parent_agent_id: "child" }));
  assert.throws(() => nativeAction(f.engine, { action: "observe", enabled: true, swarm_id: f.swarmId, db_path: "forbidden" }));
  observe();
  hook({ agent_id: "observed" });
  for (const x of snapshot().executions) {
    assert.throws(() => nativeAction(f.engine, { action: "stop", execution_id: x.id, request_id: "blocked", swarm_id: f.swarmId }), /running delegated child/);
  }
  assert.equal(snapshot().executions[0]?.state, "reserved");
});

it("Gemini App requires a bound conversation, project and confirmed capability for native delegation", async () => {
  const f = await makeServer("gemini-app");
  const input = { op: "reserve", swarm_id: f.swarmId, conversation_id, request_id: "gem-read", name: "reader" };
  const call = (args: Record<string, unknown>, meta: unknown = hostMeta()) => f.tools.poly_native!.handler({ ...input, ...args }, meta);
  for (const meta of [{}, hostMeta("other-chat")]) {
    assert.equal((await call({ native_available: true }, meta)).isError, true);
  }
  for (const args of [{ repo_root: "relative" }, { repo_root: path.dirname(f.repoRoot) },
    { repo_root: f.repoRoot, conversation_id: "other-chat" }]) {
    assert.equal((await call({ ...args, native_available: true }, {})).isError, true);
  }
  assert.equal((await call({ repo_root: f.repoRoot, native_available: true }, {
    _meta: { conversationId: conversation_id, workspacePath: path.dirname(f.repoRoot) },
  })).isError, true, "explicit project cannot override conflicting host metadata");
  assert.equal((await call({ mode: "native", native_available: false })).isError, true);
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM native_reservations").get()?.n, 0);
  for (const args of [{}, { purpose: "formal", native_available: true }]) {
    const fallback = await call({ request_id: `gem-${args.purpose ?? "unknown"}`, ...args });
    assert.equal(fallback.structuredContent?.route, "external");
    assert.equal(fallback.structuredContent?.should_delegate, false);
  }
  const snapshot = () => nativeSnapshot(f.db.db, "gemini-app", f.swarmId, "dashboard");
  assert.equal(snapshot().executions.length, 0);
  assert.equal(f.db.listWorkers(f.swarmId).length, 0);
  assert.throws(() => nativeAction(f.engine, { action: "observe", swarm_id: f.swarmId, enabled: true }), /not supported/);
  assert.equal((await call({ native_available: true, repo_root: f.repoRoot }, {})).structuredContent?.should_delegate, true);
  assert.equal((await call({ native_available: true })).structuredContent?.should_delegate, false);
  assert.equal(snapshot().executions.length, 1);
  assert.equal(snapshot().observing, false);
  const event = { agent_id: "gem-child", event_id: "start", kind: "started", turn_id: "turn-1" };
  assert.equal((await call({ op: "report", event }, {})).isError, true);
  assert.equal(snapshot().executions[0]?.state, "reserved");
  assert.equal((await call({ op: "report", event, repo_root: f.repoRoot }, {})).structuredContent?.state, "running");
});

for (const host of ["workbuddy", "antigravity", "codex"] as const) {
  it(`${host}: supports explicit native dispatch and only the supported, opt-in hook bridge`, async () => {
    const f = await makeServer(host);
    const { reserve, report, observe, request } = harness(f);
    assert.equal(reserve("read").should_delegate, true);
    report("read", { usage: { scope: "agent_exclusive", total_tokens: 41, credits: 2 } });
    if (host === "workbuddy") {
      assert.throws(() => observe(), /not supported/);
    } else {
      const input = host === "codex" ? {
        hook_event_name: "PostModelRequest", session_id: conversation_id, cwd: f.repoRoot, agent_id: "child",
        request_id: "response", attempt_number: 1, token_usage: { total_tokens: 99 }, prompt: "DO_NOT_STORE",
      } : {
        hookEventName: "PostToolUse", conversationId: conversation_id, cwd: f.repoRoot,
        toolCall: { id: "invoke", name: "invoke_subagent", args: { text: "DO_NOT_STORE" } },
      };
      const run = () => {
        const result = spawnSync(process.execPath, [path.resolve("dist/hook.mjs"), `--native-${host}`], {
          env: { CODEX_HOME: f.repoRoot, PLUGIN_DATA: path.dirname(f.db.dbPath) }, encoding: "utf8", input: JSON.stringify(input), timeout: 5000,
        });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), {});
        assert.doesNotMatch(result.stderr, /observation failed|DO_NOT_STORE/);
      };
      run();
      assert.equal(f.db.db.prepare("SELECT count(*) AS n FROM native_events").get()?.n, 1);
      observe();
      run(); run();
      assert.equal(f.db.db.prepare("SELECT count(*) AS n FROM native_events").get()?.n, 2);
      assert.doesNotMatch(JSON.stringify(f.db.db.prepare("SELECT payload FROM native_events").all()), /DO_NOT_STORE/);
    }
    const status = request({ op: "status" });
    assert.ok("native" in status);
    const child = status.native.executions.find((e) => e.origin === "delegated")!;
    assert.equal(child.state, "running");
    assert.equal(child.usage.reported_credits, 2);
    assert.equal(child.usage.reported_tokens, host === "codex" ? null : 41);
    assert.equal(status.native.totals.known_tokens, host === "codex" ? 99 : null);
    assert.equal(status.native.executions.length, host === "antigravity" ? 2 : 1);
    assert.equal(status.native.totals.executions, 1, "a parent invocation log is not a child");
    if (host === "antigravity") assert.equal(status.native.executions.find((e) => e.origin === "main")?.tool_calls, 1);
  });
}

it("keeps the reservation idempotent across daemon instances, even with an external retry", async () => {
  const f = await makeServer();
  const { reserve, report } = harness(f);
  const original = reserve("once");
  const db = new PolySwarmDB(path.dirname(f.db.dbPath));
  const sibling = new PolySwarmEngine({ db, config: f.engine.config, explicitHost: "codex" });
  try {
    const request = { op: "reserve", swarm_id: f.swarmId, conversation_id, name: "scout", request_id: "once", native_available: true };
    const replay = nativeRequest(sibling, request);
    assert.ok("route" in replay);
    assert.equal(replay.execution_id, original.execution_id);
    assert.equal(replay.should_delegate, false);
    report("once");
    assert.throws(() => nativeRequest(sibling, { ...request, mode: "external" }), /conflicts/);
    assert.equal(nativeSnapshot(db.db, "codex", f.swarmId, "model").totals.executions, 1);
  } finally {
    sibling.shutdown();
    db.close();
  }
});

it("handles real plugin wrapper paths with bounded payloads and links child callbacks to the active wave", async () => {
  for (const host of ["antigravity", "codex"] as const) {
    const f = await makeServer(host);
    const { observe, reserve, report } = harness(f);
    observe();
    const reserved = reserve("child-task");
    const codex = host === "codex";
    const pluginRoot = path.join(f.repoRoot, "plugin directory");
    const wrapper = codex ? "hooks/run-native-hook.sh" : "scripts/post-invocation-hook.sh";
    fs.mkdirSync(path.join(pluginRoot, "dist"), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(pluginRoot, wrapper)), { recursive: true });
    fs.copyFileSync(path.resolve("dist/hook.mjs"), path.join(pluginRoot, "dist/hook.mjs"));
    fs.copyFileSync(path.resolve(codex ? "plugin-codex" : "plugin", wrapper), path.join(pluginRoot, wrapper));
    const dataDir = path.dirname(f.db.dbPath);
    const run = (fields: Record<string, unknown> = {}) => {
      const input = codex ? { hook_event_name: "SubagentStart", session_id: conversation_id, agent_id: "child" }
        : { hookEventName: "SessionStart", rootConversationId: conversation_id, conversationId: "child" };
      const flags = fields.hookEventName === "PostInvocation" ? [] : [`--native-${host}`];
      const result = spawnSync("/bin/sh", [path.join(pluginRoot, wrapper), ...flags], {
        env: { PATH: process.env.PATH, CODEX_HOME: f.repoRoot, PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: dataDir },
        cwd: codex ? f.repoRoot : pluginRoot, input: JSON.stringify({ ...input, cwd: f.repoRoot, ...fields }), encoding: "utf8", timeout: 5000,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), fields.hookEventName === "Stop" ? { decision: "stop" } : {});
      assert.doesNotMatch(result.stderr, /observation failed|DO_NOT_STORE/);
    };
    const snapshot = () => nativeSnapshot(f.db.db, host, f.swarmId, "dashboard");
    run({ prompt: "DO_NOT_STORE".repeat(7000) });
    assert.equal(snapshot().executions.length, 1);
    run();
    assert.equal(snapshot().executions.length, 2);
    report("child-task");
    assert.equal(snapshot().executions.length, 1);
    assert.equal(snapshot().executions[0]?.id, reserved.execution_id);
    if (!codex) {
      run({ hookEventName: "PostInvocation", invocationNum: 3, initialNumSteps: 7, modelName: "agy-test" });
      assert.equal(snapshot().executions[0]?.model_requests, 1);
      assert.equal(snapshot().executions[0]?.actual_model, "agy-test");
      assert.equal(snapshot().totals.known_tokens, null);
      run({ hookEventName: "Stop", fullyIdle: false, executionNum: 4 });
      assert.equal(snapshot().executions[0]?.state, "running");
      run({ hookEventName: "Stop", fullyIdle: true, executionNum: 4 });
      assert.equal(snapshot().executions[0]?.state, "stopped");
      const transcriptPath = path.join(f.repoRoot, "transcript.jsonl");
      fs.writeFileSync(transcriptPath, [
        { type: "USER_INPUT", step_index: 1 },
        { type: "PLANNER_RESPONSE", tool_calls: [{ name: "poly_native" }] },
        { type: "PLANNER_RESPONSE", tool_calls: [] },
      ].map((row) => JSON.stringify(row)).join("\n"));
      const payload = { hookEventName: "PostInvocation", conversationId: conversation_id, transcriptPath };
      assert.match(JSON.stringify(evaluatePostInvocationHook(payload, { dataDir })), /原生执行 1 项/);
      assert.deepEqual(evaluatePostInvocationHook(payload, { dataDir }), {});
    }
  }
});

it("never recovers native agents through the CLI watchdog or accepts native reports as SHA review evidence", async () => {
  const f = await makeServer("workbuddy");
  const { reserve, report, request } = harness(f);
  reserve("readonly");
  report("readonly", { turn_id: "r1" });
  const watchdog = new StallWatchdog(f.engine);
  for (const minutes of [30, 60, 120]) {
    assert.deepEqual(await watchdog.tick(Date.now() + minutes * 60_000), []);
  }
  report("readonly", { kind: "completed", turn_id: "r1", status: "host_completed", event_id: "final", summary: "[review_pass] self-report only" });
  const status = request({ op: "status" });
  assert.ok("native" in status);
  assert.equal(status.native.executions[0]?.state, "completed");
  assert.equal(status.native.totals.known_tokens, null);
  assert.equal(f.db.listWorkers(f.swarmId).length, 0);
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM worker_delivery_reviews").get()?.n, 0);
});
