import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { AgyAdapter } from "../src/core/adapters/agy.js";
import { createTurnTracker, type UsageSnapshotFrame } from "../src/core/adapters/base.js";
import { CodexAdapter } from "../src/core/adapters/codex.js";
import { extractUsageFromObj } from "../src/core/adapters/json_helpers.js";
import { TraeAdapter } from "../src/core/adapters/trae.js";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { buildDispatchGraph } from "../src/core/graph.js";
import { resolveDispatchPolicy } from "../src/core/policy.js";
import {
  aggregateNormalizedUsage,
  aggregateUsageByVendor,
  buildSessionTurnUsageItem,
  estimateUsageCostUsd,
  normalizeUsageRow,
} from "../src/core/pricing.js";
import {
  canonicalizeThreadCumulativeSnapshots,
  diffCumulativeStep,
  foldThreadCumulativeSnapshots,
  resolveTurnAccounting,
} from "../src/core/usage_accounting.js";
import { WorkflowRunner } from "../src/core/workflow.js";
import { runGit } from "../src/core/worktree.js";
import { evaluatePostInvocationHook } from "../src/server/hook.js";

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

describe("Usage Accounting, Codex Differencing & AGY Normalization", () => {
  it("diffs a 17-turn Codex exec/resume sequence so net sums match the final cumulative frame and turn 5 output delta is 462", async () => {
    const dir = makeTempDir("poly-codex-17-");
    const dbDir = makeTempDir("poly-codex-17-db-");
    const stateFile = path.join(dir, "codex-turns.json");
    const fakeCodex = path.join(dir, "fake-codex.mjs");

    // 17 cumulative Codex turn.completed snapshots (turn 4 -> turn 5 output increases by exactly 462)
    const cumulativeTurns = Array.from({ length: 17 }, (_, idx) => {
      const turnNo = idx + 1;
      if (turnNo === 4) {
        return { input_tokens: 3_490_000, cached_input_tokens: 2_950_000, output_tokens: 12_079, tools: 3 };
      }
      if (turnNo === 5) {
        return { input_tokens: 3_510_000, cached_input_tokens: 2_965_000, output_tokens: 12_541, tools: 0 };
      }
      if (turnNo < 4) {
        return {
          input_tokens: turnNo * 900_000,
          cached_input_tokens: turnNo * 750_000,
          output_tokens: turnNo * 3_000,
          tools: 1,
        };
      }
      return {
        input_tokens: 3_510_000 + (turnNo - 5) * 707_500,
        cached_input_tokens: 2_965_000 + (turnNo - 5) * 600_000,
        output_tokens: 12_541 + (turnNo - 5) * 1_200,
        tools: 2,
      };
    });

    fs.writeFileSync(stateFile, JSON.stringify({ count: 0 }));
    fs.writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("codex-cli 0.99.0\\n");
  process.exit(0);
}
const prompt = fs.readFileSync(0, "utf8");
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
const turns = ${JSON.stringify(cumulativeTurns)};
const idx = state.count;
state.count += 1;
fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
const row = turns[idx];
const isResume = args[0] === "exec" && args[1] === "resume";
if (idx > 0 && !isResume) {
  process.stderr.write("expected exec resume on turn " + (idx + 1));
  process.exit(2);
}
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
emit({ type: "thread.started", thread_id: "0199-codex-17-thread" });
emit({ type: "turn.started", turn_id: "vt-" + (idx + 1) });
for (let t = 0; t < row.tools; t += 1) {
  emit({ type: "item.started", item: { type: "command_execution", command: "echo step-" + t } });
  emit({ type: "item.completed", item: { type: "command_execution", aggregated_output: "ok" } });
}
emit({ type: "item.completed", item: { type: "agent_message", text: "Turn " + (idx + 1) + " for " + prompt.trim() } });
emit({
  type: "turn.completed",
  turn_id: "vt-" + (idx + 1),
  usage: {
    input_tokens: row.input_tokens,
    cached_input_tokens: row.cached_input_tokens,
    output_tokens: row.output_tokens,
  },
});
`,
      { mode: 0o700 },
    );

    const adapter = new CodexAdapter();
    const db = new PolySwarmDB(dbDir);
    try {
      const swarm = db.createSwarm({ title: "Codex 17-turn", repo_root: dir });
      db.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        capability: "author",
        backend: "codex",
        model: "gpt-5.2-codex",
        workspace_mode: "inherit",
        workspace_path: dir,
      });

      let sessionId: string | null = null;
      const settledTurns: Array<{ turnId: string; outputTokens: number; totalTokens: number }> = [];

      for (let i = 0; i < cumulativeTurns.length; i += 1) {
        const turn = db.createTurn({
          swarm_id: swarm.id,
          worker_name: "dev",
          backend: "codex",
          model: "gpt-5.2-codex",
          mode: "write",
          protocol: "headless_cli",
          prompt_preview: `step-${i + 1}`,
          session_id_used: sessionId,
        });
        let seqInTurn = 0;
        const res = await adapter.runTurn({
          cwd: dir,
          prompt: `step-${i + 1}`,
          mode: "write",
          sessionId,
          timeoutMs: 5000,
          hookMetricsDir: dir,
          override: { command: fakeCodex },
          onEvent: (ev) => {
            seqInTurn += 1;
            db.insertEvent({
              turn_id: turn.id,
              swarm_id: swarm.id,
              worker_name: "dev",
              seq_in_turn: seqInTurn,
              kind: ev.kind,
              title: ev.title ?? null,
              content: ev.content,
              meta: ev.meta ?? null,
            });
          },
        });
        assert.equal(res.ok, true, res.errorMessage ?? "");
        assert.equal(res.sessionId, "0199-codex-17-thread");
        assert.equal(res.usageSnapshots?.length, 1);
        assert.equal(res.usageSnapshots?.[0]?.scope, "thread_cumulative");

        const settled = db.finalizeTurnAccounting({
          turn_id: turn.id,
          usage: {
            ...res.usage,
            duration_ms: res.durationMs,
            tool_calls_count: res.toolCallsCount,
          },
          completion: {
            status: "completed",
            error_kind: res.errorKind,
            output_text: res.outputText,
            session_id_returned: res.sessionId,
            actual_model: res.actualModel ?? null,
            duration_ms: res.durationMs,
            tool_calls_count: res.toolCallsCount,
          },
          snapshots: res.usageSnapshots,
        });
        sessionId = res.sessionId ?? sessionId;
        settledTurns.push({
          turnId: turn.id,
          outputTokens: settled.usage.output_tokens,
          totalTokens: settled.usage.total_tokens,
        });

        // Raw Codex frame is diagnostic; final settled event matches usage_ledger field-for-field
        const events = db.listTurnEvents(turn.id);
        const usageEvents = events.filter((e) => e.kind === "usage");
        assert.equal(usageEvents.length, 2);
        const rawMeta = JSON.parse(usageEvents[0]!.meta_json!) as Record<string, unknown>;
        const finalMeta = JSON.parse(usageEvents[1]!.meta_json!) as Record<string, unknown>;
        assert.equal(rawMeta.diagnostic, true);
        assert.equal(rawMeta.raw_vendor_frame, true);
        assert.equal(finalMeta.settled, true);
        assert.equal(finalMeta.final, true);
        assert.equal(finalMeta.input_tokens, settled.usage.input_tokens);
        assert.equal(finalMeta.cache_read_tokens, settled.usage.cache_read_tokens);
        assert.equal(finalMeta.output_tokens, settled.usage.output_tokens);
        assert.equal(finalMeta.total_tokens, settled.usage.total_tokens);
      }

      // Turn 5 (index 4) had 0 tools and output delta must be exactly 462
      assert.equal(settledTurns[4]?.outputTokens, 462);

      const finalFrame = cumulativeTurns[16]!;
      const expectedFinalTotal = normalizeUsageRow({
        backend: "codex",
        input_tokens: finalFrame.input_tokens,
        output_tokens: finalFrame.output_tokens,
        reasoning_tokens: 0,
        cache_read_tokens: finalFrame.cached_input_tokens,
        cache_write_tokens: 0,
      }).effective_total_tokens;

      const totalAgg = db.aggregateUsage(swarm.id, "all")[0]!;
      assert.equal(totalAgg.turns, 17);
      assert.equal(totalAgg.input_tokens, finalFrame.input_tokens);
      assert.equal(totalAgg.cache_read_tokens, finalFrame.cached_input_tokens);
      assert.equal(totalAgg.output_tokens, finalFrame.output_tokens);
      assert.equal(totalAgg.total_tokens, expectedFinalTotal);

      const workerAgg = db.aggregateUsage(swarm.id, "worker")[0]!;
      assert.equal(workerAgg.total_tokens, expectedFinalTotal);
      assert.equal(db.aggregateUsage(swarm.id, "backend")[0]!.total_tokens, expectedFinalTotal);
      assert.equal(db.listGlobalUsageByVendor().codex?.totals.total_tokens, expectedFinalTotal);
      assert.equal(db.listSwarmBriefSummaries([swarm.id])[swarm.id]?.total_tokens, expectedFinalTotal);
    } finally {
      db.close();
    }
  });

  it("suppresses duplicate/out-of-order frames within a logical turn and resets only on a confirmed next logical turn", () => {
    // 1. Duplicate + stale out-of-order within same logical turn (no turn.started reset)
    const adapter = new CodexAdapter() as unknown as {
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const tracker = createTurnTracker();
    const events: Array<{ meta?: Record<string, unknown> }> = [];
    const emit = (e: unknown) => events.push(e as { meta?: Record<string, unknown> });

    adapter.handleStdoutLine(JSON.stringify({ type: "thread.started", thread_id: "th-dup" }), tracker, emit);
    adapter.handleStdoutLine(JSON.stringify({ type: "turn.started", turn_id: "vt-1" }), tracker, emit);
    adapter.handleStdoutLine(
      JSON.stringify({ type: "turn.completed", turn_id: "vt-1", seq: 2, usage: { input_tokens: 1600, cached_input_tokens: 1000, output_tokens: 120 } }),
      tracker,
      emit,
    );
    // Exact duplicate
    adapter.handleStdoutLine(
      JSON.stringify({ type: "turn.completed", turn_id: "vt-1", seq: 2, usage: { input_tokens: 1600, cached_input_tokens: 1000, output_tokens: 120 } }),
      tracker,
      emit,
    );
    // Out-of-order stale smaller frame in the same logical turn
    adapter.handleStdoutLine(
      JSON.stringify({ type: "turn.completed", turn_id: "vt-1", seq: 1, usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 } }),
      tracker,
      emit,
    );
    // Next logical turn vt-2
    adapter.handleStdoutLine(JSON.stringify({ type: "turn.started", turn_id: "vt-2" }), tracker, emit);
    adapter.handleStdoutLine(
      JSON.stringify({ type: "turn.completed", turn_id: "vt-2", usage: { input_tokens: 2200, cached_input_tokens: 1500, output_tokens: 190 } }),
      tracker,
      emit,
    );
    // Delayed stale duplicate of vt-1 arriving AFTER vt-2 must NOT reset vt-2
    adapter.handleStdoutLine(
      JSON.stringify({ type: "turn.completed", turn_id: "vt-1", usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 } }),
      tracker,
      emit,
    );

    assert.equal(tracker.usageSnapshots.length, 2);
    assert.deepEqual(
      tracker.usageSnapshots.map((s) => [s.vendorTurnId, s.input_tokens, s.output_tokens]),
      [
        ["vt-1", 1600, 120],
        ["vt-2", 2200, 190],
      ],
    );
    assert.equal(tracker.usage?.input_tokens, 2200);
    assert.equal(tracker.usage?.cache_read_tokens, 1500);
    assert.equal(tracker.usage?.output_tokens, 190);
    assert.equal(tracker.usage?.total_tokens, 2390);

    // 2. Without vendorTurnId, a lower counter WITHOUT turn.started is treated as out-of-order stale, not a reset
    const tNoId = createTurnTracker();
    adapter.handleStdoutLine(JSON.stringify({ type: "thread.started", thread_id: "th-noid" }), tNoId, () => {});
    adapter.handleStdoutLine(JSON.stringify({ type: "turn.started" }), tNoId, () => {});
    adapter.handleStdoutLine(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 200 } }),
      tNoId,
      () => {},
    );
    adapter.handleStdoutLine(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 40 } }),
      tNoId,
      () => {},
    );
    assert.equal(tNoId.usageSnapshots.length, 1);
    assert.equal(tNoId.usage?.input_tokens, 5000);
    assert.equal(tNoId.usage?.output_tokens, 200);

    // 3. Genuine reset WITH confirmed turn.started boundary resets cleanly
    const tReset = createTurnTracker();
    adapter.handleStdoutLine(JSON.stringify({ type: "thread.started", thread_id: "th-reset" }), tReset, () => {});
    adapter.handleStdoutLine(JSON.stringify({ type: "turn.started" }), tReset, () => {});
    adapter.handleStdoutLine(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 200 } }),
      tReset,
      () => {},
    );
    adapter.handleStdoutLine(JSON.stringify({ type: "turn.started" }), tReset, () => {});
    adapter.handleStdoutLine(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 900, cached_input_tokens: 300, output_tokens: 50 } }),
      tReset,
      () => {},
    );
    assert.equal(tReset.usageSnapshots.length, 2);
    assert.equal(tReset.usage?.input_tokens, 5900);
    assert.equal(tReset.usage?.cache_read_tokens, 4300);
    assert.equal(tReset.usage?.output_tokens, 250);
    assert.equal(tReset.usage?.total_tokens, 6150);

    // Pure canonicalization also filters out non-cumulative or estimated frames
    const rawSnaps: UsageSnapshotFrame[] = [
      { scope: "turn_delta", seq: 1, accuracy: "exact", input_tokens: 100, output_tokens: 10 },
      { scope: "thread_cumulative", seq: 2, accuracy: "estimated", input_tokens: 200, output_tokens: 20 },
      { scope: "thread_cumulative", seq: 3, logicalTurnIndex: 1, accuracy: "exact", input_tokens: 500, output_tokens: 50 },
    ];
    const canon = canonicalizeThreadCumulativeSnapshots(rawSnaps);
    assert.equal(canon.length, 1);
    assert.equal(canon[0]!.input_tokens, 500);
  });

  it("handles DB reopen, session switch, company/backend/protocol isolation, wrap reset, missing-frame recovery, failed turns, and idempotent turn_id", () => {
    const dir = makeTempDir("poly-usage-db-edges-");
    const db1 = new PolySwarmDB(dir);
    let swarmId = "";
    let turn3Id = "";

    try {
      const swarm = db1.createSwarm({ title: "Edges", repo_root: dir });
      swarmId = swarm.id;
      db1.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        capability: "author",
        backend: "codex",
        workspace_mode: "inherit",
        workspace_path: dir,
        company_id: "co-1",
      });

      const snap = (
        threadId: string | null,
        input: number,
        cached: number,
        output: number,
      ): UsageSnapshotFrame[] => [
        {
          scope: "thread_cumulative",
          backend: "codex",
          threadId,
          seq: 1,
          logicalTurnIndex: 1,
          accuracy: "exact",
          input_tokens: input,
          cache_read_tokens: cached,
          output_tokens: output,
        },
      ];

      // Turn 1: initial thread ses-A
      const t1 = db1.createTurn({
        swarm_id: swarm.id,
        worker_name: "dev",
        backend: "codex",
        mode: "write",
        protocol: "headless_cli",
        company_id: "co-1",
        prompt_preview: "t1",
      });
      const r1 = db1.finalizeTurnAccounting({
        turn_id: t1.id,
        usage: { accuracy: "exact", input_tokens: 1000, cache_read_tokens: 500, output_tokens: 50 },
        completion: {
          status: "completed",
          error_kind: "none",
          session_id_returned: "ses-A",
          duration_ms: 100,
          tool_calls_count: 1,
        },
        snapshots: snap("ses-A", 1000, 500, 50),
      });
      assert.equal(r1.accounting_mode, "cumulative_initial");
      assert.equal(r1.usage.total_tokens, 1050);

      // Idempotent re-entry on same turn_id must not double count or emit extra events
      const replay = db1.finalizeTurnAccounting({
        turn_id: t1.id,
        usage: { accuracy: "exact", input_tokens: 1000, cache_read_tokens: 500, output_tokens: 50 },
        completion: {
          status: "completed",
          error_kind: "none",
          session_id_returned: "ses-A",
          duration_ms: 100,
          tool_calls_count: 1,
        },
        snapshots: snap("ses-A", 1000, 500, 50),
      });
      assert.equal(replay.idempotent_replay, true);
      assert.equal(replay.usage.id, r1.usage.id);
      assert.equal(db1.listTurnUsageSnapshots(t1.id).length, 1);
      assert.equal(db1.listTurnEvents(t1.id).filter((e) => e.kind === "usage").length, 1);
    } finally {
      db1.close();
    }

    // Reopen DB in a fresh process instance
    const db2 = new PolySwarmDB(dir);
    try {
      const snap = (
        threadId: string | null,
        input: number,
        cached: number,
        output: number,
      ): UsageSnapshotFrame[] => [
        {
          scope: "thread_cumulative",
          backend: "codex",
          threadId,
          seq: 1,
          logicalTurnIndex: 1,
          accuracy: "exact",
          input_tokens: input,
          cache_read_tokens: cached,
          output_tokens: output,
        },
      ];

      // Turn 2 (failed/cancelled turn that DID receive a credible frame still settles & advances baseline)
      const t2 = db2.createTurn({
        swarm_id: swarmId,
        worker_name: "dev",
        backend: "codex",
        mode: "write",
        protocol: "headless_cli",
        company_id: "co-1",
        session_id_used: "ses-A",
        prompt_preview: "t2-cancelled-after-frame",
      });
      const r2 = db2.finalizeTurnAccounting({
        turn_id: t2.id,
        usage: { accuracy: "exact", input_tokens: 1600, cache_read_tokens: 900, output_tokens: 80 },
        completion: {
          status: "cancelled",
          error_kind: "cancelled",
          session_id_returned: "ses-A",
          duration_ms: 80,
          tool_calls_count: 0,
        },
        snapshots: snap("ses-A", 1600, 900, 80),
      });
      assert.equal(r2.accounting_mode, "cumulative_delta");
      assert.equal(r2.usage.input_tokens, 600);
      assert.equal(r2.usage.cache_read_tokens, 400);
      assert.equal(r2.usage.output_tokens, 30);
      assert.equal(r2.usage.total_tokens, 630);

      // Turn 3: Resumed ses-A fails WITHOUT turn.completed frame (only estimated usage)
      const t3 = db2.createTurn({
        swarm_id: swarmId,
        worker_name: "dev",
        backend: "codex",
        mode: "write",
        protocol: "headless_cli",
        company_id: "co-1",
        session_id_used: "ses-A",
        prompt_preview: "t3-missing-frame",
      });
      turn3Id = t3.id;
      const r3 = db2.finalizeTurnAccounting({
        turn_id: t3.id,
        usage: { accuracy: "estimated", input_tokens: 450, output_tokens: 95, total_tokens: 545 },
        completion: {
          status: "failed",
          error_kind: "timeout",
          session_id_returned: "ses-A",
          duration_ms: 5000,
          tool_calls_count: 0,
        },
        snapshots: [],
      });
      assert.equal(r3.accounting_mode, "missing_frame_diagnostic");
      assert.equal(r3.usage.total_tokens, 0);
      assert.equal(r3.usage.source_total_tokens, 545);
      assert.equal(r3.usage.breakdown_available, 0);
      assert.ok(r3.diagnostic_event_id !== null);
      assert.equal(r3.settled_event_id, null);
      assert.equal(
        db2.getLatestUsageBaseline({
          swarm_id: swarmId,
          worker_name: "dev",
          backend: "codex",
          protocol: "headless_cli",
          company_id: "co-1",
          session_id: "ses-A",
        })?.input_tokens,
        1600,
      );

      // Turn 4: Resumed ses-A recovers with cumulative frame containing the gap from t3
      const t4 = db2.createTurn({
        swarm_id: swarmId,
        worker_name: "dev",
        backend: "codex",
        mode: "write",
        protocol: "headless_cli",
        company_id: "co-1",
        session_id_used: "ses-A",
        prompt_preview: "t4-recovered",
      });
      const r4 = db2.finalizeTurnAccounting({
        turn_id: t4.id,
        usage: { accuracy: "exact", input_tokens: 2300, cache_read_tokens: 1300, output_tokens: 150 },
        completion: {
          status: "completed",
          error_kind: "none",
          session_id_returned: "ses-A",
          duration_ms: 200,
          tool_calls_count: 1,
        },
        snapshots: snap("ses-A", 2300, 1300, 150),
      });
      assert.equal(r4.accounting_mode, "cumulative_delta");
      assert.equal(r4.usage.input_tokens, 700);
      assert.equal(r4.usage.cache_read_tokens, 400);
      assert.equal(r4.usage.output_tokens, 70);
      assert.equal(r4.usage.total_tokens, 770);

      // Sum on ses-A so far: 1050 + 630 + 0 + 770 = 2450 == 2300 + 150
      assert.equal(db2.aggregateUsage(swarmId, "all")[0]!.total_tokens, 2450);

      // Turn 5: Counter wrap / partial decrease (cache_read drops 1300 -> 400 even though input rises 2300 -> 2500)
      const t5 = db2.createTurn({
        swarm_id: swarmId,
        worker_name: "dev",
        backend: "codex",
        mode: "write",
        protocol: "headless_cli",
        company_id: "co-1",
        session_id_used: "ses-A",
        prompt_preview: "t5-partial-reset",
      });
      const r5 = db2.finalizeTurnAccounting({
        turn_id: t5.id,
        usage: { accuracy: "exact", input_tokens: 2500, cache_read_tokens: 400, output_tokens: 180 },
        completion: {
          status: "completed",
          error_kind: "none",
          session_id_returned: "ses-A",
          duration_ms: 150,
          tool_calls_count: 1,
        },
        snapshots: snap("ses-A", 2500, 400, 180),
      });
      assert.equal(r5.accounting_mode, "cumulative_reset");
      assert.equal(r5.usage.input_tokens, 2500);
      assert.equal(r5.usage.cache_read_tokens, 400);
      assert.equal(r5.usage.output_tokens, 180);
      assert.equal(r5.usage.total_tokens, 2680);

      // Turn 6: Session switched (session_id_used="ses-A", session_id_returned="ses-B") does NOT inherit ses-A baseline
      const t6 = db2.createTurn({
        swarm_id: swarmId,
        worker_name: "dev",
        backend: "codex",
        mode: "write",
        protocol: "headless_cli",
        company_id: "co-1",
        session_id_used: "ses-A",
        prompt_preview: "t6-new-session",
      });
      const r6 = db2.finalizeTurnAccounting({
        turn_id: t6.id,
        usage: { accuracy: "exact", input_tokens: 400, cache_read_tokens: 100, output_tokens: 20 },
        completion: {
          status: "completed",
          error_kind: "none",
          session_id_returned: "ses-B",
          duration_ms: 90,
          tool_calls_count: 0,
        },
        snapshots: snap("ses-B", 400, 100, 20),
      });
      assert.equal(r6.accounting_mode, "cumulative_initial");
      assert.equal(r6.usage.total_tokens, 420);

      // Turn 7: Different company ("co-2") with same session_id string "ses-B" does NOT diff against "co-1"
      const t7 = db2.createTurn({
        swarm_id: swarmId,
        worker_name: "dev",
        backend: "codex",
        mode: "write",
        protocol: "headless_cli",
        company_id: "co-2",
        session_id_used: "ses-B",
        prompt_preview: "t7-other-company",
      });
      const r7 = db2.finalizeTurnAccounting({
        turn_id: t7.id,
        usage: { accuracy: "exact", input_tokens: 900, cache_read_tokens: 300, output_tokens: 45 },
        completion: {
          status: "completed",
          error_kind: "none",
          session_id_returned: "ses-B",
          duration_ms: 90,
          tool_calls_count: 0,
        },
        snapshots: snap("ses-B", 900, 300, 45),
      });
      assert.equal(r7.accounting_mode, "cumulative_initial");
      assert.equal(r7.usage.total_tokens, 945);

      // Turn 8: Different protocol ("acp") never enters headless cumulative differencing
      const t8 = db2.createTurn({
        swarm_id: swarmId,
        worker_name: "dev",
        backend: "codex",
        mode: "write",
        protocol: "acp",
        company_id: "co-1",
        session_id_used: "ses-B",
        prompt_preview: "t8-acp",
      });
      const r8 = db2.finalizeTurnAccounting({
        turn_id: t8.id,
        usage: { accuracy: "exact", input_tokens: 700, cache_read_tokens: 200, output_tokens: 30 },
        completion: {
          status: "completed",
          error_kind: "none",
          session_id_returned: "ses-B",
          duration_ms: 90,
          tool_calls_count: 0,
        },
        snapshots: snap("ses-B", 700, 200, 30),
      });
      assert.equal(r8.accounting_mode, "direct");
      assert.equal(r8.snapshots_written, 0);
      assert.equal(r8.usage.total_tokens, 730);

      // Missing-frame diagnostic row must not estimate cost as $0
      const missingRow = db2.listUsageForTurn(turn3Id)!;
      assert.equal(
        estimateUsageCostUsd(missingRow, normalizeUsageRow(missingRow)),
        null,
      );
    } finally {
      db2.close();
    }
  });

  it("keeps TRAE turn.completed and generic JSON fallback undifferenced across resumed turns", async () => {
    const dir = makeTempDir("poly-trae-nodiff-");
    const dbDir = makeTempDir("poly-trae-nodiff-db-");
    const fakeTrae = path.join(dir, "fake-trae.mjs");
    fs.writeFileSync(
      fakeTrae,
      `#!${process.execPath}
import fs from "node:fs";
const prompt = fs.readFileSync(0, "utf8");
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
emit({ type: "thread.started", thread_id: "trae-ses-1" });
if (prompt === "turn1") {
  emit({ type: "turn.completed", usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 40 } });
} else {
  emit({ type: "turn.completed", usage: { input_tokens: 700, cached_input_tokens: 400, output_tokens: 60 } });
  // Generic fallback usage line must stay undifferenced as well
  emit({ type: "usage", usage: { input_tokens: 100, output_tokens: 10 } });
}
`,
      { mode: 0o700 },
    );

    const adapter = new TraeAdapter();
    const db = new PolySwarmDB(dbDir);
    try {
      const swarm = db.createSwarm({ title: "TRAE isolation", repo_root: dir });
      db.addWorker({
        swarm_id: swarm.id,
        name: "trae-w",
        role: "author",
        capability: "author",
        backend: "trae",
        workspace_mode: "inherit",
        workspace_path: dir,
      });

      const runOne = async (prompt: string, sessionId: string | null) => {
        const turn = db.createTurn({
          swarm_id: swarm.id,
          worker_name: "trae-w",
          backend: "trae",
          mode: "write",
          protocol: "headless_cli",
          session_id_used: sessionId,
          prompt_preview: prompt,
        });
        const res = await adapter.runTurn({
          cwd: dir,
          prompt,
          mode: "write",
          sessionId,
          timeoutMs: 5000,
          hookMetricsDir: dir,
          override: { command: fakeTrae },
          onEvent: () => {},
        });
        assert.equal(res.usageSnapshots?.some((s) => s.scope === "thread_cumulative"), false);
        return db.finalizeTurnAccounting({
          turn_id: turn.id,
          usage: res.usage,
          completion: {
            status: "completed",
            error_kind: res.errorKind,
            output_text: res.outputText,
            session_id_returned: res.sessionId,
            duration_ms: res.durationMs,
            tool_calls_count: res.toolCallsCount,
          },
          snapshots: res.usageSnapshots,
        });
      };

      const s1 = await runOne("turn1", null);
      const s2 = await runOne("turn2", "trae-ses-1");
      assert.equal(s1.accounting_mode, "direct");
      assert.equal(s1.usage.total_tokens, 540);
      assert.equal(s2.accounting_mode, "direct");
      assert.equal(s2.snapshots_written, 0);
      assert.equal(s2.usage.input_tokens, 800);
      assert.equal(s2.usage.output_tokens, 70);
      assert.equal(s2.usage.cache_read_tokens, 400);
      assert.equal(s2.usage.total_tokens, 870);
    } finally {
      db.close();
    }
  });

  it("aligns AGY 42,473 and cache-less-than-input samples across adapter, worker_events, usage_ledger, graph, company, archives, and Hook", async () => {
    const dir = makeTempDir("poly-agy-align-");
    const dbDir = makeTempDir("poly-agy-align-db-");
    const fakeAgy = path.join(dir, "fake-agy.mjs");
    fs.writeFileSync(
      fakeAgy,
      `#!${process.execPath}
const args = process.argv.slice(2);
const prompt = args[args.indexOf("-p") + 1] ?? "";
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
if (prompt.includes("sample-42473")) {
  send({
    event: "step_update",
    step_update: {
      step_type: "agent_response",
      text_delta: "done-1",
      usage: {
        input_tokens: 2595,
        output_tokens: 185,
        cache_read_tokens: 39635,
        thinking_tokens: 58,
        total_tokens: 2780
      }
    }
  });
  send({ event: "result", result: { status: "SUCCESS", response: "done-1", conversation_id: "agy-conv-1" } });
} else {
  // cache_read (1000) < input (5000): proves AGY was removed from INCLUSIVE_CACHE_BACKENDS
  send({
    event: "step_update",
    step_update: {
      step_type: "agent_response",
      text_delta: "done-2",
      usage: {
        input_tokens: 5000,
        output_tokens: 200,
        cache_read_tokens: 1000,
        reasoning_tokens: 100,
        total_tokens: 5200
      }
    }
  });
  send({ event: "result", result: { status: "SUCCESS", response: "done-2", conversation_id: "agy-conv-2" } });
}
`,
      { mode: 0o700 },
    );

    // Direct normalizeUsageRow verification for both AGY samples
    assert.equal(
      normalizeUsageRow({
        backend: "agy",
        input_tokens: 2595,
        output_tokens: 185,
        cache_read_tokens: 39635,
        reasoning_tokens: 58,
        cache_write_tokens: 0,
      }).effective_total_tokens,
      42473,
    );
    const cacheLess = normalizeUsageRow({
      backend: "agy",
      input_tokens: 5000,
      output_tokens: 200,
      cache_read_tokens: 1000,
      reasoning_tokens: 100,
      cache_write_tokens: 0,
    });
    assert.equal(cacheLess.uncached_input_tokens, 5000);
    assert.equal(cacheLess.total_input_tokens, 6000);
    assert.equal(cacheLess.effective_total_tokens, 6300);

    const adapter = new AgyAdapter();
    const db = new PolySwarmDB(dbDir);
    try {
      const convId = "conv-agy-align";
      const team = db.createTeam({ name: "AGY Team", repo_root: dir });
      const swarm = db.createSwarm({
        title: "AGY Alignment",
        repo_root: dir,
        team_id: team.id,
        conversation_id: convId,
      });
      db.upsertSessionBinding({
        conversation_id: convId,
        team_id: team.id,
        active_swarm_id: swarm.id,
        repo_root: dir,
      });
      db.addWorker({
        swarm_id: swarm.id,
        name: "agy-1",
        role: "researcher",
        capability: "research",
        backend: "agy",
        model: "gemini-2.5-pro",
        workspace_mode: "inherit",
        workspace_path: dir,
        company_id: "agy-co-alpha",
      });
      db.addWorker({
        swarm_id: swarm.id,
        name: "agy-2",
        role: "researcher",
        capability: "research",
        backend: "agy",
        model: "gemini-2.5-pro",
        workspace_mode: "inherit",
        workspace_path: dir,
        company_id: "agy-co-beta",
      });

      const executeSample = async (workerName: string, prompt: string, expectedTotal: number, expectedSource: number) => {
        const turn = db.createTurn({
          swarm_id: swarm.id,
          worker_name: workerName,
          backend: "agy",
          model: "gemini-2.5-pro",
          mode: "readonly",
          prompt_preview: prompt,
        });
        let seq = 0;
        const res = await adapter.runTurn({
          cwd: dir,
          prompt,
          mode: "readonly",
          timeoutMs: 5000,
          hookMetricsDir: dir,
          override: { command: fakeAgy },
          onEvent: (ev) => {
            seq += 1;
            db.insertEvent({
              turn_id: turn.id,
              swarm_id: swarm.id,
              worker_name: workerName,
              seq_in_turn: seq,
              kind: ev.kind,
              title: ev.title ?? null,
              content: ev.content,
              meta: ev.meta ?? null,
            });
          },
        });
        assert.equal(res.ok, true);
        assert.equal(res.usage.total_tokens, expectedSource);
        const settled = db.finalizeTurnAccounting({
          turn_id: turn.id,
          usage: res.usage,
          completion: {
            status: "completed",
            error_kind: res.errorKind,
            output_text: res.outputText,
            session_id_returned: res.sessionId,
            duration_ms: res.durationMs,
            tool_calls_count: res.toolCallsCount,
          },
          snapshots: res.usageSnapshots,
        });

        // 1. usage_ledger & worker_events match
        assert.equal(settled.usage.total_tokens, expectedTotal);
        assert.equal(settled.usage.source_total_tokens, expectedSource);
        const settledEvent = db.listTurnEvents(turn.id).find((e) => e.title === "Settled Usage");
        assert.ok(settledEvent);
        const settledMeta = JSON.parse(settledEvent.meta_json!) as Record<string, unknown>;
        assert.equal(settledMeta.total_tokens, expectedTotal);
        assert.equal(settledMeta.source_total_tokens, expectedSource);
        assert.equal(settledMeta.input_tokens, settled.usage.input_tokens);
        assert.equal(settledMeta.cache_read_tokens, settled.usage.cache_read_tokens);
        assert.equal(settledMeta.reasoning_tokens, settled.usage.reasoning_tokens);
        assert.equal(settledMeta.output_tokens, settled.usage.output_tokens);

        // 2. Per-turn item matches
        const turnItem = db.listSwarmUsageWithTurns(swarm.id, 20).map(buildSessionTurnUsageItem).find((x) => x.turn_id === turn.id);
        assert.equal(turnItem?.total_tokens, expectedTotal);
      };

      await executeSample("agy-1", "sample-42473", 42473, 2780);
      await executeSample("agy-2", "sample-cache-lt-input", 6300, 5200);

      const combined = 42473 + 6300; // 48773
      // 3. Per-member & per-backend & total
      const byWorker = new Map(db.aggregateUsage(swarm.id, "worker").map((r) => [r.key, r.total_tokens]));
      assert.equal(byWorker.get("agy-1"), 42473);
      assert.equal(byWorker.get("agy-2"), 6300);
      assert.equal(db.aggregateUsage(swarm.id, "backend")[0]!.total_tokens, combined);
      assert.equal(db.aggregateUsage(swarm.id, "all")[0]!.total_tokens, combined);

      // 4. Per-company
      const byCompany = new Map(db.aggregateCompanyUsage(swarm.id).map((r) => [r.company_id, r.total_tokens]));
      assert.equal(byCompany.get("agy-co-alpha"), 42473);
      assert.equal(byCompany.get("agy-co-beta"), 6300);

      // 5. Graph nodes
      const cfg = loadPolySwarmConfig(path.join(dbDir, "backends.json"));
      const graph = buildDispatchGraph({
        swarm,
        workers: db.listWorkers(swarm.id),
        boardMessages: [],
        persistedEdges: [],
        workflows: [],
        policy: resolveDispatchPolicy({ config: cfg, repoRoot: dir, swarmId: swarm.id }),
        usageByWorker: db.aggregateUsage(swarm.id, "worker"),
      });
      assert.equal(graph.nodes.find((n) => n.id === "agy-1")?.total_tokens, 42473);
      assert.equal(graph.nodes.find((n) => n.id === "agy-2")?.total_tokens, 6300);

      // 6. Archives & global vendor summary
      const archives = db.listConversationArchives(convId);
      assert.equal(archives.sessions[0]?.total_tokens, combined);
      assert.equal(db.listGlobalUsageByVendor().agy?.totals.total_tokens, combined);

      // 7. Hook query semantics & real evaluatePostInvocationHook output
      const hookRows = db.db
        .prepare(
          `SELECT w.name, COALESCE((SELECT SUM(u.total_tokens) FROM usage_ledger u WHERE u.swarm_id = w.swarm_id AND u.worker_name = w.name), 0) AS total_tokens
           FROM workers w WHERE w.swarm_id = ?`,
        )
        .all(swarm.id) as Array<{ name: string; total_tokens: number }>;
      const hookMap = new Map(hookRows.map((r) => [r.name, Number(r.total_tokens)]));
      assert.equal(hookMap.get("agy-1"), 42473);
      assert.equal(hookMap.get("agy-2"), 6300);

      const transcriptPath = path.join(dir, "agy-hook-transcript.jsonl");
      const nowIso = new Date().toISOString();
      fs.writeFileSync(
        transcriptPath,
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: nowIso }),
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            created_at: nowIso,
            tool_calls: [{ name: "mcp_poly-swarm_poly_board_wait", args: {} }],
          }),
          JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: nowIso }),
        ].join("\n") + "\n",
      );
      const hookOut = evaluatePostInvocationHook(
        { hookEventName: "PostInvocation", conversationId: convId, transcriptPath },
        { dataDir: dbDir },
      ) as { injectSteps?: Array<{ systemMessage?: { metadata?: { user_markdown?: string } } }> };
      const hookMarkdown = hookOut.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown ?? "";
      assert.match(hookMarkdown, /@agy-1[\s\S]*42\.5k tokens/);
      assert.match(hookMarkdown, /@agy-2[\s\S]*6\.3k tokens/);
    } finally {
      db.close();
    }
  });

  it("preserves Grok raw total in extractUsageFromObj, handles total-only records, and runs idempotent legacy DB migrations", () => {
    // Grok raw extraction keeps vendor total 70,036 untouched while backend-aware normalization computes 71,543
    const grokExtracted = extractUsageFromObj({
      usage: {
        input_tokens: 33435,
        cache_read_input_tokens: 34944,
        cache_creation_input_tokens: 0,
        output_tokens: 1657,
        reasoning_tokens: 1507,
        total_tokens: 70036,
      },
    })!;
    assert.equal(grokExtracted.total_tokens, 70036);
    assert.equal(
      normalizeUsageRow({
        backend: "grok",
        input_tokens: grokExtracted.input_tokens,
        output_tokens: grokExtracted.output_tokens,
        reasoning_tokens: grokExtracted.reasoning_tokens ?? 0,
        cache_read_tokens: grokExtracted.cache_read_tokens ?? 0,
        cache_write_tokens: grokExtracted.cache_write_tokens ?? 0,
        total_tokens: grokExtracted.total_tokens,
      }).effective_total_tokens,
      71543,
    );

    // Total-only record without subfields preserves total_tokens and marks breakdown unavailable
    const totalOnlyNorm = normalizeUsageRow({
      backend: "agy",
      input_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 500,
    });
    assert.equal(totalOnlyNorm.effective_total_tokens, 500);
    assert.equal(totalOnlyNorm.breakdown_available, false);
    assert.equal(
      estimateUsageCostUsd({ backend: "agy", model: "gemini-2.5-pro", cost_usd: null }, totalOnlyNorm),
      null,
    );

    // Legacy DB fixture with repeated open migrations
    const dir = makeTempDir("poly-legacy-usage-mig-");
    const dbPath = path.join(dir, "poly-swarm.db");
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE swarms (id TEXT PRIMARY KEY, title TEXT NOT NULL, repo_root TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', plan_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE workers (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, capability TEXT NOT NULL, backend TEXT NOT NULL, model TEXT, effort TEXT, state TEXT NOT NULL DEFAULT 'waiting', workspace_mode TEXT NOT NULL, workspace_path TEXT NOT NULL, worktree_branch TEXT, session_id TEXT, needs_handoff INTEGER NOT NULL DEFAULT 0, auto_fallback INTEGER NOT NULL DEFAULT 1, review_of TEXT, channels_json TEXT NOT NULL DEFAULT '["main"]', last_read_seq INTEGER NOT NULL DEFAULT 0, last_post_seq INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE turns (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, worker_name TEXT NOT NULL, backend TEXT NOT NULL, model TEXT, mode TEXT NOT NULL, trigger_seq INTEGER, prompt_preview TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running', error_kind TEXT NOT NULL DEFAULT 'none', error_message TEXT, output_text TEXT, structured_json TEXT, session_id_used TEXT, session_id_returned TEXT, duration_ms INTEGER, tool_calls_count INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, ended_at INTEGER);
        CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL, swarm_id TEXT NOT NULL, worker_name TEXT NOT NULL, backend TEXT NOT NULL, model TEXT, accuracy TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL, duration_ms INTEGER NOT NULL DEFAULT 0, tool_calls_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
        INSERT INTO swarms (id, title, repo_root, created_at, updated_at) VALUES ('sw-leg', 'Legacy', '/tmp/r', 1, 1);
        INSERT INTO turns (id, swarm_id, worker_name, backend, mode, prompt_preview, status, started_at) VALUES
          ('t-agy-1', 'sw-leg', 'a1', 'agy', 'readonly', 'p1', 'completed', 1),
          ('t-agy-2', 'sw-leg', 'a2', 'agy', 'readonly', 'p2', 'completed', 2),
          ('t-agy-tot', 'sw-leg', 'a3', 'agy', 'readonly', 'p3', 'completed', 3),
          ('t-agy-zero', 'sw-leg', 'a4', 'agy', 'readonly', 'p4', 'completed', 4),
          ('t-agy-incomplete', 'sw-leg', 'a5', 'agy', 'readonly', 'p5', 'completed', 5),
          ('t-agy-high-total', 'sw-leg', 'a6', 'agy', 'readonly', 'p6', 'completed', 6),
          ('t-agy-rsn-only', 'sw-leg', 'a7', 'agy', 'readonly', 'p7', 'completed', 7),
          ('t-agy-complete', 'sw-leg', 'a8', 'agy', 'readonly', 'p8', 'completed', 8),
          ('t-codex-leg', 'sw-leg', 'cx', 'codex', 'write', 'p9', 'completed', 9);
        INSERT INTO usage_ledger (turn_id, swarm_id, worker_name, backend, accuracy, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, total_tokens, cost_usd, duration_ms, tool_calls_count, created_at) VALUES
          ('t-agy-1', 'sw-leg', 'a1', 'agy', 'exact', 2595, 185, 58, 39635, 0, 2780, 0, 100, 1, 1),
          ('t-agy-2', 'sw-leg', 'a2', 'agy', 'exact', 5000, 200, 100, 1000, 0, 5200, NULL, 100, 1, 2),
          ('t-agy-tot', 'sw-leg', 'a3', 'agy', 'exact', 0, 0, 0, 0, 0, 900, NULL, 100, 0, 3),
          ('t-agy-zero', 'sw-leg', 'a4', 'agy', 'exact', 0, 0, 0, 0, 0, 0, 0, 50, 0, 4),
          ('t-agy-incomplete', 'sw-leg', 'a5', 'agy', 'exact', 100, 0, 0, 0, 0, 1000, NULL, 60, 0, 5),
          ('t-agy-high-total', 'sw-leg', 'a6', 'agy', 'exact', 100, 50, 10, 200, 0, 1000, NULL, 60, 0, 6),
          ('t-agy-rsn-only', 'sw-leg', 'a7', 'agy', 'exact', 1000, 100, 200, 0, 0, 1100, NULL, 60, 0, 7),
          ('t-agy-complete', 'sw-leg', 'a8', 'agy', 'exact', 100, 50, 0, 0, 0, 150, NULL, 60, 0, 8),
          ('t-codex-leg', 'sw-leg', 'cx', 'codex', 'exact', 50000, 1000, 0, 40000, 0, 51000, NULL, 200, 2, 9);
      `);
    } finally {
      legacy.close();
    }

    // First migration open
    const dbMig1 = new PolySwarmDB(dir);
    dbMig1.close();
    // Second migration open (must be strictly idempotent)
    const dbMig2 = new PolySwarmDB(dir);
    try {
      const agy1 = dbMig2.listUsageForTurn("t-agy-1")!;
      assert.equal(agy1.total_tokens, 42473);
      assert.equal(agy1.source_total_tokens, 2780);
      assert.equal(agy1.cost_usd, 0);
      assert.equal(agy1.provider_credits ?? null, null);
      assert.equal(agy1.breakdown_available, 1);

      const agy2 = dbMig2.listUsageForTurn("t-agy-2")!;
      assert.equal(agy2.total_tokens, 6300);
      assert.equal(agy2.source_total_tokens, 5200);
      assert.equal(agy2.cost_usd ?? null, null);

      const agyTot = dbMig2.listUsageForTurn("t-agy-tot")!;
      assert.equal(agyTot.total_tokens, 900);
      assert.equal(agyTot.source_total_tokens, 900);
      assert.equal(agyTot.breakdown_available, 0);

      const agyZero = dbMig2.listUsageForTurn("t-agy-zero")!;
      assert.equal(agyZero.total_tokens, 0);
      assert.equal(agyZero.source_total_tokens ?? null, null);
      assert.equal(agyZero.cost_usd, 0);
      assert.equal(agyZero.breakdown_available, 1);

      // Incomplete legacy AGY rows (component sum < old total) keep total_tokens intact and mark breakdown_available = 0
      const agyIncomplete = dbMig2.listUsageForTurn("t-agy-incomplete")!;
      assert.equal(agyIncomplete.total_tokens, 1000);
      assert.equal(agyIncomplete.source_total_tokens, 1000);
      assert.equal(agyIncomplete.breakdown_available, 0);

      const agyHighTotal = dbMig2.listUsageForTurn("t-agy-high-total")!;
      assert.equal(agyHighTotal.total_tokens, 1000);
      assert.equal(agyHighTotal.source_total_tokens, 1000);
      assert.equal(agyHighTotal.breakdown_available, 0);

      // Complete legacy AGY rows without cache/reasoning keep breakdown_available = 1
      const agyComplete = dbMig2.listUsageForTurn("t-agy-complete")!;
      assert.equal(agyComplete.total_tokens, 150);
      assert.equal(agyComplete.source_total_tokens ?? null, null);
      assert.equal(agyComplete.breakdown_available, 1);

      // Legacy AGY row with reasoning > 0 and recomputed (1300) > old total (1100) IS updated safely
      const agyRsnOnly = dbMig2.listUsageForTurn("t-agy-rsn-only")!;
      assert.equal(agyRsnOnly.total_tokens, 1300);
      assert.equal(agyRsnOnly.source_total_tokens, 1100);

      // Ordinary legacy Codex rows are never retroactively rewritten by migration
      const codexLeg = dbMig2.listUsageForTurn("t-codex-leg")!;
      assert.equal(codexLeg.total_tokens, 51000);
      assert.equal(codexLeg.source_total_tokens ?? null, null);

      // insertUsage also aligns AGY effective_total_tokens and preserves source_total_tokens
      const tNew = dbMig2.createTurn({
        swarm_id: "sw-leg",
        worker_name: "a1",
        backend: "agy",
        mode: "readonly",
        prompt_preview: "insertUsage-agy",
      });
      dbMig2.insertUsage({
        turn_id: tNew.id,
        swarm_id: "sw-leg",
        worker_name: "a1",
        backend: "agy",
        accuracy: "exact",
        input_tokens: 2595,
        output_tokens: 185,
        reasoning_tokens: 58,
        cache_read_tokens: 39635,
        total_tokens: 2780,
        cost_usd: 0,
        provider_credits: 0,
        provider_credits_scope: "turn",
        provider_credits_status: "known",
        duration_ms: 50,
        tool_calls_count: 1,
      });
      const inserted = dbMig2.listUsageForTurn(tNew.id)!;
      assert.equal(inserted.total_tokens, 42473);
      assert.equal(inserted.source_total_tokens, 2780);
      assert.equal(inserted.provider_credits, 0);
      assert.equal(inserted.cost_usd, 0);
    } finally {
      dbMig2.close();
    }
  });

  it("wires WorkflowRunner through finalizeTurnAccounting for Codex and AGY", async () => {
    const dir = makeTempDir("poly-wf-accounting-");
    const dbDir = makeTempDir("poly-wf-accounting-db-");
    const fakeCodex = path.join(dir, "fake-codex.mjs");
    fs.writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import fs from "node:fs";
fs.readFileSync(0, "utf8");
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
emit({ type: "thread.started", thread_id: "wf-codex-1" });
emit({ type: "turn.started" });
emit({ type: "item.completed", item: { type: "agent_message", text: "{\\"ok\\":true}" } });
emit({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 } });
`,
      { mode: 0o700 },
    );

    const db = new PolySwarmDB(dbDir);
    const config = loadPolySwarmConfig(path.join(dbDir, "backends.json"));
    config.backends.codex = { command: fakeCodex, enabled: true };
    const engine = new PolySwarmEngine({ db, config });
    try {
      const wfRunner = new WorkflowRunner(engine);
      const wf = await wfRunner.run({
        description: "Workflow usage settlement",
        repo_root: dir,
        phases: [
          {
            name: "audit",
            mode: "pipeline",
            steps: [
              {
                id: "step1",
                backend: "codex",
                prompt: "return json",
                json_schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
              },
            ],
          },
        ],
      });
      assert.equal(wf.status, "completed");
      const turns = db.listWorkerTurns(wf.swarm_id!, "wf:step1");
      assert.equal(turns.length, 1);
      const u = db.listUsageForTurn(turns[0]!.id)!;
      assert.equal(u.total_tokens, 1050);
      assert.equal(u.accounting_mode, "cumulative_initial");
      assert.equal(db.listTurnUsageSnapshots(turns[0]!.id).length, 1);
      assert.equal(
        db.listTurnEvents(turns[0]!.id).some((e) => e.title === "Settled Usage"),
        true,
      );
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("isolates resolveTurnAccounting when snapshots lack session IDs", () => {
    const r = resolveTurnAccounting({
      backend: "codex",
      protocol: "headless_cli",
      usage: { accuracy: "exact", input_tokens: 300, output_tokens: 20, cache_read_tokens: 100 },
      snapshots: [
        {
          scope: "thread_cumulative",
          backend: "codex",
          threadId: null,
          seq: 1,
          accuracy: "exact",
          input_tokens: 300,
          cache_read_tokens: 100,
          output_tokens: 20,
        },
      ],
      sessionIdUsed: null,
      sessionIdReturned: null,
      loadBaseline: () => {
        throw new Error("loadBaseline must not be called when session ID is missing");
      },
    });
    assert.equal(r.accounting_mode, "cumulative_initial");
    assert.equal(r.total_tokens, 320);

    const folded = foldThreadCumulativeSnapshots({
      snapshots: [],
      resolveSessionId: () => null,
      loadBaseline: () => null,
    });
    assert.equal(folded.steps.length, 0);
  });

  it("caps net increment when cumulative components transition from missing (null) to available", () => {
    // 1. Pure function counterexample: Turn 1 total=1000 (components null) -> Turn 2 input=1100, output=100, total=1200
    const step1 = diffCumulativeStep(
      null,
      {
        scope: "thread_cumulative",
        backend: "codex",
        threadId: "th-trans",
        seq: 1,
        accuracy: "exact",
        input_tokens: null,
        output_tokens: null,
        reasoning_tokens: null,
        cache_read_tokens: null,
        cache_write_tokens: null,
        total_tokens: 1000,
      },
      "th-trans",
      "codex",
    );
    assert.equal(step1.delta.effective_total_tokens, 1000);

    const step2 = diffCumulativeStep(
      step1.nextBaseline,
      {
        scope: "thread_cumulative",
        backend: "codex",
        threadId: "th-trans",
        seq: 2,
        accuracy: "exact",
        input_tokens: 1100,
        output_tokens: 100,
        total_tokens: 1200,
      },
      "th-trans",
      "codex",
    );
    assert.equal(step2.delta.effective_total_tokens, 200);
    assert.equal(step1.delta.effective_total_tokens + step2.delta.effective_total_tokens, 1200);
    assert.equal(step2.nextBaseline.input_tokens, 1100);
    assert.equal(step2.nextBaseline.output_tokens, 100);

    // Also verifies reset detection when transitioning from total-only 1000 -> smaller 350 without total_tokens
    const stepReset = diffCumulativeStep(
      step1.nextBaseline,
      {
        scope: "thread_cumulative",
        backend: "codex",
        threadId: "th-trans",
        seq: 2,
        accuracy: "exact",
        input_tokens: 300,
        output_tokens: 50,
        total_tokens: null,
      },
      "th-trans",
      "codex",
    );
    assert.equal(stepReset.reason, "counter_reset");
    assert.equal(stepReset.delta.effective_total_tokens, 350);

    // Partial-component null -> available transition & Codex inclusive cache_read cap (cache_read <= delta.input)
    const stepPartialInit = diffCumulativeStep(
      null,
      {
        scope: "thread_cumulative",
        backend: "codex",
        threadId: "th-partial",
        seq: 1,
        accuracy: "exact",
        input_tokens: 1000,
        cache_read_tokens: null,
        output_tokens: null,
        reasoning_tokens: null,
        total_tokens: 1000,
      },
      "th-partial",
      "codex",
    );
    assert.equal(stepPartialInit.delta.effective_total_tokens, 1000);

    const stepPartialOut = diffCumulativeStep(
      stepPartialInit.nextBaseline,
      {
        scope: "thread_cumulative",
        backend: "codex",
        threadId: "th-partial",
        seq: 2,
        accuracy: "exact",
        input_tokens: 1100,
        cache_read_tokens: null,
        output_tokens: 100,
        reasoning_tokens: null,
        total_tokens: 1200,
      },
      "th-partial",
      "codex",
    );
    assert.equal(stepPartialOut.delta.input_tokens, 100);
    assert.equal(stepPartialOut.delta.output_tokens, 100);
    assert.equal(stepPartialOut.delta.effective_total_tokens, 200);

    const stepPartialCache = diffCumulativeStep(
      stepPartialOut.nextBaseline,
      {
        scope: "thread_cumulative",
        backend: "codex",
        threadId: "th-partial",
        seq: 3,
        accuracy: "exact",
        input_tokens: 1500,
        cache_read_tokens: 900,
        output_tokens: 150,
        reasoning_tokens: null,
        total_tokens: 1650,
      },
      "th-partial",
      "codex",
    );
    assert.equal(stepPartialCache.delta.input_tokens, 400);
    assert.equal(stepPartialCache.delta.output_tokens, 50);
    assert.equal(stepPartialCache.delta.cache_read_tokens, 400);
    assert.equal(stepPartialCache.delta.effective_total_tokens, 450);

    // 2. End-to-end DB accounting across Turn 1 (total-only 1000) -> Turn 2 (components 1100+100=1200) -> Turn 3 (1500+150=1650)
    const dir = makeTempDir("poly-null-transition-");
    const db = new PolySwarmDB(dir);
    try {
      const swarm = db.createSwarm({ title: "Transition", repo_root: dir });
      db.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        capability: "author",
        backend: "codex",
        workspace_mode: "inherit",
        workspace_path: dir,
      });

      const t1 = db.createTurn({
        swarm_id: swarm.id,
        worker_name: "dev",
        backend: "codex",
        mode: "write",
        protocol: "headless_cli",
        prompt_preview: "t1-total-only",
      });
      const r1 = db.finalizeTurnAccounting({
        turn_id: t1.id,
        usage: { accuracy: "exact", input_tokens: 0, output_tokens: 0, total_tokens: 1000 },
        completion: { status: "completed", error_kind: "none", session_id_returned: "th-trans-db", duration_ms: 50, tool_calls_count: 0 },
        snapshots: [{ scope: "thread_cumulative", backend: "codex", threadId: "th-trans-db", seq: 1, accuracy: "exact", total_tokens: 1000 }],
      });
      assert.equal(r1.usage.total_tokens, 1000);
      assert.equal(r1.usage.breakdown_available, 0);

      const t2 = db.createTurn({
        swarm_id: swarm.id,
        worker_name: "dev",
        backend: "codex",
        mode: "write",
        protocol: "headless_cli",
        session_id_used: "th-trans-db",
        prompt_preview: "t2-components-appear",
      });
      const r2 = db.finalizeTurnAccounting({
        turn_id: t2.id,
        usage: { accuracy: "exact", input_tokens: 1100, output_tokens: 100, total_tokens: 1200 },
        completion: { status: "completed", error_kind: "none", session_id_returned: "th-trans-db", duration_ms: 50, tool_calls_count: 0 },
        snapshots: [{ scope: "thread_cumulative", backend: "codex", threadId: "th-trans-db", seq: 1, accuracy: "exact", input_tokens: 1100, output_tokens: 100, total_tokens: 1200 }],
      });
      assert.equal(r2.usage.total_tokens, 200);
      assert.equal(r2.usage.input_tokens, 0);
      assert.equal(r2.usage.output_tokens, 0);
      assert.equal(r2.usage.breakdown_available, 0);

      const t3 = db.createTurn({
        swarm_id: swarm.id,
        worker_name: "dev",
        backend: "codex",
        mode: "write",
        protocol: "headless_cli",
        session_id_used: "th-trans-db",
        prompt_preview: "t3-normal-diff",
      });
      const r3 = db.finalizeTurnAccounting({
        turn_id: t3.id,
        usage: { accuracy: "exact", input_tokens: 1500, output_tokens: 150, total_tokens: 1650 },
        completion: { status: "completed", error_kind: "none", session_id_returned: "th-trans-db", duration_ms: 50, tool_calls_count: 0 },
        snapshots: [{ scope: "thread_cumulative", backend: "codex", threadId: "th-trans-db", seq: 1, accuracy: "exact", input_tokens: 1500, output_tokens: 150, total_tokens: 1650 }],
      });
      assert.equal(r3.usage.input_tokens, 400);
      assert.equal(r3.usage.output_tokens, 50);
      assert.equal(r3.usage.total_tokens, 450);
      assert.equal(r3.usage.breakdown_available, 1);

      // Sum across all 3 turns equals exact final cumulative total 1650
      assert.equal(db.aggregateUsage(swarm.id, "all")[0]!.total_tokens, 1650);
      assert.equal(db.listConversationArchives(null).unassigned_waves[0]!.total_tokens, 1650);
    } finally {
      db.close();
    }
  });

  it("retains per-component scope baselines and detects wraps even across >25 frames missing a field", () => {
    const dir = makeTempDir("poly-over-25-frames-");
    const db = new PolySwarmDB(dir);
    try {
      const swarm = db.createSwarm({ title: "Long Sparse Sequence", repo_root: dir });
      db.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        capability: "author",
        backend: "codex",
        workspace_mode: "inherit",
        workspace_path: dir,
      });

      const runSparseTurn = (seqNo: number, input: number, output: number | null) => {
        const turn = db.createTurn({
          swarm_id: swarm.id,
          worker_name: "dev",
          backend: "codex",
          mode: "write",
          protocol: "headless_cli",
          session_id_used: seqNo === 1 ? null : "th-sparse-30",
          prompt_preview: `turn-${seqNo}`,
        });
        return db.finalizeTurnAccounting({
          turn_id: turn.id,
          usage: { accuracy: "exact", input_tokens: input, output_tokens: output ?? 0 },
          completion: { status: "completed", error_kind: "none", session_id_returned: "th-sparse-30", duration_ms: 10, tool_calls_count: 0 },
          snapshots: [
            {
              scope: "thread_cumulative",
              backend: "codex",
              threadId: "th-sparse-30",
              seq: 1,
              accuracy: "exact",
              input_tokens: input,
              output_tokens: output,
            },
          ],
        });
      };

      // Turn 1 sets output=100
      const first = runSparseTurn(1, 1000, 100);
      assert.equal(first.usage.output_tokens, 100);

      // Turns 2..31 (30 consecutive frames > 25) omit output_tokens (null)
      for (let i = 2; i <= 31; i += 1) {
        const mid = runSparseTurn(i, 1000 + (i - 1) * 50, null);
        assert.equal(mid.usage.input_tokens, 50);
        assert.equal(mid.usage.output_tokens, 0);
      }

      // Turn 32 recovers output=130 -> delta MUST be 30 (130 - 100), not 130
      const recovered = runSparseTurn(32, 2550, 130);
      assert.equal(recovered.accounting_mode, "cumulative_delta");
      assert.equal(recovered.usage.input_tokens, 50);
      assert.equal(recovered.usage.output_tokens, 30);

      // Also verify fallback scan when usage_scope_baselines is cleared (e.g. legacy snapshot upgrade)
      db.db.exec("DELETE FROM usage_scope_baselines");
      const wrapTurn = runSparseTurn(33, 2600, 20);
      // output dropped from 130 -> 20 after 30+ sparse frames -> must detect counter reset
      assert.equal(wrapTurn.accounting_mode, "cumulative_reset");
      assert.equal(wrapTurn.usage.input_tokens, 2600);
      assert.equal(wrapTurn.usage.output_tokens, 20);
    } finally {
      db.close();
    }

    // Also verify snapshot-history fallback scan crosses >25 null frames without LIMIT 25 truncation
    const dir2 = makeTempDir("poly-over-25-scan-");
    const db2 = new PolySwarmDB(dir2);
    try {
      const swarm2 = db2.createSwarm({ title: "Sparse Fallback Scan", repo_root: dir2 });
      db2.addWorker({
        swarm_id: swarm2.id,
        name: "dev",
        role: "author",
        capability: "author",
        backend: "codex",
        workspace_mode: "inherit",
        workspace_path: dir2,
      });
      const pushTurn = (seqNo: number, input: number, output: number | null) => {
        const turn = db2.createTurn({
          swarm_id: swarm2.id,
          worker_name: "dev",
          backend: "codex",
          mode: "write",
          protocol: "headless_cli",
          session_id_used: seqNo === 1 ? null : "th-scan-30",
          prompt_preview: `scan-${seqNo}`,
        });
        return db2.finalizeTurnAccounting({
          turn_id: turn.id,
          usage: { accuracy: "exact", input_tokens: input, output_tokens: output ?? 0 },
          completion: { status: "completed", error_kind: "none", session_id_returned: "th-scan-30", duration_ms: 10, tool_calls_count: 0 },
          snapshots: [
            {
              scope: "thread_cumulative",
              backend: "codex",
              threadId: "th-scan-30",
              seq: 1,
              accuracy: "exact",
              input_tokens: input,
              output_tokens: output,
            },
          ],
        });
      };
      pushTurn(1, 1000, 100);
      for (let i = 2; i <= 30; i += 1) {
        pushTurn(i, 1000 + (i - 1) * 50, null);
      }
      db2.db.exec("DELETE FROM usage_scope_baselines");
      const wrapAfter29Nulls = pushTurn(31, 2500, 20);
      assert.equal(wrapAfter29Nulls.accounting_mode, "cumulative_reset");
      assert.equal(wrapAfter29Nulls.usage.input_tokens, 2500);
      assert.equal(wrapAfter29Nulls.usage.output_tokens, 20);
    } finally {
      db2.close();
    }
  });

  it("guards bidirectional components <-> total-only transitions across pure steps and DB turns", () => {
    // 1. Pure 4-step sequence: [in:900,out:100] -> [total:1200] -> [in:1300,out:200] -> [in:1400,out:250]
    const s1 = diffCumulativeStep(
      null,
      {
        scope: "thread_cumulative",
        backend: "codex",
        threadId: "th-bidir",
        seq: 1,
        accuracy: "exact",
        input_tokens: 900,
        output_tokens: 100,
      },
      "th-bidir",
      "codex",
    );
    assert.equal(s1.delta.effective_total_tokens, 1000);
    assert.equal(s1.delta.input_tokens, 900);
    assert.equal(s1.delta.output_tokens, 100);
    assert.equal(s1.unattributedTotalOnly, false);

    // Component -> total-only advancing: must subtract prevEffectiveTotal (1000), emit 200, and clear stale components
    const s2 = diffCumulativeStep(
      s1.nextBaseline,
      {
        scope: "thread_cumulative",
        backend: "codex",
        threadId: "th-bidir",
        seq: 1,
        accuracy: "exact",
        total_tokens: 1200,
      },
      "th-bidir",
      "codex",
    );
    assert.equal(s2.unattributedTotalOnly, true);
    assert.equal(s2.delta.effective_total_tokens, 200);
    assert.equal(s2.delta.total_tokens, 200);
    assert.equal(s2.nextBaseline.input_tokens, null);
    assert.equal(s2.nextBaseline.output_tokens, null);
    assert.equal(s2.nextBaseline.total_tokens, 1200);

    // Total-only -> component recovery: must diff against 1200 -> net 300 (never 1500 or 500)
    const s3 = diffCumulativeStep(
      s2.nextBaseline,
      {
        scope: "thread_cumulative",
        backend: "codex",
        threadId: "th-bidir",
        seq: 1,
        accuracy: "exact",
        input_tokens: 1300,
        output_tokens: 200,
      },
      "th-bidir",
      "codex",
    );
    assert.equal(s3.unattributedTotalOnly, true);
    assert.equal(s3.delta.effective_total_tokens, 300);
    assert.equal(s3.nextBaseline.input_tokens, 1300);
    assert.equal(s3.nextBaseline.output_tokens, 200);

    // Recovered component continuation: [in:1400,out:250] -> delta 100+50 = 150
    const s4 = diffCumulativeStep(
      s3.nextBaseline,
      {
        scope: "thread_cumulative",
        backend: "codex",
        threadId: "th-bidir",
        seq: 1,
        accuracy: "exact",
        input_tokens: 1400,
        output_tokens: 250,
        total_tokens: 1650,
      },
      "th-bidir",
      "codex",
    );
    assert.equal(s4.unattributedTotalOnly, false);
    assert.equal(s4.delta.input_tokens, 100);
    assert.equal(s4.delta.output_tokens, 50);
    assert.equal(s4.delta.total_tokens, 150);
    assert.equal(s4.delta.effective_total_tokens, 150);

    const pureTotal =
      s1.delta.effective_total_tokens +
      s2.delta.effective_total_tokens +
      s3.delta.effective_total_tokens +
      s4.delta.effective_total_tokens;
    assert.equal(pureTotal, 1650);

    // 2. Non-advancing total-only frame (<= prevEffectiveTotal) emits 0 and preserves old component baseline
    const sNonAdv = diffCumulativeStep(
      s1.nextBaseline,
      {
        scope: "thread_cumulative",
        backend: "codex",
        threadId: "th-nonadv",
        seq: 1,
        accuracy: "exact",
        total_tokens: 1000,
      },
      "th-nonadv",
      "codex",
    );
    assert.equal(sNonAdv.unattributedTotalOnly, false);
    assert.equal(sNonAdv.delta.effective_total_tokens, 0);
    assert.equal(sNonAdv.nextBaseline.input_tokens, 900);
    assert.equal(sNonAdv.nextBaseline.output_tokens, 100);

    const sAfterNonAdv = diffCumulativeStep(
      sNonAdv.nextBaseline,
      {
        scope: "thread_cumulative",
        backend: "codex",
        threadId: "th-nonadv",
        seq: 1,
        accuracy: "exact",
        input_tokens: 1100,
        output_tokens: 150,
      },
      "th-nonadv",
      "codex",
    );
    assert.equal(sAfterNonAdv.unattributedTotalOnly, false);
    assert.equal(sAfterNonAdv.delta.input_tokens, 200);
    assert.equal(sAfterNonAdv.delta.output_tokens, 50);
    assert.equal(sAfterNonAdv.delta.effective_total_tokens, 250);

    // 3. End-to-end DB accounting across the 4-turn bidirectional transition (also testing fallback snapshot barrier)
    const dir = makeTempDir("poly-bidir-db-");
    const db = new PolySwarmDB(dir);
    try {
      const swarm = db.createSwarm({ title: "Bidirectional DB", repo_root: dir });
      db.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        capability: "author",
        backend: "codex",
        workspace_mode: "inherit",
        workspace_path: dir,
      });

      const settleTurn = (snap: UsageSnapshotFrame, usedSid: string | null) => {
        const t = db.createTurn({
          swarm_id: swarm.id,
          worker_name: "dev",
          backend: "codex",
          mode: "write",
          protocol: "headless_cli",
          session_id_used: usedSid,
          prompt_preview: "bidir",
        });
        return db.finalizeTurnAccounting({
          turn_id: t.id,
          usage: {
            accuracy: "exact",
            input_tokens: snap.input_tokens ?? 0,
            output_tokens: snap.output_tokens ?? 0,
            total_tokens: snap.total_tokens ?? undefined,
          },
          completion: { status: "completed", error_kind: "none", session_id_returned: "th-bidir-db", duration_ms: 10, tool_calls_count: 0 },
          snapshots: [snap],
        });
      };

      const d1 = settleTurn(
        { scope: "thread_cumulative", backend: "codex", threadId: "th-bidir-db", seq: 1, accuracy: "exact", input_tokens: 900, output_tokens: 100 },
        null,
      );
      assert.equal(d1.usage.total_tokens, 1000);
      assert.equal(d1.usage.breakdown_available, 1);

      const d2 = settleTurn(
        { scope: "thread_cumulative", backend: "codex", threadId: "th-bidir-db", seq: 1, accuracy: "exact", total_tokens: 1200 },
        "th-bidir-db",
      );
      assert.equal(d2.usage.total_tokens, 200);
      assert.equal(d2.usage.breakdown_available, 0);

      // Clear usage_scope_baselines here too so Turn 3 proves scanSnapshotHistoryBaseline honors the total-only advancing barrier
      db.db.exec("DELETE FROM usage_scope_baselines");

      const d3 = settleTurn(
        { scope: "thread_cumulative", backend: "codex", threadId: "th-bidir-db", seq: 1, accuracy: "exact", input_tokens: 1300, output_tokens: 200 },
        "th-bidir-db",
      );
      assert.equal(d3.usage.total_tokens, 300);
      assert.equal(d3.usage.breakdown_available, 0);

      const d4 = settleTurn(
        { scope: "thread_cumulative", backend: "codex", threadId: "th-bidir-db", seq: 1, accuracy: "exact", input_tokens: 1400, output_tokens: 250, total_tokens: 1650 },
        "th-bidir-db",
      );
      assert.equal(d4.usage.input_tokens, 100);
      assert.equal(d4.usage.output_tokens, 50);
      assert.equal(d4.usage.total_tokens, 150);
      assert.equal(d4.usage.breakdown_available, 1);

      assert.equal(db.aggregateUsage(swarm.id, "all")[0]!.total_tokens, 1650);
      assert.equal(db.listConversationArchives(null).unassigned_waves[0]!.total_tokens, 1650);
    } finally {
      db.close();
    }

    // 4. Partial component recovery after total-only MUST NOT false-trigger counter_reset:
    //    [in:900, out:100] -> [total:1200] -> [in:1100, out:null] -> [in:1150, out:null] -> [in:1200, out:300]
    const p1 = diffCumulativeStep(
      null,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-part-rec", seq: 1, accuracy: "exact", input_tokens: 900, output_tokens: 100 },
      "th-part-rec",
      "codex",
    );
    const p2 = diffCumulativeStep(
      p1.nextBaseline,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-part-rec", seq: 1, accuracy: "exact", total_tokens: 1200 },
      "th-part-rec",
      "codex",
    );
    const p3 = diffCumulativeStep(
      p2.nextBaseline,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-part-rec", seq: 1, accuracy: "exact", input_tokens: 1100, output_tokens: null },
      "th-part-rec",
      "codex",
    );
    assert.equal(p3.reason, "cumulative_delta");
    assert.equal(p3.unattributedTotalOnly, false);
    assert.equal(p3.delta.effective_total_tokens, 0);
    assert.equal(p3.nextBaseline.input_tokens, 1100);
    assert.equal(p3.nextBaseline.output_tokens, null);
    assert.equal(p3.nextBaseline.total_tokens, 1200);

    // Continued partial update still below 1200 high-water ceiling remains 0
    const p3b = diffCumulativeStep(
      p3.nextBaseline,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-part-rec", seq: 1, accuracy: "exact", input_tokens: 1150, output_tokens: null },
      "th-part-rec",
      "codex",
    );
    assert.equal(p3b.reason, "cumulative_delta");
    assert.equal(p3b.delta.effective_total_tokens, 0);
    assert.equal(p3b.nextBaseline.input_tokens, 1150);
    assert.equal(p3b.nextBaseline.total_tokens, 1200);

    // Full recovery [in:1200, out:300] settles net remaining 1500 - 1200 = 300 (sum = 1000+200+0+0+300 = 1500)
    const p4 = diffCumulativeStep(
      p3b.nextBaseline,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-part-rec", seq: 1, accuracy: "exact", input_tokens: 1200, output_tokens: 300 },
      "th-part-rec",
      "codex",
    );
    assert.equal(p4.reason, "cumulative_delta");
    assert.equal(p4.delta.input_tokens, 50);
    assert.equal(p4.delta.output_tokens, 250);
    assert.equal(p4.delta.effective_total_tokens, 300);
    assert.equal(
      p1.delta.effective_total_tokens +
        p2.delta.effective_total_tokens +
        p3.delta.effective_total_tokens +
        p3b.delta.effective_total_tokens +
        p4.delta.effective_total_tokens,
      1500,
    );

    // Real wraps after partial recovery still trigger counter_reset reliably
    const pWrapPartial = diffCumulativeStep(
      p3.nextBaseline,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-part-rec", seq: 1, accuracy: "exact", input_tokens: 50, output_tokens: null },
      "th-part-rec",
      "codex",
    );
    assert.equal(pWrapPartial.reason, "counter_reset");
    assert.equal(pWrapPartial.delta.effective_total_tokens, 50);

    const pWrapPair = diffCumulativeStep(
      p3.nextBaseline,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-part-rec", seq: 1, accuracy: "exact", input_tokens: 50, output_tokens: 20 },
      "th-part-rec",
      "codex",
    );
    assert.equal(pWrapPair.reason, "counter_reset");
    assert.equal(pWrapPair.delta.effective_total_tokens, 70);

    // End-to-end DB sequence for [900,100] -> [total:1200] -> [in:1100,null] -> [in:1200,out:300]
    const dirPart = makeTempDir("poly-part-rec-db-");
    const dbPart = new PolySwarmDB(dirPart);
    try {
      const swarmP = dbPart.createSwarm({ title: "Partial Recovery DB", repo_root: dirPart });
      dbPart.addWorker({
        swarm_id: swarmP.id,
        name: "dev",
        role: "author",
        capability: "author",
        backend: "codex",
        workspace_mode: "inherit",
        workspace_path: dirPart,
      });
      const pushPart = (snap: UsageSnapshotFrame, usedSid: string | null) => {
        const t = dbPart.createTurn({
          swarm_id: swarmP.id,
          worker_name: "dev",
          backend: "codex",
          mode: "write",
          protocol: "headless_cli",
          session_id_used: usedSid,
          prompt_preview: "part-rec",
        });
        return dbPart.finalizeTurnAccounting({
          turn_id: t.id,
          usage: {
            accuracy: "exact",
            input_tokens: snap.input_tokens ?? 0,
            output_tokens: snap.output_tokens ?? 0,
            total_tokens: snap.total_tokens ?? undefined,
          },
          completion: { status: "completed", error_kind: "none", session_id_returned: "th-part-db", duration_ms: 10, tool_calls_count: 0 },
          snapshots: [snap],
        });
      };

      assert.equal(
        pushPart({ scope: "thread_cumulative", backend: "codex", threadId: "th-part-db", seq: 1, accuracy: "exact", input_tokens: 900, output_tokens: 100 }, null).usage.total_tokens,
        1000,
      );
      assert.equal(
        pushPart({ scope: "thread_cumulative", backend: "codex", threadId: "th-part-db", seq: 1, accuracy: "exact", total_tokens: 1200 }, "th-part-db").usage.total_tokens,
        200,
      );
      const rPart3 = pushPart(
        { scope: "thread_cumulative", backend: "codex", threadId: "th-part-db", seq: 1, accuracy: "exact", input_tokens: 1100, output_tokens: null },
        "th-part-db",
      );
      assert.equal(rPart3.accounting_mode, "cumulative_delta");
      assert.equal(rPart3.usage.total_tokens, 0);
      const rPart4 = pushPart(
        { scope: "thread_cumulative", backend: "codex", threadId: "th-part-db", seq: 1, accuracy: "exact", input_tokens: 1200, output_tokens: 300 },
        "th-part-db",
      );
      assert.equal(rPart4.accounting_mode, "cumulative_delta");
      assert.equal(rPart4.usage.total_tokens, 300);
      assert.equal(rPart4.usage.input_tokens, 100);
      assert.equal(rPart4.usage.output_tokens, 200);
      assert.equal(dbPart.aggregateUsage(swarmP.id, "all")[0]!.total_tokens, 1500);
    } finally {
      dbPart.close();
    }
  });

  it("conserves merged high-water totals across multi-frame alternating component recovery and DB reopen", () => {
    // 1. #1159 counterexample: [total=1200] -> [input=1100] -> [output=300] -> [input=1200, output=300]
    //    must settle 1200, 0, 200, 100 (sum === 1500).
    const m1 = diffCumulativeStep(
      null,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-1", seq: 1, accuracy: "exact", total_tokens: 1200 },
      "th-hw-1",
      "codex",
    );
    assert.equal(m1.delta.effective_total_tokens, 1200);

    const m2 = diffCumulativeStep(
      m1.nextBaseline,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-1", seq: 1, accuracy: "exact", input_tokens: 1100 },
      "th-hw-1",
      "codex",
    );
    assert.equal(m2.reason, "cumulative_delta");
    assert.equal(m2.delta.effective_total_tokens, 0);
    assert.equal(m2.nextBaseline.input_tokens, 1100);
    assert.equal(m2.nextBaseline.total_tokens, 1200);

    const m3 = diffCumulativeStep(
      m2.nextBaseline,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-1", seq: 1, accuracy: "exact", output_tokens: 300 },
      "th-hw-1",
      "codex",
    );
    assert.equal(m3.reason, "cumulative_delta");
    assert.equal(m3.unattributedTotalOnly, true);
    assert.equal(m3.delta.effective_total_tokens, 200);
    assert.equal(m3.nextBaseline.input_tokens, 1100);
    assert.equal(m3.nextBaseline.output_tokens, 300);
    assert.equal(m3.nextBaseline.total_tokens, 1400);

    const m4 = diffCumulativeStep(
      m3.nextBaseline,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-1", seq: 1, accuracy: "exact", input_tokens: 1200, output_tokens: 300 },
      "th-hw-1",
      "codex",
    );
    assert.equal(m4.reason, "cumulative_delta");
    assert.equal(m4.delta.input_tokens, 100);
    assert.equal(m4.delta.output_tokens, 0);
    assert.equal(m4.delta.effective_total_tokens, 100);
    assert.equal(
      m1.delta.effective_total_tokens +
        m2.delta.effective_total_tokens +
        m3.delta.effective_total_tokens +
        m4.delta.effective_total_tokens,
      1500,
    );

    // 2. Alternating missing components after complete baseline:
    //    [in:900, out:100] -> [in:1000] -> [out:200] must yield 1000, 100, 100 (sum === 1200).
    const a1 = diffCumulativeStep(
      null,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-alt", seq: 1, accuracy: "exact", input_tokens: 900, output_tokens: 100 },
      "th-hw-alt",
      "codex",
    );
    const a2 = diffCumulativeStep(
      a1.nextBaseline,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-alt", seq: 1, accuracy: "exact", input_tokens: 1000 },
      "th-hw-alt",
      "codex",
    );
    assert.equal(a2.delta.input_tokens, 100);
    assert.equal(a2.delta.output_tokens, 0);
    assert.equal(a2.delta.effective_total_tokens, 100);

    const a3 = diffCumulativeStep(
      a2.nextBaseline,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-alt", seq: 1, accuracy: "exact", output_tokens: 200 },
      "th-hw-alt",
      "codex",
    );
    assert.equal(a3.delta.input_tokens, 0);
    assert.equal(a3.delta.output_tokens, 100);
    assert.equal(a3.delta.effective_total_tokens, 100);
    assert.equal(
      a1.delta.effective_total_tokens + a2.delta.effective_total_tokens + a3.delta.effective_total_tokens,
      1200,
    );

    // 3. Codex inclusive cache subset: [total=1200] -> [input=1100] -> [cache_read=800] -> [in:1200,cache_read:800,out:100]
    //    cache_read is inclusive in input_tokens, so total stays <= 1200 (net 0) and never inflates high-water.
    const c1 = diffCumulativeStep(
      null,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-codex", seq: 1, accuracy: "exact", total_tokens: 1200 },
      "th-hw-codex",
      "codex",
    );
    const c2 = diffCumulativeStep(
      c1.nextBaseline,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-codex", seq: 1, accuracy: "exact", input_tokens: 1100 },
      "th-hw-codex",
      "codex",
    );
    assert.equal(c2.delta.effective_total_tokens, 0);
    const c3 = diffCumulativeStep(
      c2.nextBaseline,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-codex", seq: 1, accuracy: "exact", cache_read_tokens: 800 },
      "th-hw-codex",
      "codex",
    );
    assert.equal(c3.reason, "cumulative_delta");
    assert.equal(c3.unattributedTotalOnly, false);
    assert.equal(c3.delta.effective_total_tokens, 0);
    assert.equal(c3.nextBaseline.total_tokens, 1200);
    const c4 = diffCumulativeStep(
      c3.nextBaseline,
      { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-codex", seq: 1, accuracy: "exact", input_tokens: 1200, cache_read_tokens: 800, output_tokens: 100 },
      "th-hw-codex",
      "codex",
    );
    assert.equal(c4.delta.effective_total_tokens, 100);
    assert.equal(c4.delta.input_tokens, 100);
    assert.equal(
      c1.delta.effective_total_tokens +
        c2.delta.effective_total_tokens +
        c3.delta.effective_total_tokens +
        c4.delta.effective_total_tokens,
      1300,
    );

    // 4. End-to-end DB across reopen + cleared usage_scope_baselines (fallback scanSnapshotHistoryBaseline)
    const dir = makeTempDir("poly-hw-reopen-");
    let swarmId = "";
    const pushHwTurn = (dbConn: PolySwarmDB, snap: UsageSnapshotFrame, usedSid: string | null) => {
      const t = dbConn.createTurn({
        swarm_id: swarmId,
        worker_name: "dev",
        backend: "codex",
        mode: "write",
        protocol: "headless_cli",
        session_id_used: usedSid,
        prompt_preview: "hw-reopen",
      });
      return dbConn.finalizeTurnAccounting({
        turn_id: t.id,
        usage: {
          accuracy: "exact",
          input_tokens: snap.input_tokens ?? 0,
          output_tokens: snap.output_tokens ?? 0,
          total_tokens: snap.total_tokens ?? undefined,
        },
        completion: { status: "completed", error_kind: "none", session_id_returned: "th-hw-db", duration_ms: 10, tool_calls_count: 0 },
        snapshots: [snap],
      });
    };

    const dbA = new PolySwarmDB(dir);
    try {
      const sw = dbA.createSwarm({ title: "HW Reopen", repo_root: dir });
      swarmId = sw.id;
      dbA.addWorker({
        swarm_id: swarmId,
        name: "dev",
        role: "author",
        capability: "author",
        backend: "codex",
        workspace_mode: "inherit",
        workspace_path: dir,
      });
      assert.equal(
        pushHwTurn(dbA, { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-db", seq: 1, accuracy: "exact", total_tokens: 1200 }, null).usage.total_tokens,
        1200,
      );
      assert.equal(
        pushHwTurn(dbA, { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-db", seq: 1, accuracy: "exact", input_tokens: 1100 }, "th-hw-db").usage.total_tokens,
        0,
      );
    } finally {
      dbA.close();
    }

    // Reopen DB, delete persisted scope baselines to force fallback snapshot scan before Turn 3 ([output=300])
    const dbB = new PolySwarmDB(dir);
    try {
      dbB.db.exec("DELETE FROM usage_scope_baselines");
      const r3 = pushHwTurn(
        dbB,
        { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-db", seq: 1, accuracy: "exact", output_tokens: 300 },
        "th-hw-db",
      );
      assert.equal(r3.usage.total_tokens, 200);
      assert.equal(r3.usage.breakdown_available, 0);

      // Force fallback snapshot scan again before Turn 4 ([input=1200, output=300])
      dbB.db.exec("DELETE FROM usage_scope_baselines");
      const r4 = pushHwTurn(
        dbB,
        { scope: "thread_cumulative", backend: "codex", threadId: "th-hw-db", seq: 1, accuracy: "exact", input_tokens: 1200, output_tokens: 300 },
        "th-hw-db",
      );
      assert.equal(r4.usage.total_tokens, 100);
      assert.equal(r4.usage.input_tokens, 100);
      assert.equal(r4.usage.output_tokens, 0);
      assert.equal(dbB.aggregateUsage(swarmId, "all")[0]!.total_tokens, 1500);
      assert.equal(dbB.listConversationArchives(null).unassigned_waves[0]!.total_tokens, 1500);
    } finally {
      dbB.close();
    }
  });

  it("keeps conservatively retained legacy AGY totals consistent across ledger, graph, company, archives, vendor, turns, and Hook", () => {
    // 1. Pure pricing contract when breakdown_available === 0 or false
    const incompleteRow = {
      id: 1,
      turn_id: "t-pure-incomplete",
      swarm_id: "sw-pure",
      worker_name: "a1",
      backend: "agy" as const,
      model: "gemini-2.5-pro",
      accuracy: "exact" as const,
      input_tokens: 100,
      output_tokens: 0,
      reasoning_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 1000,
      breakdown_available: 0,
      cost_usd: null,
      duration_ms: 100,
      tool_calls_count: 1,
      company_id: "agy-comp-pure",
      created_at: 100,
    };
    const norm = normalizeUsageRow(incompleteRow);
    assert.equal(norm.effective_total_tokens, 1000);
    assert.equal(norm.breakdown_available, false);
    assert.equal(estimateUsageCostUsd(incompleteRow, norm), null);

    const normBoolFalse = normalizeUsageRow({ ...incompleteRow, breakdown_available: false });
    assert.equal(normBoolFalse.effective_total_tokens, 1000);
    assert.equal(normBoolFalse.breakdown_available, false);

    const agg = aggregateNormalizedUsage([incompleteRow]);
    assert.equal(agg.total_tokens, 1000);
    assert.equal(agg.estimated_cost_usd, 0);
    assert.equal(agg.by_backend[0]!.total_tokens, 1000);
    assert.equal(agg.by_backend[0]!.estimated_cost_usd, 0);

    const byVendor = aggregateUsageByVendor([incompleteRow]);
    assert.equal(byVendor.agy!.totals.total_tokens, 1000);
    assert.equal(byVendor.agy!.models[0]!.total_tokens, 1000);

    const turnItem = buildSessionTurnUsageItem(incompleteRow);
    assert.equal(turnItem.total_tokens, 1000);
    assert.equal(turnItem.estimated_cost_usd, null);
    assert.equal(turnItem.cache_hit_rate, null);

    // 2. End-to-end legacy DB upgrade (including pre-v2 DB that already recorded agy_usage_total_backfill_v1 = true)
    const dir = makeTempDir("poly-legacy-retained-consistent-");
    const dbPath = path.join(dir, "poly-swarm.db");
    const convId = "conv-legacy-retained";
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE app_meta (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE swarms (id TEXT PRIMARY KEY, title TEXT NOT NULL, repo_root TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', plan_json TEXT, team_id TEXT, conversation_id TEXT, conversation_source TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE workers (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, capability TEXT NOT NULL, backend TEXT NOT NULL, model TEXT, effort TEXT, state TEXT NOT NULL DEFAULT 'waiting', workspace_mode TEXT NOT NULL, workspace_path TEXT NOT NULL, worktree_branch TEXT, session_id TEXT, needs_handoff INTEGER NOT NULL DEFAULT 0, auto_fallback INTEGER NOT NULL DEFAULT 1, review_of TEXT, agy_account_id TEXT, company_id TEXT, channels_json TEXT NOT NULL DEFAULT '["main"]', last_read_seq INTEGER NOT NULL DEFAULT 0, last_post_seq INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE turns (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, worker_name TEXT NOT NULL, backend TEXT NOT NULL, model TEXT, actual_model TEXT, mode TEXT NOT NULL, trigger_seq INTEGER, prompt_preview TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running', error_kind TEXT NOT NULL DEFAULT 'none', error_message TEXT, output_text TEXT, structured_json TEXT, session_id_used TEXT, session_id_returned TEXT, company_id TEXT, duration_ms INTEGER, tool_calls_count INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, ended_at INTEGER);
        CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL, swarm_id TEXT NOT NULL, worker_name TEXT NOT NULL, backend TEXT NOT NULL, model TEXT, accuracy TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, source_total_tokens INTEGER, breakdown_available INTEGER NOT NULL DEFAULT 1, accounting_mode TEXT, cost_usd REAL, company_id TEXT, duration_ms INTEGER NOT NULL DEFAULT 0, tool_calls_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
        INSERT INTO app_meta (key, value_json, updated_at) VALUES ('agy_usage_total_backfill_v1', 'true', 1);
        INSERT INTO turns (id, swarm_id, worker_name, backend, model, mode, trigger_seq, prompt_preview, status, company_id, started_at, ended_at)
        VALUES ('t-ret', 'sw-ret', 'agy-ret', 'agy', 'gemini-2.5-pro', 'readonly', 1, 'legacy v1 shrunk incomplete', 'completed', 'agy-comp-ret', 1, 2);
        -- Simulate realistic v1-rewritten state: original total=1000 was shrunk to 100 while source_total_tokens=1000 and breakdown_available=1
        INSERT INTO usage_ledger (turn_id, swarm_id, worker_name, backend, model, accuracy, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, total_tokens, source_total_tokens, breakdown_available, cost_usd, company_id, duration_ms, tool_calls_count, created_at)
        VALUES ('t-ret', 'sw-ret', 'agy-ret', 'agy', 'gemini-2.5-pro', 'exact', 100, 0, 0, 0, 0, 100, 1000, 1, NULL, 'agy-comp-ret', 120, 1, 2);
      `);
      legacy
        .prepare(`INSERT INTO swarms (id, title, repo_root, conversation_id, created_at, updated_at) VALUES ('sw-ret', 'Retained Legacy AGY', ?, ?, 1, 1)`)
        .run(dir, convId);
      legacy
        .prepare(`INSERT INTO workers (id, swarm_id, name, role, capability, backend, model, state, workspace_mode, workspace_path, agy_account_id, company_id, created_at, updated_at) VALUES ('w-ret', 'sw-ret', 'agy-ret', 'author', 'author', 'agy', 'gemini-2.5-pro', 'waiting', 'inherit', ?, 'comp-ret', 'agy-comp-ret', 1, 1)`)
        .run(dir);
    } finally {
      legacy.close();
    }

    const db = new PolySwarmDB(dir);
    try {
      const ledgerRow = db.listUsageForTurn("t-ret")!;
      assert.equal(ledgerRow.total_tokens, 1000);
      assert.equal(ledgerRow.source_total_tokens, 1000);
      assert.equal(ledgerRow.breakdown_available, 0);

      assert.equal(db.aggregateUsage("sw-ret", "all")[0]!.total_tokens, 1000);
      assert.equal(db.aggregateUsage("sw-ret", "worker")[0]!.total_tokens, 1000);
      assert.equal(db.aggregateUsage("sw-ret", "backend")[0]!.total_tokens, 1000);
      assert.equal(db.aggregateCompanyUsage("sw-ret")[0]!.total_tokens, 1000);
      assert.equal(db.aggregateAgyCompanyUsage()[0]!.total_tokens, 1000);

      const cfg = loadPolySwarmConfig(path.join(dir, "backends.json"));
      const swarm = db.getSwarm("sw-ret")!;
      const graph = buildDispatchGraph({
        swarm,
        workers: db.listWorkers("sw-ret"),
        boardMessages: [],
        persistedEdges: [],
        workflows: [],
        policy: resolveDispatchPolicy({ config: cfg, repoRoot: dir, swarmId: "sw-ret" }),
        usageByWorker: db.aggregateUsage("sw-ret", "worker"),
      });
      assert.equal(graph.nodes.find((n) => n.id === "agy-ret")?.total_tokens, 1000);

      const archives = db.listConversationArchives(convId);
      assert.equal(archives.sessions[0]?.total_tokens, 1000);
      assert.equal(archives.sessions[0]?.waves[0]?.total_tokens, 1000);
      assert.equal(db.listGlobalUsageByVendor().agy?.totals.total_tokens, 1000);

      const sessionItem = buildSessionTurnUsageItem(db.listSwarmUsageWithTurns("sw-ret")[0]!);
      assert.equal(sessionItem.total_tokens, 1000);
      assert.equal(sessionItem.estimated_cost_usd, null);

      const team = db.createTeam({ name: "Legacy Retained Team", repo_root: dir });
      db.upsertSessionBinding({
        conversation_id: convId,
        team_id: team.id,
        active_swarm_id: "sw-ret",
        repo_root: dir,
      });
      const transcriptPath = path.join(dir, "retained-hook-transcript.jsonl");
      const nowIso = new Date().toISOString();
      fs.writeFileSync(
        transcriptPath,
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: nowIso }),
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            created_at: nowIso,
            tool_calls: [{ name: "mcp_poly-swarm_poly_board_wait", args: {} }],
          }),
          JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: nowIso }),
        ].join("\n") + "\n",
      );
      const hookOut = evaluatePostInvocationHook(
        { hookEventName: "PostInvocation", conversationId: convId, transcriptPath },
        { dataDir: dir },
      ) as { injectSteps?: Array<{ systemMessage?: { metadata?: { user_markdown?: string } } }> };
      const hookMarkdown = hookOut.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown ?? "";
      assert.match(hookMarkdown, /@agy-ret[\s\S]*1\.0k tokens/);
    } finally {
      db.close();
    }

    // Also verify v1-shrunk cache/rsn row restores to 1000 while valid v1-expanded 42,473 and post-PR rows stay untouched
    const dirV1 = makeTempDir("poly-v1-mixed-recovery-");
    const dbV1Path = path.join(dirV1, "poly-swarm.db");
    const v1Raw = new DatabaseSync(dbV1Path);
    try {
      v1Raw.exec(`
        CREATE TABLE app_meta (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE swarms (id TEXT PRIMARY KEY, title TEXT NOT NULL, repo_root TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', plan_json TEXT, team_id TEXT, conversation_id TEXT, conversation_source TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE workers (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, capability TEXT NOT NULL, backend TEXT NOT NULL, model TEXT, effort TEXT, state TEXT NOT NULL DEFAULT 'waiting', workspace_mode TEXT NOT NULL, workspace_path TEXT NOT NULL, worktree_branch TEXT, session_id TEXT, needs_handoff INTEGER NOT NULL DEFAULT 0, auto_fallback INTEGER NOT NULL DEFAULT 1, review_of TEXT, agy_account_id TEXT, company_id TEXT, channels_json TEXT NOT NULL DEFAULT '["main"]', last_read_seq INTEGER NOT NULL DEFAULT 0, last_post_seq INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE turns (id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, worker_name TEXT NOT NULL, backend TEXT NOT NULL, model TEXT, actual_model TEXT, mode TEXT NOT NULL, trigger_seq INTEGER, prompt_preview TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running', error_kind TEXT NOT NULL DEFAULT 'none', error_message TEXT, output_text TEXT, structured_json TEXT, session_id_used TEXT, session_id_returned TEXT, company_id TEXT, duration_ms INTEGER, tool_calls_count INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, ended_at INTEGER);
        CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL, swarm_id TEXT NOT NULL, worker_name TEXT NOT NULL, backend TEXT NOT NULL, model TEXT, accuracy TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, source_total_tokens INTEGER, breakdown_available INTEGER NOT NULL DEFAULT 1, accounting_mode TEXT, cost_usd REAL, company_id TEXT, duration_ms INTEGER NOT NULL DEFAULT 0, tool_calls_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
        INSERT INTO app_meta (key, value_json, updated_at) VALUES ('agy_usage_total_backfill_v1', 'true', 1);
        INSERT INTO turns (id, swarm_id, worker_name, backend, model, mode, trigger_seq, prompt_preview, status, started_at, ended_at) VALUES
          ('t-v1-high', 'sw-v1', 'a1', 'agy', 'gemini-2.5-pro', 'readonly', 1, 'v1 shrunk 360', 'completed', 1, 2),
          ('t-v1-42k', 'sw-v1', 'a2', 'agy', 'gemini-2.5-pro', 'readonly', 2, 'v1 expanded 42k', 'completed', 3, 4);
        INSERT INTO usage_ledger (turn_id, swarm_id, worker_name, backend, model, accuracy, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, total_tokens, source_total_tokens, breakdown_available, cost_usd, duration_ms, tool_calls_count, created_at) VALUES
          ('t-v1-high', 'sw-v1', 'a1', 'agy', 'gemini-2.5-pro', 'exact', 100, 50, 10, 200, 0, 360, 1000, 1, NULL, 50, 0, 2),
          ('t-v1-42k', 'sw-v1', 'a2', 'agy', 'gemini-2.5-pro', 'exact', 2595, 185, 58, 39635, 0, 42473, 2780, 1, 0, 100, 1, 4);
      `);
      v1Raw
        .prepare(`INSERT INTO swarms (id, title, repo_root, created_at, updated_at) VALUES ('sw-v1', 'V1 Mixed', ?, 1, 1)`)
        .run(dirV1);
    } finally {
      v1Raw.close();
    }
    const dbV1 = new PolySwarmDB(dirV1);
    try {
      const uHigh = dbV1.listUsageForTurn("t-v1-high")!;
      assert.equal(uHigh.total_tokens, 1000);
      assert.equal(uHigh.source_total_tokens, 1000);
      assert.equal(uHigh.breakdown_available, 0);

      const u42k = dbV1.listUsageForTurn("t-v1-42k")!;
      assert.equal(u42k.total_tokens, 42473);
      assert.equal(u42k.source_total_tokens, 2780);
      assert.equal(u42k.breakdown_available, 1);

      assert.equal(dbV1.aggregateUsage("sw-v1", "all")[0]!.total_tokens, 43473);
      assert.equal(dbV1.listGlobalUsageByVendor().agy?.totals.total_tokens, 43473);
    } finally {
      dbV1.close();
    }
  });

  it("settles multi-turn Codex exec resume workers through PolySwarmEngine and finalizeTurnAccounting without cumulative double-counting", async () => {
    const repoDir = makeTempDir("poly-eng-codex-repo-");
    const dbDir = makeTempDir("poly-eng-codex-db-");
    await runGit(repoDir, ["init", "-b", "main"]);
    await runGit(repoDir, ["config", "user.name", "Poly Test"]);
    await runGit(repoDir, ["config", "user.email", "poly@example.com"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Engine Accounting\n", "utf8");
    await runGit(repoDir, ["add", "-A"]);
    await runGit(repoDir, ["commit", "-m", "init"]);

    const stateFile = path.join(repoDir, ".fake-codex-state.json");
    const fakeCodex = path.join(dbDir, "fake-codex.mjs");
    fs.writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import fs from "node:fs";
fs.readFileSync(0, "utf8");
let state = { calls: [] };
if (fs.existsSync(${JSON.stringify(stateFile)})) {
  state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
}
const callIndex = state.calls.length;
state.calls.push(process.argv.slice(2));
fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));

const rounds = [
  { text: "[update] round 1 done", usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 80 } },
  { text: "[update] round 2 done", usage: { input_tokens: 2600, cached_input_tokens: 1400, output_tokens: 200 } },
  { text: "[done] @coordinator all 3 rounds complete", usage: { input_tokens: 4000, cached_input_tokens: 2500, output_tokens: 350 } },
];
const round = rounds[callIndex] ?? rounds[rounds.length - 1];
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
emit({ type: "thread.started", thread_id: "eng-codex-thread-1" });
emit({ type: "turn.started" });
emit({ type: "item.completed", item: { type: "agent_message", text: round.text } });
emit({ type: "turn.completed", usage: round.usage });
`,
      { mode: 0o700 },
    );

    const db = new PolySwarmDB(dbDir);
    const config = loadPolySwarmConfig(path.join(dbDir, "backends.json"));
    config.backends.codex = { command: fakeCodex, enabled: true };
    const engine = new PolySwarmEngine({ db, config });

    const waitUntil = async (fn: () => boolean, timeoutMs = 10_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Condition not met within ${timeoutMs}ms`);
    };

    try {
      const swarm = await engine.createSwarm({ title: "Engine Codex Resume Accounting", repo_root: repoDir });
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "codex-res",
        role: "researcher",
        workspace_mode: "inherit",
        backend: "codex",
        brief: "Round 1 brief",
      });

      const isTurnSettled = (count: number) => {
        const turns = db.listWorkerTurns(swarm.id, "codex-res").filter((t) => t.status === "completed");
        const w = db.getWorker(swarm.id, "codex-res");
        return turns.length === count && w?.state === "waiting";
      };

      await waitUntil(() => isTurnSettled(1));
      await engine.postMessage({
        swarm_id: swarm.id,
        sender: "coordinator",
        channel: "main",
        tag: "brief",
        text: "@codex-res round 2",
      });
      await waitUntil(() => isTurnSettled(2));
      await engine.postMessage({
        swarm_id: swarm.id,
        sender: "coordinator",
        channel: "main",
        tag: "brief",
        text: "@codex-res round 3",
      });
      await waitUntil(() => isTurnSettled(3));

      const recorded = JSON.parse(fs.readFileSync(stateFile, "utf8")) as { calls: string[][] };
      assert.equal(recorded.calls.length, 3);
      assert.equal(recorded.calls[1]![0], "exec");
      assert.equal(recorded.calls[1]![1], "resume");
      assert.equal(recorded.calls[1]![2], "eng-codex-thread-1");
      assert.equal(recorded.calls[2]![0], "exec");
      assert.equal(recorded.calls[2]![1], "resume");
      assert.equal(recorded.calls[2]![2], "eng-codex-thread-1");

      const turns = db
        .listWorkerTurns(swarm.id, "codex-res")
        .sort((a, b) => (a.trigger_seq ?? 0) - (b.trigger_seq ?? 0));
      assert.equal(turns.length, 3);
      assert.equal(turns[0]!.session_id_used, null);
      assert.equal(turns[1]!.session_id_used, "eng-codex-thread-1");
      assert.equal(turns[2]!.session_id_used, "eng-codex-thread-1");
      for (const t of turns) {
        assert.equal(t.session_id_returned, "eng-codex-thread-1");
      }

      const expectedDeltas = [
        { input: 1000, cache_read: 400, output: 80, total: 1080, mode: "cumulative_initial" },
        { input: 1600, cache_read: 1000, output: 120, total: 1720, mode: "cumulative_delta" },
        { input: 1400, cache_read: 1100, output: 150, total: 1550, mode: "cumulative_delta" },
      ];
      turns.forEach((turn, idx) => {
        const exp = expectedDeltas[idx]!;
        const ledger = db.listUsageForTurn(turn.id)!;
        assert.equal(ledger.input_tokens, exp.input);
        assert.equal(ledger.cache_read_tokens, exp.cache_read);
        assert.equal(ledger.output_tokens, exp.output);
        assert.equal(ledger.total_tokens, exp.total);
        assert.equal(ledger.accounting_mode, exp.mode);

        assert.equal(db.listTurnUsageSnapshots(turn.id).length, 1);

        const usageEvents = db.listTurnEvents(turn.id).filter((e) => e.kind === "usage");
        assert.equal(usageEvents.length, 2);
        const rawMeta = JSON.parse(usageEvents[0]!.meta_json!) as Record<string, unknown>;
        assert.equal(rawMeta.diagnostic, true);
        assert.equal(rawMeta.raw_vendor_frame, true);

        const settledEv = usageEvents[1]!;
        assert.equal(settledEv.title, "Settled Usage");
        const settledMeta = JSON.parse(settledEv.meta_json!) as Record<string, unknown>;
        assert.equal(settledMeta.settled, true);
        assert.equal(settledMeta.final, true);
        assert.equal(settledMeta.diagnostic, false);
        assert.equal(settledMeta.input_tokens, ledger.input_tokens);
        assert.equal(settledMeta.cache_read_tokens, ledger.cache_read_tokens);
        assert.equal(settledMeta.output_tokens, ledger.output_tokens);
        assert.equal(settledMeta.total_tokens, ledger.total_tokens);
      });

      const agg = db.aggregateUsage(swarm.id, "all")[0]!;
      assert.equal(agg.turns, 3);
      assert.equal(agg.input_tokens, 4000);
      assert.equal(agg.cache_read_tokens, 2500);
      assert.equal(agg.output_tokens, 350);
      assert.equal(agg.total_tokens, 4350);
    } finally {
      await engine.shutdown();
      db.close();
    }
  });
});
