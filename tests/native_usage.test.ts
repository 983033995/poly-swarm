import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import type { NativeEvent } from "../src/shared/native.js";
import { nativeOverview, nativeTotals, nativeUsage } from "../src/core/native_usage.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-native-usage-"));
  tempDirs.push(dir);
  return dir;
}

function fixtureDb(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE native_executions (id TEXT PRIMARY KEY, host TEXT NOT NULL, origin TEXT NOT NULL DEFAULT 'delegated');
    CREATE TABLE native_events (
      execution_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (execution_id, source, event_id)
    );
    CREATE TABLE usage_ledger (
      backend TEXT NOT NULL,
      total_tokens INTEGER NOT NULL,
      accuracy TEXT NOT NULL
    );
  `);
}

function insertExecution(db: DatabaseSync, id: string, host: string, events: NativeEvent[]): void {
  db.prepare("INSERT INTO native_executions (id, host) VALUES (?, ?)").run(id, host);
  const insert = db.prepare(`INSERT INTO native_events
    (execution_id, event_id, source, created_at, payload) VALUES (?, ?, ?, ?, ?)`);
  for (const event of events) {
    insert.run(id, event.event_id, event.source, event.created_at, JSON.stringify(event));
  }
}

function event(input: Partial<NativeEvent> & Pick<NativeEvent, "event_id" | "source">): NativeEvent {
  return {
    agent_id: "agent-a",
    kind: "model_result",
    created_at: 1,
    ...input,
  };
}

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("native usage aggregation", () => {
  it("adds distinct request deltas, de-duplicates repeated event IDs, and keeps self-reports separate", () => {
    const a = event({
      event_id: "req-a", source: "host_hook",
      usage: { scope: "request", total_tokens: 100, input_tokens: 80, output_tokens: 20, cost_usd: 0.01 },
    });
    const b = event({
      event_id: "req-b", source: "host_hook",
      usage: { scope: "request", total_tokens: 50, input_tokens: 35, output_tokens: 15, cost_usd: 0.02 },
    });
    const self = event({
      event_id: "self", source: "self_report",
      usage: { scope: "request", total_tokens: 999, credits: 2, cost_usd: 0.5 },
    });

    const result = nativeUsage([a, b, a, self]);
    assert.equal(result.known_tokens, 150);
    assert.equal(result.input_tokens, 115);
    assert.equal(result.output_tokens, 35);
    assert.equal(result.reported_tokens, null);
    assert.equal(result.cost_usd, 0.03);
    assert.equal(result.reported_credits, 2);
    assert.equal(result.reported_cost_usd, 0.5);
    assert.equal(result.accuracy, "exact");
  });

  it("uses the latest maximum exclusive snapshot as the additive value and keeps inclusive usage separate", () => {
    const result = nativeUsage([
      event({ event_id: "s2", source: "host_hook", created_at: 20,
        usage: { scope: "agent_exclusive", total_tokens: 120, input_tokens: 100, output_tokens: 20 } }),
      event({ event_id: "s1", source: "host_hook", created_at: 10,
        usage: { scope: "agent_exclusive", total_tokens: 70, input_tokens: 60, output_tokens: 10 } }),
      event({ event_id: "parent", source: "host_hook",
        usage: { scope: "session_cumulative", total_tokens: 500 } }),
    ]);
    assert.equal(result.known_tokens, 120);
    assert.equal(result.inclusive_tokens, 500);
    assert.equal(result.accuracy, "exact");
  });

  it("does not turn a null usage frame into zero, and reports partial request coverage", () => {
    const result = nativeUsage([
      event({ event_id: "known", source: "host_hook",
        usage: { scope: "request", total_tokens: 18 } }),
      event({ event_id: "unknown", source: "host_hook",
        usage: { scope: "request", total_tokens: null } }),
    ]);
    assert.equal(result.known_tokens, 18);
    assert.equal(result.accuracy, "partial");

    const unknown = nativeUsage([event({ event_id: "missing", source: "self_report" })]);
    assert.equal(unknown.known_tokens, null);
    assert.equal(unknown.reported_tokens, null);
    assert.equal(unknown.accuracy, "unknown");
  });

  it("marks valid hook usage partial when a model result has no attributable ID or usage scope", () => {
    const known = event({ event_id: "known", source: "host_hook",
      usage: { scope: "request", total_tokens: 18 } });
    const noId = event({ event_id: "", agent_id: "", source: "host_hook", kind: "model_result" });
    const unknownScope = event({ event_id: "unscoped", source: "host_hook", kind: "model_result",
      usage: { scope: "unknown", total_tokens: null } });
    const result = nativeUsage([known, noId, unknownScope]);
    assert.equal(result.known_tokens, 18);
    assert.equal(result.accuracy, "partial");
  });

  it("sums only known exclusive usage and counts unknown executions separately", () => {
    const totals = nativeTotals([
      { known_tokens: 100, reported_tokens: null, inclusive_tokens: 300, accuracy: "exact" },
      { known_tokens: null, reported_tokens: 60, inclusive_tokens: null, accuracy: "reported" },
      { known_tokens: null, reported_tokens: null, inclusive_tokens: 40, accuracy: "unknown" },
    ]);
    assert.deepEqual(totals, {
      executions: 3,
      known_tokens: 100,
      unknown_exec_count: 2,
      exact_exec_count: 1,
      reported_tokens: 60,
    });
  });

  it("reads peer databases read-only, separates native and external totals, and tolerates legacy or absent peers", () => {
    const dir = makeTempDir();
    const current = new DatabaseSync(":memory:");
    const peerPath = path.join(dir, "poly-swarm.db");
    const peer = new DatabaseSync(peerPath);
    fixtureDb(current);
    fixtureDb(peer);
    insertExecution(current, "codex-a", "codex", [event({ event_id: "a", source: "host_hook",
      usage: { scope: "request", total_tokens: 80 } })]);
    insertExecution(current, "codex-b", "codex", []);
    insertExecution(peer, "agy-a", "antigravity", [event({ event_id: "b", source: "host_hook",
      usage: { scope: "agent_exclusive", total_tokens: 40 } })]);
    peer.prepare("INSERT INTO usage_ledger VALUES ('agy', 70, 'estimated')").run();
    peer.prepare("INSERT INTO usage_ledger VALUES ('mock', 900, 'exact')").run();
    peer.close();

    const result = nativeOverview(current, "codex", {
      antigravity: peerPath,
      workbuddy: path.join(dir, "missing.db"),
    });
    assert.equal(result.length, 3);
    assert.deepEqual(result[0], {
      host: "codex", executions: 2, known_tokens: 80, unknown_exec_count: 1,
      exact_exec_count: 1, reported_tokens: null, status: "ok",
      external_tokens: null, external_estimated_turns: 0, external_turns: 0,
    });
    assert.equal(result[1]?.host, "antigravity");
    assert.equal(result[1]?.known_tokens, 40);
    assert.equal(result[1]?.reported_tokens, null);
    assert.equal(result[1]?.external_tokens, 70);
    assert.equal(result[1]?.external_turns, 1);
    assert.equal(result[1]?.external_estimated_turns, 1);
    assert.equal(result[1]?.status, "ok");
    assert.equal(result[2]?.status, "unavailable");
    assert.equal(result[2]?.known_tokens, null);
    const reopenedPeer = new DatabaseSync(peerPath);
    assert.equal(reopenedPeer.prepare("SELECT COUNT(*) AS count FROM usage_ledger").get()?.count, 2);
    reopenedPeer.close();
    assert.equal(fs.existsSync(path.join(dir, "missing.db")), false);
    current.close();
  });

  it("detects a legacy database and avoids double-counting a duplicate peer path", () => {
    const dir = makeTempDir();
    const current = new DatabaseSync(":memory:");
    current.exec("CREATE TABLE native_executions (id TEXT PRIMARY KEY, host TEXT NOT NULL, origin TEXT NOT NULL DEFAULT 'delegated'); CREATE TABLE native_events (execution_id TEXT, event_id TEXT, source TEXT, created_at INTEGER, payload TEXT);");
    const legacyPath = path.join(dir, "legacy.db");
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec("CREATE TABLE usage_ledger (backend TEXT, total_tokens INTEGER, accuracy TEXT);");
    legacy.prepare("INSERT INTO usage_ledger VALUES ('codex', 15, 'exact')").run();
    legacy.close();

    const result = nativeOverview(current, "codex", {
      antigravity: legacyPath,
      workbuddy: legacyPath,
    });
    assert.equal(result[1]?.status, "legacy");
    assert.equal(result[1]?.external_tokens, 15);
    assert.equal(result[2]?.status, "unavailable");
    current.close();
  });
});
