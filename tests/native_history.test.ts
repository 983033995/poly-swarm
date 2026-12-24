import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, it } from "node:test";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { ingestNativeHook, nativeEventPage, nativeMessagePage, nativeSnapshot } from "../src/core/native_store.js";
import { startDashboardHttpServer } from "../src/server/http.js";
import { createPolySwarmMcpServer } from "../src/server/mcp.js";
import type { NativeHost, NativeMessagePage } from "../src/shared/native.js";

interface ToolResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ text?: string }>;
}
interface TestTool {
  handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>;
  _meta?: Record<string, unknown>;
}
interface Fixture {
  engine: PolySwarmEngine;
  db: PolySwarmDB;
  repoRoot: string;
  swarmId: string;
  tools: Record<string, TestTool>;
  close(): void;
}

const fixtures: Array<{ fixture?: Fixture; dir: string }> = [];

async function makeFixture(host: NativeHost = "codex"): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-native-history-"));
  const configPath = path.join(dir, "backends.json");
  fs.writeFileSync(configPath, "{}\n", "utf8");
  const db = new PolySwarmDB(path.join(dir, "poly-swarm", "data"));
  const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(configPath), explicitHost: host });
  (engine as unknown as { ensureHealthChecked: () => Promise<[]> }).ensureHealthChecked = async () => [];
  const swarm = await engine.createSwarm({
    title: "Native history fixture",
    repo_root: dir,
    conversation_id: "native-history-conversation",
  });
  const mcp = createPolySwarmMcpServer(engine, undefined, host === "codex", { host });
  const tools = (mcp as unknown as { _registeredTools: Record<string, TestTool> })._registeredTools;
  const fixture: Fixture = {
    engine, db, repoRoot: dir, swarmId: swarm.id, tools,
    close: () => { engine.shutdown(); db.close(); },
  };
  fixtures.push({ fixture, dir });
  return fixture;
}

