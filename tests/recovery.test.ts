import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { TurnRecord, WorkerRecord } from "../src/shared/types.js";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { requiresExplicitRecoveryRetry } from "../src/core/recovery.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), "condition did not become true before timeout");
}

function worker(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    id: "writer-id",
    swarm_id: "sw-test",
    name: "writer",
    role: "author",
    capability: "author",
    backend: "agy",
    model: null,
    effort: null,
    state: "error",
    workspace_mode: "inherit",
    workspace_path: "/tmp/project",
    worktree_branch: null,
    session_id: null,
    needs_handoff: 0,
    auto_fallback: 0,
    review_of: null,
    channels_json: '["main"]',
    last_read_seq: 0,
    last_post_seq: 0,
    last_error: "quota exceeded",
    agy_account_id: "account-17",
    company_id: "agy-account-17",
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

function turn(overrides: Partial<TurnRecord> = {}): TurnRecord {
  return {
    id: "turn-17",
    swarm_id: "sw-test",
    worker_name: "writer",
    backend: "agy",
    model: null,
    mode: "write",
    trigger_seq: 10,
    prompt_preview: "task",
    status: "failed",
    error_kind: "quota_exhausted",
    error_message: "quota exceeded",
    output_text: null,
    structured_json: null,
    session_id_used: null,
    session_id_returned: null,
    duration_ms: 100,
    tool_calls_count: 0,
    company_id: "agy-account-17",
    started_at: 1,
    ended_at: 101,
    ...overrides,
  };
}

describe("requiresExplicitRecoveryRetry", () => {
  it("requires an explicit brief for the latest quota, auth or missing-evidence failure on the same backend and account", () => {
    assert.equal(requiresExplicitRecoveryRetry(worker(), turn()), true);
    assert.equal(requiresExplicitRecoveryRetry(worker(), turn({ error_kind: "auth_error" })), true);
    assert.equal(requiresExplicitRecoveryRetry(worker(), turn({ error_kind: "evidence_missing" })), true);
  });

  it("does not carry an old failure across a backend or confirmed account change", () => {
    assert.equal(requiresExplicitRecoveryRetry(worker({ backend: "codex" }), turn()), false);
    assert.equal(
      requiresExplicitRecoveryRetry(worker({ company_id: "agy-account-22", agy_account_id: "account-22" }), turn()),
      false,
    );
  });

  it("does not let general mentions restart a denied AGY read-only task", () => {
    const denied = turn({ mode: "readonly", error_kind: "permission_denied" });
    assert.equal(requiresExplicitRecoveryRetry(worker({ role: "researcher" }), denied), true);
    assert.equal(requiresExplicitRecoveryRetry(worker(), { ...denied, mode: "write" }), false);
    assert.equal(requiresExplicitRecoveryRetry(worker({ backend: "grok" }), { ...denied, backend: "grok" }), false);
  });

  it("conservatively gates legacy account failures whose turn did not record the account", () => {
    assert.equal(requiresExplicitRecoveryRetry(worker(), turn({ company_id: null })), true);
    assert.equal(
      requiresExplicitRecoveryRetry(worker({ company_id: null, agy_account_id: null }), turn({ company_id: null })),
      true,
    );
  });

  it("does not gate a recovered worker, a newer completed turn, or unrelated errors", () => {
    assert.equal(requiresExplicitRecoveryRetry(worker({ state: "waiting" }), turn()), false);
    assert.equal(requiresExplicitRecoveryRetry(worker(), turn({ status: "completed", error_kind: "none" })), false);
    assert.equal(requiresExplicitRecoveryRetry(worker(), turn({ error_kind: "connection_error" })), false);
  });

  it("does not wake a failed worker from @all and allows one explicit coordinator retry using only MockAdapter", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-recovery-retry-"));
    tempDirs.push(dir);
    const db = new PolySwarmDB(dir);
    const swarm = db.createSwarm({ title: "Explicit recovery retry", repo_root: dir });
    const worker = db.addWorker({
      swarm_id: swarm.id,
      name: "writer",
      role: "author",
      capability: "author",
      backend: "mock",
      workspace_mode: "inherit",
      workspace_path: dir,
    });
    const initialBrief = db.postBoardMessage({
      swarm_id: swarm.id,
      sender: "coordinator",
      tag: "brief",
      text: "@writer [brief] initial synthetic task",
    }).message;
    const failedTurn = db.createTurn({
      swarm_id: swarm.id,
      worker_name: worker.name,
      backend: "mock",
      mode: "write",
      trigger_seq: initialBrief.seq,
      prompt_preview: "synthetic failed turn",
    });
    db.completeTurn(failedTurn.id, {
      status: "failed",
      error_kind: "auth_error",
      error_message: "synthetic auth failure",
      duration_ms: 1,
      tool_calls_count: 0,
    });
    db.updateWorkerState(swarm.id, worker.name, "error", "synthetic auth failure");

    const engine = new PolySwarmEngine({
      db,
      config: { ...loadPolySwarmConfig("/nonexistent-poly-swarm-config"), maxConcurrency: 1 },
    });
    try {
      const broadcast = await engine.postMessage({
        swarm_id: swarm.id,
        sender: "coordinator",
        tag: "update",
        text: "@all status check",
      });
      assert.deepEqual(broadcast.woken, []);
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      assert.equal(db.listWorkerTurns(swarm.id, worker.name).length, 1);

      const explicitRetry = await engine.postMessage({
        swarm_id: swarm.id,
        sender: "coordinator",
        tag: "brief",
        text: "@writer [brief] retry only after coordinator account verification [MOCK:{\"text\":\"[done] retry completed\"}]",
      });
      assert.deepEqual(explicitRetry.woken, [worker.name]);
      await waitFor(() => db.listWorkerTurns(swarm.id, worker.name).length === 2 &&
        db.getLatestWorkerTurn(swarm.id, worker.name)?.status === "completed");
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      assert.equal(db.listWorkerTurns(swarm.id, worker.name).length, 2);
      assert.equal(db.getLatestWorkerTurn(swarm.id, worker.name)?.status, "completed");
    } finally {
      engine.shutdown();
      db.close();
    }
  });
});
