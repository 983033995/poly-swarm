import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { PolySwarmDB } from "../src/core/db.js";
import type { PolySwarmEngine } from "../src/core/engine.js";
import { StallWatchdog } from "../src/core/watchdog.js";

const tempDirs: string[] = [];

function makeFixture(errorKind: "quota_exhausted" | "auth_error", companyId = "company-test", backend: "codex" | "agy" = "codex") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-watchdog-recovery-"));
  tempDirs.push(dir);
  const db = new PolySwarmDB(dir);
  const swarm = db.createSwarm({ title: "Recovery notice", repo_root: dir });
  if (companyId) {
    db.upsertCompany({
      id: companyId,
      backend,
      name: "Private company label",
      cooldown_until: errorKind === "quota_exhausted" ? Date.now() + 10_000 : null,
    });
  }
  const worker = db.addWorker({
    swarm_id: swarm.id,
    name: "writer",
    role: "author",
    capability: "author",
    backend,
    company_id: companyId || null,
    agy_account_id: backend === "agy" ? companyId.replace(/^agy-/, "") : null,
    workspace_mode: "inherit",
    workspace_path: dir,
  });
  const brief = db.postBoardMessage({
    swarm_id: swarm.id,
    sender: "coordinator",
    tag: "brief",
    text: "@writer [brief] implement the requested task",
  }).message;
  const turn = db.createTurn({
    swarm_id: swarm.id,
    worker_name: worker.name,
    backend,
    company_id: companyId || null,
    mode: "write",
    trigger_seq: brief.seq,
    prompt_preview: "synthetic test prompt",
  });
  db.completeTurn(turn.id, {
    status: "failed",
    error_kind: errorKind,
    error_message: "synthetic private error detail user@example.test token=secret",
    duration_ms: 1,
    tool_calls_count: 0,
  });
  db.updateWorkerState(swarm.id, worker.name, "error", "synthetic private error detail user@example.test token=secret");
  const engine = {
    db,
    config: { stallThresholdMs: 60_000, watchdogIntervalMs: 60_000 },
    emit: () => true,
  } as unknown as PolySwarmEngine;
  return { db, dir, engine, swarm, worker, watchdog: new StallWatchdog(engine) };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("StallWatchdog recovery notices", () => {
  it("uses the latest shared company cooldown, avoids automatic retry, and deduplicates across watchdog restarts", async () => {
    const fixture = makeFixture("quota_exhausted");
    const { db, swarm, watchdog } = fixture;
    const now = Date.now();

    const first = await watchdog.tick(now);
    assert.equal(first.length, 1);
    assert.ok(first[0]!.reason.includes("cooldown-active"));
    assert.ok(first[0]!.reason.includes("截止时间不代表额度已恢复"));

    assert.deepEqual(await watchdog.tick(now), []);
    db.setCompanyCooldown("company-test", now + 2_000, "quota still active on another task");
    assert.deepEqual(await watchdog.tick(now + 1_000), []);

    const elapsed = await watchdog.tick(now + 2_001);
    assert.equal(elapsed.length, 1);
    assert.ok(elapsed[0]!.reason.includes("cooldown-elapsed"));
    assert.ok(elapsed[0]!.reason.includes("不证明额度已恢复"));
    assert.equal(elapsed[0]!.reason.includes("Private company label"), false);

    const restarted = new StallWatchdog(fixture.engine);
    assert.deepEqual(await restarted.tick(now + 2_001), []);
    assert.deepEqual(db.readBoardTail(swarm.id, 20).filter((message) => message.sender === "watchdog").length, 2);
    db.close();
  });

  it("observes an AGY account cooldown extended by another database instance", async () => {
    const fixture = makeFixture("quota_exhausted", "agy-account-17", "agy");
    const peer = new PolySwarmDB(fixture.dir);
    const now = Date.now();
    peer.setAgyCompanyCooldown("agy-account-17", now + 20_000);

    const active = await fixture.watchdog.tick(now + 10_000);
    assert.equal(active.length, 1);
    assert.ok(active[0]!.reason.includes(new Date(now + 20_000).toISOString()));
    peer.setAgyCompanyCooldown("agy-account-17", now + 30_000);
    assert.deepEqual(await fixture.watchdog.tick(now + 21_000), []);

    const elapsed = await fixture.watchdog.tick(now + 30_001);
    assert.equal(elapsed.length, 1);
    assert.ok(elapsed[0]!.reason.includes("cooldown-elapsed"));
    peer.close();
    fixture.db.close();
  });

  it("keeps auth details private, never says the account recovered, and skips resolved failures", async () => {
    const fixture = makeFixture("auth_error", "");
    const { db, swarm, worker, watchdog } = fixture;
    const notices = await watchdog.tick(Date.now());
    assert.equal(notices.length, 1);
    assert.ok(notices[0]!.reason.includes("人工确认"));
    assert.ok(notices[0]!.reason.includes("不探测凭据"));
    assert.equal(notices[0]!.reason.includes("user@example.test"), false);
    assert.equal(notices[0]!.reason.includes("token=secret"), false);

    const followup = db.postBoardMessage({
      swarm_id: swarm.id,
      sender: "coordinator",
      tag: "brief",
      text: "@writer [brief] retry after the operator checks the account",
    }).message;
    const nextTurn = db.createTurn({
      swarm_id: swarm.id,
      worker_name: worker.name,
      backend: "codex",
      mode: "write",
      trigger_seq: followup.seq,
      prompt_preview: "synthetic recovered turn",
    });
    db.completeTurn(nextTurn.id, {
      status: "completed",
      error_kind: "none",
      duration_ms: 1,
      tool_calls_count: 0,
    });
    db.updateWorkerState(swarm.id, worker.name, "waiting", null);
    assert.deepEqual(await watchdog.tick(Date.now() + 100), []);
    db.close();
  });

  it("does not send a late notice for a retired worker or a closed wave", async () => {
    const retired = makeFixture("auth_error", "");
    retired.db.setSeatLifecycle({ worker_id: retired.worker.id, seat_state: "retired" });
    assert.deepEqual(await retired.watchdog.tick(Date.now()), []);
    retired.db.close();

    const closed = makeFixture("auth_error", "");
    closed.db.updateSwarmStatus(closed.swarm.id, "done");
    assert.deepEqual(await closed.watchdog.tick(Date.now()), []);
    closed.db.close();
  });

  it("deduplicates by unique failed turn rather than by a shared broadcast sequence", async () => {
    const fixture = makeFixture("quota_exhausted");
    const brief = fixture.db.readBoardTail(fixture.swarm.id, 10).find((message) => message.tag === "brief")!;
    const second = fixture.db.addWorker({
      swarm_id: fixture.swarm.id,
      name: "writer-two",
      role: "author",
      capability: "author",
      backend: "codex",
      company_id: "company-test",
      workspace_mode: "inherit",
      workspace_path: fixture.dir,
    });
    const turn = fixture.db.createTurn({
      id: "turn-second-writer",
      swarm_id: fixture.swarm.id,
      worker_name: second.name,
      backend: "codex",
      company_id: "company-test",
      mode: "write",
      trigger_seq: brief.seq,
      prompt_preview: "synthetic second failure",
    });
    fixture.db.completeTurn(turn.id, {
      status: "failed",
      error_kind: "quota_exhausted",
      error_message: "synthetic quota exhaustion",
      duration_ms: 1,
      tool_calls_count: 0,
    });
    fixture.db.updateWorkerState(fixture.swarm.id, second.name, "error", "quota exhausted");

    const notices = await fixture.watchdog.tick(Date.now());
    assert.equal(notices.length, 2);
    assert.ok(notices.some((item) => item.reason.includes("turn=turn-second-writer")));
    assert.equal(new Set(notices.map((item) => item.reason.match(/turn=([^ ]+)/)?.[1])).size, 2);
    fixture.db.close();
  });

  it("atomically deduplicates a recovery state transition across database instances", () => {
    const fixture = makeFixture("quota_exhausted");
    const peer = new PolySwarmDB(fixture.dir);
    const input = {
      swarm_id: fixture.swarm.id,
      sender: "watchdog",
      tag: "stall" as const,
      text: "[recovery turn=turn-17 cooldown-active] quota check required",
      suppress_wake: true,
    };
    const latest = fixture.db.getLatestWorkerTurn(fixture.swarm.id, fixture.worker.name)!;
    const expectedFailure = {
      worker_id: fixture.worker.id,
      worker_name: fixture.worker.name,
      turn_id: latest.id,
      trigger_seq: latest.trigger_seq,
    };
    const first = fixture.db.postBoardMessageIfStateChanged(input, "watchdog:recovery:test", "cooldown-active", expectedFailure);
    const duplicate = peer.postBoardMessageIfStateChanged(input, "watchdog:recovery:test", "cooldown-active", expectedFailure);
    const transitioned = peer.postBoardMessageIfStateChanged(
      { ...input, text: "[recovery turn=turn-17 cooldown-elapsed] check current account state" },
      "watchdog:recovery:test",
      "cooldown-elapsed",
      expectedFailure,
    );
    assert.ok(first);
    assert.equal(duplicate, null);
    assert.ok(transitioned);
    assert.equal(fixture.db.readBoardTail(fixture.swarm.id, 30).filter((message) => message.sender === "watchdog").length, 2);

    fixture.db.updateWorkerState(fixture.swarm.id, fixture.worker.name, "waiting", null);
    assert.equal(peer.postBoardMessageIfStateChanged(
      { ...input, text: "recovered worker must not get a late recovery notice" },
      "watchdog:recovery:test",
      "recovered",
      expectedFailure,
    ), null);
    peer.close();
    fixture.db.close();
  });

  it("does not treat a silent (suppress_wake) coordinator brief as an explicit recovery retry", async () => {
    const fixture = makeFixture("quota_exhausted");
    fixture.db.postBoardMessage({
      swarm_id: fixture.swarm.id,
      sender: "coordinator",
      tag: "brief",
      text: "@writer [brief] silent audit note, not a retry",
      suppress_wake: true,
    });
    const notices = await fixture.watchdog.tick(Date.now());
    assert.equal(notices.length, 1);
    assert.ok(notices[0]!.reason.includes("cooldown-active"));
    fixture.db.close();
  });

  it("does not send a stale failure notice after an explicit coordinator retry brief", async () => {
    const fixture = makeFixture("quota_exhausted");
    fixture.db.postBoardMessage({
      swarm_id: fixture.swarm.id,
      sender: "coordinator",
      tag: "brief",
      text: "@writer [brief] retry after quota is checked",
    });
    assert.deepEqual(await fixture.watchdog.tick(Date.now()), []);
    assert.equal(fixture.db.readBoardTail(fixture.swarm.id, 20).some((message) => message.sender === "watchdog"), false);
    fixture.db.close();
  });
});
