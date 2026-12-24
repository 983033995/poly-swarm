import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

describe("task timing report CLI", () => {
  it("separates applied verifier decisions, worker time, wall clock, and observed fault gap", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "poly-swarm-timing-"));
    const dbPath = path.join(dir, "fixture.db");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE swarms (id TEXT PRIMARY KEY,title TEXT,status TEXT,created_at INTEGER,updated_at INTEGER);
        CREATE TABLE workers (id TEXT PRIMARY KEY,swarm_id TEXT,name TEXT,role TEXT,review_of TEXT,company_id TEXT,agy_account_id TEXT);
        CREATE TABLE board_messages (seq INTEGER PRIMARY KEY,swarm_id TEXT,sender TEXT,tag TEXT,text TEXT,turn_id TEXT,created_at INTEGER);
        CREATE TABLE dispatch_edges (id INTEGER PRIMARY KEY,swarm_id TEXT,from_node TEXT,to_node TEXT,kind TEXT,seq INTEGER,created_at INTEGER);
        CREATE TABLE turns (id TEXT PRIMARY KEY,swarm_id TEXT,worker_name TEXT,backend TEXT,mode TEXT,status TEXT,error_kind TEXT,started_at INTEGER,ended_at INTEGER,duration_ms INTEGER,company_id TEXT,actual_model TEXT);
        CREATE TABLE worker_deliverables (id TEXT PRIMARY KEY,swarm_id TEXT,worker_id TEXT,revision_no INTEGER,origin TEXT);
        CREATE TABLE worker_delivery_reviews (id TEXT PRIMARY KEY,swarm_id TEXT,deliverable_id TEXT,reviewed_oid TEXT,review_epoch INTEGER,decision TEXT,reviewer_worker_id TEXT,turn_id TEXT,board_seq INTEGER,applied_to_state INTEGER,verification_json TEXT,created_at INTEGER);
      `);
      db.prepare("INSERT INTO swarms VALUES(?,?,?,?,?)").run("sw-test", "fixture", "completed", 1_000, 210_000);
      db.prepare("INSERT INTO workers VALUES(?,?,?,?,?,?,?)").run("author-id", "sw-test", "author", "developer", null, "company-1", null);
      db.prepare("INSERT INTO workers VALUES(?,?,?,?,?,?,?)").run("reviewer-id", "sw-test", "verifier", "verifier", "author", "company-reviewer", null);
      db.prepare("INSERT INTO workers VALUES(?,?,?,?,?,?,?)").run("author-id-2", "sw-test", "author2", "developer", null, "company-2", null);
      db.prepare("INSERT INTO workers VALUES(?,?,?,?,?,?,?)").run("reviewer-id-2", "sw-test", "verifier2", "verifier", "author2", "company-2", null);
      const insertMessage = db.prepare("INSERT INTO board_messages VALUES(?,?,?,?,?,?,?)");
      insertMessage.run(1, "sw-test", "coordinator", "brief", "brief", null, 1_000);
      insertMessage.run(2, "sw-test", "author", "done", "submitted", "author-1", 55_000);
      insertMessage.run(3, "sw-test", "verifier", "review_fail", `@coordinator [review_fail] commit: ${"a".repeat(40)}\nFinding-ID: INT-7\n\`\`\`\`md\n\`\`\`\nFinding-ID: NESTED-FALSE-3\n\`\`\`\n\`\`\`\`\n~~~\nFinding-ID: FALSE-3\n~~~\n> Finding-ID: QUOTE-4\n  Finding-ID: INDENT-4`, "review-1", 110_000);
      insertMessage.run(4, "sw-test", "author", "done", "resubmitted", "author-2", 145_000);
      insertMessage.run(5, "sw-test", "verifier", "review_fail", `@coordinator: [review_fail] commit: ${"b".repeat(40)}\nFinding-ID: INT-7`, "review-2", 180_000);
      insertMessage.run(6, "sw-test", "verifier", "review_pass", `@coordinator [review_pass] commit: ${"c".repeat(40)}`, "review-3", 200_000);
      insertMessage.run(7, "sw-test", "coordinator", "review_fail", "manual marker, no applied ledger row", null, 205_000);
      insertMessage.run(8, "sw-test", "verifier", "update", `Narration before the verdict. [review_pass] commit: ${"c".repeat(40)}`, "format-attempt", 210_000);
      insertMessage.run(9, "sw-test", "coordinator", "brief", "second author task", null, 220_000);
      insertMessage.run(10, "sw-test", "verifier2", "review_fail", `[review_fail] commit: ${"d".repeat(40)}\nFinding-ID: INT-7`, "review-author2", 230_000);
      insertMessage.run(11, "sw-test", "verifier", "review_pass", `@coordinator [review_pass] commit: ${"c".repeat(40)}`, "format-resend", 260_000);
      insertMessage.run(12, "sw-test", "verifier", "review_pass", `@coordinator [review_pass] commit: ${"e".repeat(40)}`, "historical-review", 265_000);
      // The coordinator's brief precedes the first turn, but the graph edge can be written after it.
      db.prepare("INSERT INTO dispatch_edges VALUES(?,?,?,?,?,?,?)").run(1, "sw-test", "coordinator", "author", "dispatch", 1, 2_001);
      db.prepare("INSERT INTO dispatch_edges VALUES(?,?,?,?,?,?,?)").run(2, "sw-test", "coordinator", "author2", "dispatch", 9, 220_000);
      db.prepare("INSERT INTO worker_deliverables VALUES(?,?,?,?,?)").run("delivery-1", "sw-test", "author-id", 1, "live");
      db.prepare("INSERT INTO worker_deliverables VALUES(?,?,?,?,?)").run("delivery-2", "sw-test", "author-id", 2, "live");
      db.prepare("INSERT INTO worker_deliverables VALUES(?,?,?,?,?)").run("delivery-3", "sw-test", "author-id", 3, "live");
      db.prepare("INSERT INTO worker_deliverables VALUES(?,?,?,?,?)").run("delivery-4", "sw-test", "author-id-2", 1, "live");

      const insertTurn = db.prepare("INSERT INTO turns VALUES(?,?,?,?,?,?,?,?,?,?,?,?)");
      insertTurn.run("author-1", "sw-test", "author", "codex", "write", "completed", "none", 2_000, 52_000, 50_000, "company-1", "gpt-test");
      insertTurn.run("review-1", "sw-test", "verifier", "codex", "readonly", "completed", "none", 60_000, 110_000, 50_000, "company-reviewer", "gpt-test");
      insertTurn.run("author-2", "sw-test", "author", "codex", "write", "completed", "none", 115_000, 145_000, 30_000, "company-1", "gpt-test");
      insertTurn.run("review-2", "sw-test", "verifier", "codex", "readonly", "completed", "none", 150_000, 180_000, 30_000, "company-reviewer", "gpt-test");
      insertTurn.run("review-3", "sw-test", "verifier", "codex", "readonly", "completed", "none", 190_000, 200_000, 10_000, "company-reviewer", "gpt-test");
      insertTurn.run("format-attempt", "sw-test", "verifier", "codex", "readonly", "completed", "none", 206_000, 210_000, 4_000, "company-reviewer", "gpt-test");
      insertTurn.run("format-resend", "sw-test", "verifier", "codex", "readonly", "completed", "none", 250_000, 260_000, 10_000, "company-reviewer", "gpt-test");
      insertTurn.run("historical-review", "sw-test", "verifier", "codex", "readonly", "completed", "none", 261_000, 265_000, 4_000, "company-reviewer", "gpt-test");
      insertTurn.run("review-author2", "sw-test", "verifier2", "codex", "readonly", "completed", "none", 221_000, 230_000, 9_000, "company-2", "gpt-test");
      insertTurn.run("quota-1", "sw-test", "author", "codex", "write", "failed", "quota_exhausted", 240_000, 245_000, 5_000, "company-1", "gpt-test");
      insertTurn.run("success-after-quota", "sw-test", "author", "codex", "write", "completed", "none", 845_000, 865_000, 20_000, "company-1", "gpt-test");
      const insertReview = db.prepare("INSERT INTO worker_delivery_reviews VALUES(?,?,?,?,?,?,?,?,?,?,?,?)");
      insertReview.run("r1", "sw-test", "delivery-1", "a".repeat(40), 1, "fail", "reviewer-id", "review-1", 3, 1, null, 110_000);
      insertReview.run("r2", "sw-test", "delivery-2", "b".repeat(40), 1, "fail", "reviewer-id", "review-2", 5, 1, null, 180_000);
      insertReview.run("r3", "sw-test", "delivery-3", "c".repeat(40), 1, "pass", "reviewer-id", "review-3", 6, 1, null, 200_000);
      insertReview.run("r4", "sw-test", "delivery-3", "c".repeat(40), 1, "pass", "reviewer-id", "format-resend", 11, 1, null, 260_000);
      insertReview.run("r5", "sw-test", "delivery-4", "d".repeat(40), 1, "fail", "reviewer-id-2", "review-author2", 10, 1, null, 230_000);
    } finally {
      db.close();
    }

    try {
      const result = spawnSync(process.execPath, [
        path.join(process.cwd(), "scripts", "task-timing-report.mjs"), "--db", dbPath, "--json",
      ], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      const task = report.tasks[0];
      assert.equal(report.formal_applied_review_fails, 3);
      assert.equal(report.formal_applied_review_passes, 2);
      assert.equal(task.wall_clock_ms, 264_000);
      assert.equal(task.turn_execution_ms_sum, 202_000);
      assert.equal(task.turn_execution_ms_union, 202_000);
      assert.equal(task.non_execution_wall_clock_ms, 62_000);
      assert.equal(task.review_turn_execution_ms_sum, 117_000);
      assert.deepEqual(task.explicit_finding_ids_on_failures, ["INT-7"]);
      assert.deepEqual(task.repeated_finding_ids_across_distinct_shas, [
        { author_id: "author-id", author: "author", finding_id: "INT-7", distinct_sha_count: 2 },
      ]);
      assert.equal(task.historical_or_unlinked_review_markers, 1);
      assert.equal(task.historically_evidenced_readonly_verifier_markers, 1);
      assert.equal(task.same_sha_review_verdict_resends, 1);
      assert.equal(task.same_sha_review_verdict_resend_gaps_ms[0], 50_000);
      assert.equal(task.unapplied_verdict_candidates, 1);
      assert.equal(task.unapplied_review_fail_candidates, 0);
      assert.equal(report.fault_to_next_successful_turn.sample_count, 1);
      assert.equal(report.fault_to_next_successful_turn.samples[0].gap_ms, 600_000);
      assert.equal(report.fault_to_next_successful_turn.samples[0].identity_basis, "company_id");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts workflow turns before their dispatch edge without inventing a closure", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "poly-timing-workflow-"));
    const dbPath = path.join(dir, "fixture.db");
    try {
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(`
          CREATE TABLE swarms (id TEXT,title TEXT,status TEXT,created_at INTEGER,updated_at INTEGER);
          CREATE TABLE workers (id TEXT,swarm_id TEXT,name TEXT,role TEXT,review_of TEXT);
          CREATE TABLE board_messages (seq INTEGER,swarm_id TEXT,sender TEXT,tag TEXT,text TEXT,turn_id TEXT,created_at INTEGER);
          CREATE TABLE dispatch_edges (swarm_id TEXT,from_node TEXT,to_node TEXT,kind TEXT,seq INTEGER,turn_id TEXT,created_at INTEGER);
          CREATE TABLE turns (id TEXT,swarm_id TEXT,worker_name TEXT,backend TEXT,mode TEXT,status TEXT,error_kind TEXT,started_at INTEGER,ended_at INTEGER,duration_ms INTEGER);
          INSERT INTO swarms VALUES ('wf','fixture','active',90,95);
          INSERT INTO dispatch_edges VALUES ('wf','coordinator','wf:a','dispatch',NULL,'a',101);
          INSERT INTO turns VALUES ('early','wf','wf:a','agy','readonly','completed','none',96,99,3),
            ('a','wf','wf:a','agy','readonly','completed','none',100,140,40),
            ('b','wf','wf:b','agy','readonly','failed','unknown',150,170,20);
        `);
      } finally { db.close(); }
      const result = spawnSync(process.execPath, [path.join(process.cwd(), "scripts", "task-timing-report.mjs"), "--db", dbPath, "--json"], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      const task = JSON.parse(result.stdout).tasks[0];
      assert.equal(task.start_at, 100);
      assert.equal(task.turn_count, 2);
      assert.equal(task.turn_execution_ms_union, 60);
      assert.equal(task.end_at, null);
      assert.equal(task.wall_clock_ms, null);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("opens the database read-only", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "poly-swarm-timing-readonly-"));
    const dbPath = path.join(dir, "fixture.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE swarms (id TEXT PRIMARY KEY,title TEXT,status TEXT,created_at INTEGER,updated_at INTEGER);
      CREATE TABLE workers (id TEXT PRIMARY KEY,swarm_id TEXT,name TEXT,role TEXT,review_of TEXT);
      CREATE TABLE board_messages (seq INTEGER PRIMARY KEY,swarm_id TEXT,sender TEXT,tag TEXT,text TEXT,turn_id TEXT,created_at INTEGER);
      CREATE TABLE dispatch_edges (id INTEGER PRIMARY KEY,swarm_id TEXT,from_node TEXT,to_node TEXT,kind TEXT,seq INTEGER,created_at INTEGER);
      CREATE TABLE turns (id TEXT PRIMARY KEY,swarm_id TEXT,worker_name TEXT,backend TEXT,mode TEXT,status TEXT,error_kind TEXT,started_at INTEGER,ended_at INTEGER,duration_ms INTEGER);
    `);
    db.prepare("INSERT INTO swarms VALUES(?,?,?,?,?)").run("open-task", "open", "active", 1, 50);
    db.prepare("INSERT INTO workers VALUES(?,?,?,?,?)").run("author-id", "open-task", "author", "developer", null);
    db.prepare("INSERT INTO board_messages VALUES(?,?,?,?,?,?,?)").run(1, "open-task", "coordinator", "brief", "brief", null, 10);
    db.prepare("INSERT INTO board_messages VALUES(?,?,?,?,?,?,?)").run(2, "open-task", "author", "done", "worker finished", "turn-1", 20);
    db.prepare("INSERT INTO dispatch_edges VALUES(?,?,?,?,?,?,?)").run(1, "open-task", "coordinator", "author", "dispatch", 1, 10);
    db.close();
    try {
      const result = spawnSync(process.execPath, [path.join(process.cwd(), "scripts", "task-timing-report.mjs"), "--db", dbPath, "--json"], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.open_task_count, 1);
      assert.equal(report.tasks[0].end_at, null);
      assert.equal(report.tasks[0].wall_clock_ms, null);
      const reopened = new DatabaseSync(dbPath, { readOnly: true });
      assert.equal(reopened.prepare("SELECT count(*) AS n FROM swarms").get()?.n, 1);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