afterEach(() => {
  while (fixtures.length) {
    const item = fixtures.pop()!;
    item.fixture?.close();
    fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

function hostMeta(): Record<string, unknown> {
  return { _meta: { conversationId: "native-history-conversation" } };
}

function eventIds(value: unknown): string[] {
  assert.ok(Array.isArray(value));
  return value.map((event) => (event as { event_id: string }).event_id);
}

for (const host of ["codex", "antigravity", "workbuddy", "gemini-app"] as const) {
  it(`${host}: isolates verbatim conversation from summaries, usage, other seats and other hosts`, async () => {
    const f = await makeFixture(host);
    const base = { swarm_id: f.swarmId, request_id: "task-replay", conversation_id: "native-history-conversation" };
    const request = (data: Record<string, unknown>) => f.tools.poly_native!.handler({ ...base, ...data }, hostMeta());
    const reserve = await request({ op: "reserve", native_available: true, name: "reader" });
    const execution_id = String(reserve.structuredContent?.execution_id);
    const query = { swarm_id: f.swarmId, execution_id };
    const app = f.tools.app_native_messages!;
    assert.deepEqual((app._meta?.ui as { visibility: string[] }).visibility, ["app"]);
    assert.equal((await app.handler(query, hostMeta())).isError, true, "a reservation has no conversation");
    const trigger_seq = f.db.postBoardMessage({ swarm_id: f.swarmId, sender: "coordinator", text: "upstream evidence" }).message.seq;
    const report = (event: Record<string, unknown>) => request({ op: "report", event: { agent_id: "reader-id", turn_id: "one", ...event } });
    const started = { kind: "started", event_id: "s", summary: "brief summary", message: { kind: "task", text: "  VERBATIM **brief** @all\n", trigger_seq } };
    const first = await report(started);
    assert.equal(first.isError, undefined, first.content?.[0]?.text);
    assert.doesNotMatch(JSON.stringify(first), /VERBATIM/);
    assert.equal((await report(started)).structuredContent?.replay, true);
    assert.equal((await report({ ...started, message: { ...started.message, text: "other" } })).isError, true);
    for (const data of [
      { kind: "progress", event_id: "p", message: { kind: "reply", text: "VERBATIM progress" } },
      { kind: "progress", event_id: "u", turn_id: "two", message: { kind: "follow_up", text: "VERBATIM follow-up" } },
      { kind: "completed", event_id: "f", turn_id: "two", message: { kind: "final", text: "VERBATIM final" } },
    ]) assert.equal((await report(data)).isError, undefined);
    const snap = await f.engine.getDashboardSnapshot(f.swarmId, { bind: false });
    assert.equal(snap.native?.executions[0]?.message_count, 4);
    assert.equal(snap.native?.executions[0]?.event_count, 4);
    assert.equal(snap.workers.length, 0);
    assert.equal(snap.board_tail.length, 1, "verbatim @all is not a board post");
    assert.match(JSON.stringify(snap), /brief summary/);
    for (const data of [snap, await f.engine.getModelSnapshot(f.swarmId), await request({ op: "status" }),
      await f.tools.app_native_events!.handler(query, hostMeta()), f.db.db.prepare("SELECT payload FROM native_events").all()]) {
      assert.doesNotMatch(JSON.stringify(data), /VERBATIM/);
    }
    const result = await app.handler(query, hostMeta());
    assert.equal(result.isError, undefined, result.content?.[0]?.text);
    assert.doesNotMatch(JSON.stringify(result.content), /VERBATIM/);
    const page = result.structuredContent as unknown as NativeMessagePage;
    assert.deepEqual(page.messages.map((m) => [m.kind, m.turn_id, m.source]), [
      ["task", "one", "self_report"], ["reply", "one", "self_report"], ["follow_up", "two", "self_report"], ["final", "two", "self_report"],
    ]);
    assert.equal(page.messages[0]!.text, started.message.text);
    assert.equal(page.messages[0]!.trigger_seq, trigger_seq);
    assert.equal(page.next_before, null);
    for (const meta of [{ conversationId: "another" }, { repoRoot: path.dirname(f.repoRoot) }]) {
      assert.equal((await app.handler(query, { _meta: meta })).isError, true);
    }
    assert.equal((await app.handler({ ...query, swarm_id: "different" }, hostMeta())).isError, true);
    assert.equal((await app.handler({ ...query, include_transcript: true }, hostMeta())).isError, true);
    assert.throws(() => nativeMessagePage(f.db.db, host === "codex" ? "workbuddy" : "codex", f.swarmId, execution_id), /host and wave/);
    await f.engine.finishSwarm(f.swarmId);
    assert.deepEqual((await app.handler(query, hostMeta())).structuredContent, page);
    assert.equal((await report(started)).isError, true);
  });
}

it("keeps conversation pages contiguous across insertions and rejects a cursor from another child", async () => {
  const f = await makeFixture();
  const call = (key: string, data: Record<string, unknown>) => f.tools.poly_native!.handler({
    swarm_id: f.swarmId, request_id: key, ...data,
  }, hostMeta());
  const reserve = async (key: string) => String((await call(key, { op: "reserve", name: key, native_available: true })).structuredContent?.execution_id);
  const report = async (key: string, i: number) => {
    const result = await call(key, { op: "report", event: { agent_id: key, event_id: `${key}-${i}`, kind: "progress",
      turn_id: `t-${i}`, message: { kind: "reply", text: `text-${key}-${i}` } } });
    assert.equal(result.isError, undefined, result.content?.[0]?.text);
  };
  const a = await reserve("first"), b = await reserve("second");
  await report("second", 1);
  for (let i = 0; i < 23; ++i) await report("first", i);
  const read = (id: string, before?: number) => nativeMessagePage(f.db.db, "codex", f.swarmId, id, before);
  const page = read(a);
  assert.equal(page.messages.length, 20);
  assert.equal(page.next_before, page.messages[0]!.row_id);
  await report("first", 23);
  const older = read(a, page.next_before!);
  assert.deepEqual(eventIds([...older.messages, ...page.messages]), Array.from({ length: 23 }, (_, i) => `first-${i}`));
  assert.equal(older.next_before, null);
  assert.equal(read(a).messages.at(-1)?.event_id, "first-23");
  assert.throws(() => read(a, read(b).messages[0]!.row_id), /cursor/);
  assert.throws(() => read(b, page.next_before!), /cursor/);
});

it("pages a native execution by stable rowid, preserves dashboard redaction, and reads a closed wave", async () => {
  const f = await makeFixture();
  const tool = f.tools.poly_native;
  const appHistory = f.tools.app_native_events;
  assert.ok(tool);
  assert.ok(appHistory);
  assert.deepEqual((appHistory._meta?.ui as { visibility?: string[] } | undefined)?.visibility, ["app"]);

  const reservation = await tool.handler({
    op: "reserve", swarm_id: f.swarmId, conversation_id: "native-history-conversation",
    request_id: "history-request", name: "History reader", mode: "native", native_available: true,
  }, hostMeta());
  assert.equal(reservation.isError, undefined);
  const executionId = String(reservation.structuredContent?.execution_id);
  const reservedSnapshot = nativeSnapshot(f.db.db, "codex", f.swarmId, "dashboard");
  assert.equal(reservedSnapshot.executions.length, 1, "the reserved execution remains visible");
  assert.equal(reservedSnapshot.totals.executions, 0, "an unbound reservation is not an observed native seat");

  assert.equal(f.db.listSwarmBriefSummaries([f.swarmId])[f.swarmId]?.worker_count, 0);
  const report = async (index: number, kind: "started" | "progress" | "tool_completed" | "completed" = "progress") => {
    const result = await tool.handler({
      op: "report", swarm_id: f.swarmId, conversation_id: "native-history-conversation", request_id: "history-request",
      event: {
        agent_id: "history-child", event_id: `history-${index}`, kind, summary: `summary-${index}`, ...(kind === "tool_completed" ? { tool: "collaborationsend_message" } : {}),
      },
    }, hostMeta());
    assert.equal(result.isError, undefined, result.content?.[0]?.text);
  };
  await report(0, "started");
  await report(1, "tool_completed");
  for (let index = 2; index < 44; index += 1) await report(index);
  await report(44, "completed");

  const dashboard = nativeSnapshot(f.db.db, "codex", f.swarmId, "dashboard");
  const execution = dashboard.executions.find((item) => item.id === executionId)!;
  assert.equal(execution.events.length, 40);
  assert.equal(execution.event_count, 45);
  assert.equal(execution.message_calls?.count, 1);
  assert.ok(!execution.events.some((event) => event.kind === "tool_completed"));
  assert.equal(typeof execution.next_before, "number");
  assert.deepEqual(eventIds(execution.events), Array.from({ length: 40 }, (_, i) => `history-${i + 5}`));
  assert.deepEqual(execution.events.map((event) => event.row_id), [...execution.events.map((event) => event.row_id)].sort((a, b) => a! - b!));
  assert.deepEqual(eventIds(execution.highlights), ["history-0", "history-42", "history-43", "history-44"]);
  assert.equal(dashboard.totals.executions, 1);
  assert.equal("row_id" in JSON.parse(String(f.db.db.prepare("SELECT payload FROM native_events ORDER BY rowid LIMIT 1").get()?.payload)), false);

  const workbench = await f.engine.getDashboardSnapshot(f.swarmId, { bind: false });
  assert.equal(workbench.workers.length, 0);
  assert.equal(workbench.dispatch_graph?.summary.native_count, 1);
  assert.equal(workbench.dispatch_graph?.summary.actual_edge_count, 1);
  assert.equal(workbench.dispatch_graph?.timeline.length, 40);
  assert.equal(workbench.swarm_summaries?.[f.swarmId]?.worker_count, 1);
  assert.equal(workbench.swarm_summaries?.[f.swarmId]?.active_worker_count, 0);
  assert.equal(workbench.board_tail.length, 0);
  const overview = await f.engine.getDashboardSnapshot(null, { surface: "global", bind: false });
  const archive = overview.conversation_archives?.sessions.find((item) => item.conversation_id === "native-history-conversation");
  assert.equal(archive?.native_totals?.executions, 1);
  assert.equal(archive?.waves[0]?.native_totals?.known_tokens, null);
  assert.equal(archive?.worker_count, 1);
  assert.equal(archive?.total_tokens, 0);
  assert.doesNotMatch(JSON.stringify(await f.engine.getModelSnapshot(f.swarmId)), /summary-44|history-44/);
  const model = nativeSnapshot(f.db.db, "codex", f.swarmId, "model").executions.find((item) => item.id === executionId)!;
  assert.deepEqual(model.events, []);
  assert.equal(model.event_count, undefined);
  assert.equal(model.highlights, undefined);
  assert.equal(model.message_calls, undefined);

  const firstPage = await appHistory.handler({ swarm_id: f.swarmId, execution_id: executionId }, hostMeta());
  assert.equal(firstPage.isError, undefined, firstPage.content?.[0]?.text);
  const page = firstPage.structuredContent as { events: Array<{ row_id: number; event_id: string }>; next_before: number | null };
  assert.equal(page.events.length, 40);
  assert.equal(page.next_before, execution.next_before);

  await report(45);
  // The page cursor anchors to the displayed oldest row. A newly inserted event
  // has a greater rowid and cannot shift the older page.
  f.db.db.prepare("UPDATE swarms SET status='done', closing_state='closed' WHERE id=?").run(f.swarmId);
  const beforeRead = f.db.db.prepare("SELECT updated_at FROM native_executions WHERE id=?").get(executionId)?.updated_at;
  const olderPage = await appHistory.handler({
    swarm_id: f.swarmId, execution_id: executionId, before: page.next_before!,
  }, hostMeta());
  assert.equal(olderPage.isError, undefined, olderPage.content?.[0]?.text);
  const older = olderPage.structuredContent as { events: Array<{ row_id: number; event_id: string }>; next_before: number | null };
  assert.deepEqual(eventIds(older.events), ["history-0", "history-1", "history-2", "history-3", "history-4"]);
  assert.equal(older.next_before, null);
  assert.ok(older.events.every((event) => event.row_id < page.next_before!));
  assert.equal(f.db.db.prepare("SELECT updated_at FROM native_executions WHERE id=?").get(executionId)?.updated_at, beforeRead);

  assert.throws(() => nativeEventPage(f.db.db, "workbuddy", f.swarmId, executionId), /host and wave/);
  assert.throws(() => nativeEventPage(f.db.db, "codex", "another-wave", executionId), /host and wave/);
});

it("serves the same read-only page from the local dashboard HTTP route", async () => {
  const f = await makeFixture();
  const nativeTool = f.tools.poly_native;
  assert.ok(nativeTool);
  const reserved = await nativeTool.handler({
    op: "reserve", swarm_id: f.swarmId, conversation_id: "native-history-conversation",
    request_id: "http-history-request", name: "HTTP history", mode: "native", native_available: true,
  }, hostMeta());
  assert.equal(reserved.isError, undefined);
  const executionId = String(reserved.structuredContent?.execution_id);
  const reported = await nativeTool.handler({
    op: "report", swarm_id: f.swarmId, conversation_id: "native-history-conversation", request_id: "http-history-request",
    event: { agent_id: "http-child", event_id: "http-event", kind: "progress", summary: "http summary",
      turn_id: "turn-1", message: { kind: "reply", text: "private detail only" } },
  }, hostMeta());
  assert.equal(reported.isError, undefined);

  const server = startDashboardHttpServer(f.engine, 0);
  try {
    await once(server, "listening");
    const address = server.address() as AddressInfo;
    const url = new URL(`http://127.0.0.1:${address.port}/api/native-events`);
    url.searchParams.set("swarm_id", f.swarmId);
    url.searchParams.set("execution_id", executionId);
    const response = await fetch(url);
    assert.equal(response.status, 200);
    const page = await response.json() as { events: Array<{ event_id: string; row_id: number }>; next_before: number | null };
    assert.deepEqual(eventIds(page.events), ["http-event"]);
    assert.equal(typeof page.events[0]?.row_id, "number");
    assert.equal(page.next_before, null);
    assert.doesNotMatch(JSON.stringify(page), /private detail only/);

    const messages = new URL("/api/native-messages", url);
    const query = { swarm_id: f.swarmId, execution_id: executionId };
    const post = (origin: string, body: object = query) => fetch(messages, { method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body) });
    assert.equal((await fetch(messages)).status, 404);
    assert.equal((await post("https://example.invalid")).status, 403);
    assert.equal((await post(url.origin, { ...query, before: -1 })).status, 400);
    assert.equal((await post(url.origin, { ...query, swarm_id: "another" })).status, 404);
    const reply = await post(url.origin);
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await reply.json(), nativeMessagePage(f.db.db, "codex", f.swarmId, executionId));

    url.searchParams.set("before", "not-a-cursor");
    assert.equal((await fetch(url)).status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("WorkBuddy retains a mailbox reply without accepting it as success, including late failure and replay", async () => {
  const f = await makeFixture("workbuddy");
  const call = (data: Record<string, unknown>) => f.tools.poly_native!.handler({
    swarm_id: f.swarmId, request_id: "wb-answer", ...data,
  }, hostMeta());
  const reservation = await call({ op: "reserve", name: "reader", native_available: true });
  const id = String(reservation.structuredContent?.execution_id);
  const report = (event: Record<string, unknown>) => call({ op: "report", event: { agent_id: "reader", turn_id: "r1", ...event } });
  const snap = () => nativeSnapshot(f.db.db, "workbuddy", f.swarmId, "dashboard").executions[0]!;
  const messages = () => nativeMessagePage(f.db.db, "workbuddy", f.swarmId, id).messages;
  await report({ event_id: "start", kind: "started", message: { kind: "task", text: "read only" } });
  const old = { event_id: "mail", kind: "completed", message: { kind: "final", text: "answer before interruption" } };
  const receipt = await report(old);
  assert.equal(receipt.structuredContent?.state, "running");
  assert.equal(receipt.structuredContent?.host_confirmation_required, true);
  assert.equal((await report(old)).structuredContent?.replay, true);
  assert.equal(snap().events.at(-1)?.kind, "progress");
  assert.equal(snap().ended_at, null);
  assert.equal((await report({ ...old, event_id: "together", status: "host_completed" })).isError, true);
  assert.equal((await report({ event_id: "bad", kind: "completed", status: "host_completed", turn_id: "wrong" })).isError, true);
  assert.equal((await report({ event_id: "fail", kind: "failed", summary: "interrupted" })).structuredContent?.state, "failed");
  assert.equal((await report(old)).structuredContent?.state, "failed");
  await f.engine.finishSwarm(f.swarmId);
  assert.equal(snap().state, "failed");
  assert.deepEqual(snap().events.map(x => x.kind), ["started", "progress", "failed"]);
  assert.deepEqual(messages().map(x => x.text), ["read only", "answer before interruption"]);
  assert.doesNotMatch(JSON.stringify(snap()), /answer before interruption/);
});

it("WorkBuddy requires a separate host result and restricts corrections to the same open execution and turn", async () => {
  const f = await makeFixture("workbuddy");
  const call = (data: Record<string, unknown>) => f.tools.poly_native!.handler({
    swarm_id: f.swarmId, request_id: "wb-task", ...data,
  }, hostMeta());
  await call({ op: "reserve", name: "reader", native_available: true });
  const report = (event: Record<string, unknown>) => call({ op: "report", event: { agent_id: "reader", turn_id: "r2", ...event } });
  await report({ event_id: "a", kind: "started", turn_id: "r1" });
  const answer = await report({ event_id: "b", kind: "progress", message: { kind: "reply", text: "separate answer" } });
  assert.equal(answer.structuredContent?.host_confirmation_required, true);
  const success = { event_id: "c", kind: "completed", status: "host_completed" };
  assert.equal((await report({ ...success, turn_id: "r1" })).isError, true);
  assert.equal((await report(success)).structuredContent?.state, "completed");
  assert.equal((await report({ event_id: "d", kind: "failed", turn_id: "r1" })).isError, true);
  assert.equal((await report({ event_id: "d", kind: "failed" })).structuredContent?.state, "failed");
  assert.equal((await report(success)).structuredContent?.state, "failed");
  await f.engine.finishSwarm(f.swarmId);
  assert.equal((await report({ event_id: "new", kind: "completed", status: "host_completed" })).isError, true);
  const x = nativeSnapshot(f.db.db, "workbuddy", f.swarmId, "dashboard").executions[0]!;
  assert.equal(x.state, "failed");
  assert.equal(x.message_count, 1);
});

it("Gemini App retains replies as progress until a separate task result confirms the latest turn", async () => {
  const f = await makeFixture("gemini-app");
  const appAction = f.tools.app_native_action;
  assert.ok(appAction);
  const call = (data: Record<string, unknown>) => f.tools.poly_native!.handler({
    swarm_id: f.swarmId, request_id: "gemini-task", ...data,
  }, hostMeta());
  await call({ op: "reserve", name: "reader", native_available: true });
  for (const action of ["observe", "capture_replies"] as const) {
    const result = await appAction.handler({ swarm_id: f.swarmId, action, enabled: true }, hostMeta());
    assert.equal(result.isError, true, `${action} is unavailable in Gemini App`);
  }
  const report = (event: Record<string, unknown>) => call({ op: "report", event: { agent_id: "gemini-child-1", turn_id: "r2", ...event } });
  await report({ event_id: "a", kind: "started", turn_id: "r1" });
  const answer = await report({ event_id: "b", kind: "progress", message: { kind: "reply", text: "separate answer" } });
  assert.equal(answer.structuredContent?.host_confirmation_required, true);
  assert.equal(answer.structuredContent?.state, "running");
  assert.equal((await report({ event_id: "c", kind: "completed", status: "host_completed", turn_id: "r1" })).isError, true);
  assert.equal((await report({ event_id: "d", kind: "completed", status: "host_completed", turn_id: "r2",
    message: { kind: "final", text: "must be a separate reply" } })).isError, true);
  assert.equal((await report({ event_id: "e", kind: "completed", status: "host_completed", turn_id: "r2" })).structuredContent?.state, "completed");
  assert.equal((await report({ event_id: "f", kind: "failed", turn_id: "r1" })).isError, true);
  assert.equal((await report({ event_id: "f", kind: "failed", turn_id: "r2" })).structuredContent?.state, "failed");

  const fakeIds = ["native-history-conversation", "__main__", "  "];
  for (const agent_id of fakeIds) {
    const result = await call({ op: "report", event: { agent_id, event_id: `fake-${fakeIds.indexOf(agent_id)}`, kind: "started", turn_id: "r3" } });
    assert.equal(result.isError, true, `rejected invalid Gemini App agent_id ${JSON.stringify(agent_id)}`);
  }
  assert.equal(ingestNativeHook(f.db.db, "gemini-app", "native-history-conversation", f.repoRoot, {
    agent_id: "gemini-child-2", event_id: "hook-event", kind: "started",
  }), false, "Gemini App has no verified native hook ingestion");
  const execution = nativeSnapshot(f.db.db, "gemini-app", f.swarmId, "dashboard").executions[0]!;
  assert.equal(execution.state, "failed");
  assert.equal(execution.events.some(event => event.source === "host_hook"), false);
});

it("Gemini App projects legacy unconfirmed completion without rewriting its archived event", async () => {
  const f = await makeFixture("gemini-app");
  const call = (data: Record<string, unknown>) => f.tools.poly_native!.handler({
    swarm_id: f.swarmId, request_id: "gemini-legacy", ...data,
  }, hostMeta());
  const id = String((await call({ op: "reserve", name: "reader", native_available: true })).structuredContent?.execution_id);
  const report = (event: Record<string, unknown>) => call({ op: "report", event: { agent_id: "gemini-child-legacy", turn_id: "r1", ...event } });
  await report({ event_id: "start", kind: "started" });
  await report({ event_id: "result", kind: "completed", status: "host_completed", summary: "answer received" });
  await f.engine.finishSwarm(f.swarmId);
  f.db.db.prepare("UPDATE native_events SET payload=json_remove(payload,'$.status') WHERE execution_id=? AND event_id='result'").run(id);
  const execution = nativeSnapshot(f.db.db, "gemini-app", f.swarmId, "dashboard").executions[0]!;
  assert.equal(execution.state, "unconfirmed");
  assert.equal(execution.events.at(-1)?.status, "awaiting_host");
  assert.equal(nativeEventPage(f.db.db, "gemini-app", f.swarmId, id).events.at(-1)?.kind, "progress");
  assert.equal(f.db.db.prepare("SELECT state FROM native_executions WHERE id=?").get(id)?.state, "completed");
  assert.equal(f.db.db.prepare("SELECT json_extract(payload,'$.kind') AS k FROM native_events WHERE execution_id=? AND event_id='result'").get(id)?.k, "completed");
});

it("WorkBuddy projects pre-upgrade completion as unverified without rewriting it, even beyond the first event page", async () => {
  const f = await makeFixture("workbuddy");
  const call = (data: Record<string, unknown>) => f.tools.poly_native!.handler({ swarm_id: f.swarmId, request_id: "legacy", ...data }, hostMeta());
  const id = String((await call({ op: "reserve", name: "reader", native_available: true })).structuredContent?.execution_id);
  const report = (event: Record<string, unknown>) => call({ op: "report", event: { agent_id: "reader", turn_id: "r1", ...event } });
  await report({ event_id: "start", kind: "started" });
  await report({ event_id: "result", kind: "completed", status: "host_completed", summary: "answer received" });
  for (let i = 0; i < 41; ++i) await report({ event_id: `extra-${i}`, kind: "tool_completed" });
  await f.engine.finishSwarm(f.swarmId);
  const read = () => nativeSnapshot(f.db.db, "workbuddy", f.swarmId, "dashboard").executions[0]!;
  assert.equal(read().state, "completed");
  // Reproduce an old self-report in this temporary fixture only.
  f.db.db.prepare("UPDATE native_events SET payload=json_remove(payload,'$.status') WHERE execution_id=? AND event_id='result'").run(id);
  const x = read();
  assert.equal(x.state, "unconfirmed");
  assert.equal(x.highlights?.at(-1)?.status, "awaiting_host");
  const older = nativeEventPage(f.db.db, "workbuddy", f.swarmId, id, x.next_before!);
  assert.equal(older.events.find(e => e.event_id === "result")?.kind, "progress");
  assert.equal(f.db.db.prepare("SELECT state FROM native_executions WHERE id=?").get(id)?.state, "completed");
  assert.equal(f.db.db.prepare("SELECT json_extract(payload,'$.kind') AS k FROM native_events WHERE execution_id=? AND event_id='result'").get(id)?.k, "completed");
});
