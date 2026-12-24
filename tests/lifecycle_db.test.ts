import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { inferMessageTag, parseMessageSignals, PolySwarmDB } from "../src/core/db.js";

const tmpDirs: string[] = [];

function makeDb(): PolySwarmDB {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-swarm-lifecycle-"));
  tmpDirs.push(dir);
  return new PolySwarmDB(dir);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Lifecycle DB ledger & migrations", () => {
  it("migrates swarms columns, lifecycle and native execution tables idempotently from legacy DBs", () => {
    const db = makeDb();
    const { dbPath } = db;
    const swarm = db.createSwarm({ title: "Legacy Swarm", repo_root: "/tmp/repo-mig", base_branch: "main" });
    assert.equal(swarm.closing_state, "open");
    assert.equal(swarm.gc_status, "none");
    assert.equal(swarm.gc_pending_json, null);
    assert.equal(swarm.run_generation, 1);
    db.close();

    const raw = new DatabaseSync(dbPath);
    try {
      // Reconstruct a pre-lifecycle database: native triggers reference the
      // generation column and did not exist before that column was introduced.
      raw.exec(`
        DROP TRIGGER IF EXISTS native_end_wave;
        DROP TRIGGER IF EXISTS native_change_binding;
        DROP TRIGGER IF EXISTS native_change_team_wave;
        DROP TRIGGER IF EXISTS native_reservation_guard;
        DROP TABLE IF EXISTS native_reply_capture;
        DROP TABLE IF EXISTS native_messages;
        DROP TABLE IF EXISTS native_controls;
        DROP TABLE IF EXISTS native_events;
        DROP TABLE IF EXISTS native_executions;
        DROP TABLE IF EXISTS native_reservations;
        DROP TABLE IF EXISTS native_bindings;
        DROP INDEX IF EXISTS idx_delivery_reviews_lookup;
        DROP INDEX IF EXISTS idx_worker_assignments_swarm;
        DROP INDEX IF EXISTS idx_worker_merges_swarm;
        DROP INDEX IF EXISTS idx_worker_deliverables_open;
        DROP INDEX IF EXISTS idx_worker_deliverables_swarm;
        DROP INDEX IF EXISTS idx_seat_lifecycle_swarm;
        DROP TABLE IF EXISTS worker_delivery_reviews;
        DROP TABLE IF EXISTS worker_assignments;
        DROP TABLE IF EXISTS worker_merges;
        DROP TABLE IF EXISTS worker_deliverables;
        DROP TABLE IF EXISTS worker_seat_lifecycle;
        ALTER TABLE swarms DROP COLUMN closing_state;
        ALTER TABLE swarms DROP COLUMN gc_status;
        ALTER TABLE swarms DROP COLUMN gc_pending_json;
        ALTER TABLE swarms DROP COLUMN run_generation;
      `);
    } finally {
      raw.close();
    }

    const dir = path.dirname(dbPath);
    const migrated = new PolySwarmDB(dir);
    try {
      const s = migrated.getSwarm(swarm.id)!;
      assert.equal(s.closing_state, "open");
      assert.equal(s.gc_status, "none");
      assert.equal(s.gc_pending_json, null);
      assert.equal(s.run_generation, 1);

      const tables = migrated.db
        .prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'`)
        .all()
        .map((r) => String((r as { name: string }).name));
      for (const tbl of [
        "worker_seat_lifecycle",
        "worker_deliverables",
        "worker_merges",
        "worker_assignments",
        "worker_delivery_reviews",
        "native_bindings", "native_reservations", "native_executions", "native_events", "native_controls", "native_messages", "native_reply_capture",
      ]) {
        assert.ok(tables.includes(tbl), `missing table ${tbl}`);
      }
    } finally {
      migrated.close();
    }

    const reopened = new PolySwarmDB(dir);
    try {
      assert.equal(reopened.getSwarm(swarm.id)?.run_generation, 1);
      const triggers = reopened.db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger'").all().map((row) => row.name);
      for (const trigger of ["native_end_wave", "native_change_binding", "native_change_team_wave", "native_reservation_guard"]) {
        assert.ok(triggers.includes(trigger), `missing native trigger ${trigger}`);
      }
    } finally {
      reopened.close();
    }
  });

  it("recognizes [merged] tags without breaking existing parseMessageSignals/inferMessageTag behavior", () => {
    assert.equal(inferMessageTag("[merged] @dev branch merged"), "merged");
    assert.equal(inferMessageTag("@coordinator [merged] ok"), "merged");
    assert.equal(inferMessageTag("```md\n[merged] inside code\n```\nplain update"), "update");
    assert.equal(inferMessageTag("@coordinator [review_pass] commit: deadbeef"), "review_pass");
    assert.equal(inferMessageTag("@coordinator [review_fail] needs fix"), "review_fail");
    assert.equal(inferMessageTag("@coordinator [done] finished"), "done");
    assert.equal(inferMessageTag("plain message"), "update");

    const mergedSig = parseMessageSignals("[merged] @dev branch 'poly-swarm/1/dev' merged (abc1234) #9");
    assert.equal(mergedSig.tag, "merged");
    assert.deepEqual(mergedSig.mentions, ["dev"]);
    assert.deepEqual(mergedSig.refs, [9]);

    const plainSig = parseMessageSignals("@alice check #12");
    assert.equal(plainSig.tag, undefined);
    assert.deepEqual(plainSig, {
      mentions: ["alice"],
      channelMentions: [],
      refs: [12],
      hasAll: false,
    });

    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Tag Test", repo_root: "/tmp/repo-tag" });
      const m = db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "coordinator",
        text: "[merged] @dev done",
      }).message;
      assert.equal(m.tag, "merged");
      assert.equal(db.listBlackboardMessages(swarm.id).some((item) => item.seq === m.seq && item.tag === "merged"), true);
    } finally {
      db.close();
    }
  });

  it("enforces partial unique index idx_worker_deliverables_open while allowing multiple closed revisions", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Partial Index", repo_root: "/tmp/repo-idx" });
      const dev = db.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        capability: "author",
        backend: "codex",
        workspace_mode: "share",
        workspace_path: "/tmp/repo-idx/.wt/dev",
        worktree_branch: "poly-swarm/1/dev",
      });

      const d1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: "1111111" });
      const now = Date.now();
      assert.throws(() => {
        db.db
          .prepare(
            `INSERT INTO worker_deliverables (
               id, swarm_id, worker_id, revision_no, state, created_at, updated_at
             ) VALUES ('dup-open', ?, ?, 2, 'draft', ?, ?)`,
          )
          .run(swarm.id, dev.id, now, now);
      }, /UNIQUE constraint failed/);

      // Closing d1 as merged allows opening a new revision, and multiple closed revisions coexist
      db.recordDeliverableMerge({
        worker_id: dev.id,
        deliverable_id: d1.id,
        repo_key: "/tmp/repo-idx",
        target_ref: "refs/heads/main",
        source_oid: "1111111",
        target_before_oid: "0000000",
        merge_oid: "aaaaaaa",
        parent1_oid: "0000000",
        parent2_oid: "1111111",
      });
      const d2 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: "2222222" });
      db.disposeOpenDeliverable({ worker_id: dev.id, state: "discarded", reason: "abandoned" });
      const d3 = db.ensureDraftDeliverable({ worker_id: dev.id, start_oid: "1111111" });

      const all = db.listWorkerDeliverables(dev.id);
      assert.deepEqual(
        all.map((d) => [d.revision_no, d.state]),
        [
          [1, "merged"],
          [2, "discarded"],
          [3, "draft"],
        ],
      );
      assert.equal(db.getOpenDeliverable(dev.id)?.id, d3.id);
      assert.notEqual(d2.id, d3.id);
    } finally {
      db.close();
    }
  });

  it("handles C1 merged -> dirty draft -> revert back to C1 merged without losing merge receipt", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Revert Draft", repo_root: "/tmp/repo-rev", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        capability: "author",
        backend: "codex",
        workspace_mode: "share",
        workspace_path: "/tmp/repo-rev/.wt/dev",
        worktree_branch: "poly-swarm/1/dev",
      });
      const rev = db.addWorker({
        swarm_id: swarm.id,
        name: "rev",
        role: "verifier",
        capability: "verifier",
        backend: "grok",
        workspace_mode: "inherit",
        workspace_path: "/tmp/repo-rev",
        review_of: "dev",
      });

      const c1 = "c1".repeat(20);
      const p1 = "b0".repeat(20);
      const m1 = "a1".repeat(20);

      const rev1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, target_ref: "refs/heads/main", submit_seq: 10 });
      const r1 = db.recordDeliveryReview({
        deliverable_id: rev1.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev.id,
        board_seq: 11,
      });
      assert.equal(r1.deliverable.state, "approved");

      db.recordDeliverableMerge({
        worker_id: dev.id,
        deliverable_id: rev1.id,
        repo_key: "/tmp/repo-rev",
        target_ref: "refs/heads/main",
        source_oid: c1,
        target_before_oid: p1,
        merge_oid: m1,
        parent1_oid: p1,
        parent2_oid: c1,
        review_id: r1.review.id,
        board_seq: 12,
      });

      // Dirty worktree after merge opens rev 2 draft
      const draft1 = db.ensureDraftDeliverable({ worker_id: dev.id, start_oid: c1, source_oid: c1 });
      assert.equal(draft1.revision_no, 2);
      assert.equal(draft1.state, "draft");
      // Repeated ensureDraftDeliverable reuses same draft
      const draftAgain = db.ensureDraftDeliverable({
        worker_id: dev.id,
        expected_open_id: draft1.id,
        expected_state: "draft",
      });
      assert.equal(draftAgain.id, draft1.id);

      // CAS conflict check
      assert.throws(() => {
        db.ensureDraftDeliverable({ worker_id: dev.id, expected_state: "submitted" });
      }, /CAS conflict/);

      // Cannot revert if current OID differs from merged C1
      assert.throws(() => {
        db.closeEmptyDraftToMerged({ worker_id: dev.id, current_oid: "c9".repeat(20) });
      }, /does not match latest merged OID/);

      // Reverting back to C1 discards empty draft and restores effective state to C1 merged
      const reverted = db.closeEmptyDraftToMerged({ worker_id: dev.id, current_oid: c1 });
      assert.equal(reverted.closedDraft?.id, draft1.id);
      assert.equal(reverted.closedDraft?.state, "discarded");
      assert.equal(reverted.mergedDeliverable?.id, rev1.id);
      assert.equal(reverted.mergedDeliverable?.state, "merged");
      assert.equal(db.getOpenDeliverable(dev.id), null);
      assert.equal(db.getLatestMergedDeliverable(dev.id)?.id, rev1.id);
      assert.equal(db.listWorkerMergeReceipts(dev.id).length, 1);
      assert.equal(db.listWorkerMergeReceipts(dev.id)[0]?.review_seq, 11);
    } finally {
      db.close();
    }
  });

  it("supports C1 merged -> C2 submitted -> review fail -> C3 submitted -> review pass -> C3 merged", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Multi Revision", repo_root: "/tmp/repo-multi", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        capability: "author",
        backend: "codex",
        workspace_mode: "share",
        workspace_path: "/tmp/repo-multi/.wt/dev",
        worktree_branch: "poly-swarm/1/dev",
      });
      const rev = db.addWorker({
        swarm_id: swarm.id,
        name: "rev",
        role: "verifier",
        capability: "verifier",
        backend: "grok",
        workspace_mode: "inherit",
        workspace_path: "/tmp/repo-multi",
        review_of: "dev",
      });

      const c1 = "1a".repeat(20);
      const c2 = "2b".repeat(20);
      const c3 = "3c".repeat(20);
      const p1 = "0a".repeat(20);
      const p3 = "0c".repeat(20);
      const m1 = "f1".repeat(20);
      const m3 = "f3".repeat(20);

      // C1 merged
      const d1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: 1 });
      const pass1 = db.recordDeliveryReview({
        deliverable_id: d1.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev.id,
        board_seq: 2,
      });
      db.recordDeliverableMerge({
        worker_id: dev.id,
        deliverable_id: d1.id,
        repo_key: "/tmp/repo-multi",
        target_ref: "refs/heads/main",
        source_oid: c1,
        target_before_oid: p1,
        merge_oid: m1,
        parent1_oid: p1,
        parent2_oid: c1,
        review_id: pass1.review.id,
        board_seq: 3,
      });

      // C2 submitted -> review fail
      const d2 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c2, start_oid: c1, submit_seq: 4 });
      assert.equal(d2.revision_no, 2);
      assert.equal(d2.state, "submitted");
      // ensureDraftDeliverable preserves open non-draft by default and rejects on explicit onConflict: "reject"
      assert.equal(db.ensureDraftDeliverable({ worker_id: dev.id }).id, d2.id);
      assert.throws(() => {
        db.ensureDraftDeliverable({ worker_id: dev.id, onConflict: "reject" });
      }, /Cannot open draft deliverable/);

      const fail2 = db.recordDeliveryReview({
        deliverable_id: d2.id,
        reviewed_oid: c2,
        review_epoch: 1,
        decision: "fail",
        reviewer_worker_id: rev.id,
        board_seq: 5,
      });
      assert.equal(fail2.appliedToDeliverableState, true);
      assert.equal(fail2.deliverable.state, "changes_requested");

      // C3 submitted -> supersedes C2, NEVER touches C1 merged!
      const d3 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c3, submit_seq: 6 });
      assert.equal(d3.revision_no, 3);
      assert.equal(d3.state, "submitted");
      assert.equal(db.listWorkerDeliverables(dev.id).find((d) => d.id === d1.id)?.state, "merged");
      assert.equal(db.listWorkerDeliverables(dev.id).find((d) => d.id === d2.id)?.state, "superseded");

      // C3 review pass -> merge
      const pass3 = db.recordDeliveryReview({
        deliverable_id: d3.id,
        reviewed_oid: c3,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev.id,
        board_seq: 7,
      });
      assert.equal(pass3.deliverable.state, "approved");

      const merge3 = db.recordDeliverableMerge({
        worker_id: dev.id,
        deliverable_id: d3.id,
        repo_key: "/tmp/repo-multi",
        target_ref: "refs/heads/main",
        source_oid: c3,
        target_before_oid: p3,
        merge_oid: m3,
        parent1_oid: p3,
        parent2_oid: c3,
        review_id: pass3.review.id,
        board_seq: 8,
      });
      assert.equal(merge3.created, true);
      assert.equal(merge3.deliverable.state, "merged");

      // Idempotent re-record returns created: false
      const merge3Again = db.recordDeliverableMerge({
        worker_id: dev.id,
        deliverable_id: d3.id,
        repo_key: "/tmp/repo-multi",
        target_ref: "refs/heads/main",
        source_oid: c3,
        target_before_oid: p3,
        merge_oid: m3,
        parent1_oid: p3,
        parent2_oid: c3,
        review_id: pass3.review.id,
        board_seq: 8,
      });
      assert.equal(merge3Again.created, false);

      // disposeOpenDeliverable returns null when nothing is open and never touches C1 or C3 merged
      assert.equal(db.disposeOpenDeliverable({ worker_id: dev.id, state: "discarded" }), null);

      const receipts = db.listSwarmMergeReceipts(swarm.id);
      assert.equal(receipts.length, 2);
      assert.equal(receipts[0]?.worker_name, "dev");
      assert.equal(receipts[0]?.revision_no, 1);
      assert.equal(receipts[0]?.merge_oid, m1);
      assert.equal(receipts[1]?.revision_no, 3);
      assert.equal(receipts[1]?.merge_oid, m3);
    } finally {
      db.close();
    }
  });

  it("isolates late reviews on old revisions without polluting newer revisions and validates merge parents", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Late Review", repo_root: "/tmp/repo-late", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        capability: "author",
        backend: "codex",
        workspace_mode: "share",
        workspace_path: "/tmp/repo-late/.wt/dev",
        worktree_branch: "poly-swarm/1/dev",
      });
      const rev = db.addWorker({
        swarm_id: swarm.id,
        name: "rev",
        role: "verifier",
        capability: "verifier",
        backend: "grok",
        workspace_mode: "inherit",
        workspace_path: "/tmp/repo-late",
        review_of: "dev",
      });

      const c1 = "a1".repeat(20);
      const c2 = "b2".repeat(20);
      const d1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: 1 });
      const d2 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c2, submit_seq: 2 });

      // Late review for superseded d1 (matching d1's reviewed_oid & review_epoch)
      const late = db.recordDeliveryReview({
        deliverable_id: d1.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "fail",
        reviewer_worker_id: rev.id,
        board_seq: 3,
      });
      assert.equal(late.appliedToDeliverableState, false);
      assert.equal(late.deliverable.state, "superseded");
      assert.equal(db.getOpenDeliverable(dev.id)?.id, d2.id);
      assert.equal(db.getOpenDeliverable(dev.id)?.state, "submitted");
      assert.equal(db.listDeliverableReviews(d1.id).length, 1);
      assert.equal(db.listDeliverableReviews(d2.id).length, 0);

      // Mismatched OID / epoch / self-review rejected
      assert.throws(() => {
        db.recordDeliveryReview({
          deliverable_id: d2.id,
          reviewed_oid: c1,
          review_epoch: 1,
          decision: "pass",
          reviewer_worker_id: rev.id,
          board_seq: 4,
        });
      }, /does not match deliverable/);

      assert.throws(() => {
        db.recordDeliveryReview({
          deliverable_id: d2.id,
          reviewed_oid: c2,
          review_epoch: 2,
          decision: "pass",
          reviewer_worker_id: rev.id,
          board_seq: 5,
        });
      }, /Review epoch 2 does not match/);

      assert.throws(() => {
        db.recordDeliveryReview({
          deliverable_id: d2.id,
          reviewed_oid: c2,
          review_epoch: 1,
          decision: "pass",
          reviewer_worker_id: dev.id,
          board_seq: 6,
        });
      }, /cannot review their own deliverable/);

      // Merge parent invariant validation
      assert.throws(() => {
        db.recordDeliverableMerge({
          worker_id: dev.id,
          deliverable_id: d2.id,
          repo_key: "/tmp/repo-late",
          target_ref: "refs/heads/main",
          source_oid: c2,
          target_before_oid: "00".repeat(20),
          merge_oid: "ff".repeat(20),
          parent1_oid: "11".repeat(20),
          parent2_oid: c2,
        });
      }, /parent1_oid.*does not match target_before_oid/);

      assert.throws(() => {
        db.recordDeliverableMerge({
          worker_id: dev.id,
          deliverable_id: d2.id,
          repo_key: "/tmp/repo-late",
          target_ref: "refs/heads/main",
          source_oid: c2,
          target_before_oid: "00".repeat(20),
          merge_oid: "ff".repeat(20),
          parent1_oid: "00".repeat(20),
          parent2_oid: c1,
        });
      }, /parent2_oid.*does not match source_oid/);
    } finally {
      db.close();
    }
  });

  it("rejects self-reference, cross-swarm replacement, and replacement cycles in worker_seat_lifecycle", () => {
    const db = makeDb();
    try {
      const s1 = db.createSwarm({ title: "S1", repo_root: "/tmp/r1" });
      const s2 = db.createSwarm({ title: "S2", repo_root: "/tmp/r2" });
      const a = db.addWorker({
        swarm_id: s1.id, name: "a", role: "author", capability: "author", backend: "codex",
        workspace_mode: "inherit", workspace_path: "/tmp/r1",
      });
      const b = db.addWorker({
        swarm_id: s1.id, name: "b", role: "author", capability: "author", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/r1",
      });
      const c = db.addWorker({
        swarm_id: s1.id, name: "c", role: "author", capability: "author", backend: "cursor",
        workspace_mode: "inherit", workspace_path: "/tmp/r1",
      });
      const other = db.addWorker({
        swarm_id: s2.id, name: "other", role: "author", capability: "author", backend: "codex",
        workspace_mode: "inherit", workspace_path: "/tmp/r2",
      });

      assert.throws(() => {
        db.setSeatLifecycle({ worker_id: a.id, seat_state: "superseded", replaced_by_worker_id: a.id });
      }, /cannot replace worker.*with itself/);

      assert.throws(() => {
        db.setSeatLifecycle({ worker_id: a.id, seat_state: "superseded", replaced_by_worker_id: other.id });
      }, /does not belong to swarm/);

      db.setSeatLifecycle({ worker_id: a.id, seat_state: "superseded", replaced_by_worker_id: b.id, required_result: true });
      // 2-node cycle B -> A rejected
      assert.throws(() => {
        db.setSeatLifecycle({ worker_id: b.id, seat_state: "superseded", replaced_by_worker_id: a.id });
      }, /cycle detected/);

      db.setSeatLifecycle({ worker_id: b.id, seat_state: "superseded", replaced_by_worker_id: c.id });
      // 3-node cycle C -> A rejected
      assert.throws(() => {
        db.setSeatLifecycle({ worker_id: c.id, seat_state: "superseded", replaced_by_worker_id: a.id });
      }, /cycle detected/);

      assert.equal(db.listSwarmSeatLifecycles(s1.id).length, 2);
      assert.equal(db.getSeatLifecycle(a.id)?.required_result, 1);
    } finally {
      db.close();
    }
  });

  it("tracks worker assignments and swarm closing/GC/generation states safely", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Assignments", repo_root: "/tmp/r-asg" });
      const res = db.addWorker({
        swarm_id: swarm.id, name: "arch", role: "researcher", capability: "research", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/r-asg",
      });

      const a1 = db.openWorkerAssignment({ worker_id: res.id, generation: 1, trigger_seq: 10 });
      assert.equal(a1.state, "active");
      const a2 = db.openWorkerAssignment({ worker_id: res.id, generation: 2, trigger_seq: 11 });
      assert.equal(a2.state, "active");
      const all = db.listSwarmAssignments(swarm.id);
      assert.equal(all.find((a) => a.id === a1.id)?.state, "superseded");

      // Late completion of superseded a1 must fail
      assert.throws(() => {
        db.completeWorkerAssignment({ assignment_id: a1.id, result_kind: "done", result_seq: 12 });
      }, /Cannot transition assignment/);

      const abortedCount = db.abortOpenAssignments(swarm.id, { result_kind: "cancelled" });
      assert.equal(abortedCount, 1);
      assert.equal(db.listSwarmAssignments(swarm.id, { state: "aborted" }).length, 1);

      const closing = db.setSwarmClosingState(swarm.id, "closing");
      assert.equal(closing.closing_state, "closing");
      const pending = db.setSwarmGcState(swarm.id, "pending_manual", [{ worker_name: "dev", reason: "dirty" }]);
      assert.equal(pending.gc_status, "pending_manual");
      assert.deepEqual(JSON.parse(pending.gc_pending_json!), [{ worker_name: "dev", reason: "dirty" }]);
      const clean = db.setSwarmGcState(swarm.id, "clean");
      assert.equal(clean.gc_status, "clean");
      assert.equal(clean.gc_pending_json, null);
      const gen2 = db.incrementSwarmGeneration(swarm.id);
      assert.equal(gen2.run_generation, 2);
    } finally {
      db.close();
    }
  });

  it("backfills historical merges, reviews, and readonly tasks idempotently without mislabeling old killed workers", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Legacy History", repo_root: "/tmp/repo-hist", base_branch: "main" });
      const dev1 = db.addWorker({
        swarm_id: swarm.id, name: "dev1", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-hist/.wt/dev1", worktree_branch: "poly-swarm/1/dev1",
      });
      const dev2 = db.addWorker({
        swarm_id: swarm.id, name: "dev2", role: "author", capability: "author", backend: "cursor",
        workspace_mode: "share", workspace_path: "/tmp/repo-hist/.wt/dev2", worktree_branch: "poly-swarm/1/dev2",
      });
      const rev = db.addWorker({
        swarm_id: swarm.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-hist", review_of: "dev1",
      });
      const arch = db.addWorker({
        swarm_id: swarm.id, name: "arch", role: "researcher", capability: "research", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-hist",
      });

      const tArch = db.createTurn({
        swarm_id: swarm.id, worker_name: "arch", backend: "grok", mode: "readonly", trigger_seq: 1, prompt_preview: "scan",
      });
      db.completeTurn(tArch.id, { status: "completed", error_kind: "none", duration_ms: 50, tool_calls_count: 1 });
      const mArch = db.postBoardMessage({
        swarm_id: swarm.id, sender: "arch", tag: "done", text: "@coordinator [done] scanned", turn_id: tArch.id,
      }).message;

      // dev1: review_fail on sha1, then review_pass on sha2, then blocked merge, then successful merge
      const sha1 = "1111111111111111111111111111111111111111";
      const sha2 = "2222222222222222222222222222222222222222";
      const tRevFail = db.createTurn({
        swarm_id: swarm.id, worker_name: "rev", backend: "grok", mode: "readonly", trigger_seq: 2, prompt_preview: "r1",
      });
      db.completeTurn(tRevFail.id, { status: "completed", error_kind: "none", duration_ms: 40, tool_calls_count: 1 });
      const mRevFail = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_fail", text: `@dev1 [review_fail] commit: ${sha1}`, turn_id: tRevFail.id,
      }).message;
      db.insertDispatchEdge({
        swarm_id: swarm.id, from_node: "rev", to_node: "dev1", kind: "review_fail", seq: mRevFail.seq, turn_id: tRevFail.id,
      });

      const tRevPass = db.createTurn({
        swarm_id: swarm.id, worker_name: "rev", backend: "grok", mode: "readonly", trigger_seq: 3, prompt_preview: "r2",
      });
      db.completeTurn(tRevPass.id, { status: "completed", error_kind: "none", duration_ms: 40, tool_calls_count: 1 });
      const mRevPass = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_pass", text: `@dev1 @coordinator [review_pass] commit: ${sha2}`, turn_id: tRevPass.id,
      }).message;
      db.insertDispatchEdge({
        swarm_id: swarm.id, from_node: "rev", to_node: "dev1", kind: "review_pass", seq: mRevPass.seq, turn_id: tRevPass.id,
      });

      // Blocked merge must NOT create a merge record
      db.insertDispatchEdge({
        swarm_id: swarm.id, from_node: "dev1", to_node: "repo", kind: "merge",
        label: "合并受阻", meta: { ok: false, merged_commit: null, conflicts: ["a.ts"] },
      });

      const mMerged = db.postBoardMessage({
        swarm_id: swarm.id, sender: "coordinator", tag: "done",
        text: "[merged] @dev1 branch 'poly-swarm/1/dev1' merged (abc1234).",
      }).message;
      db.insertDispatchEdge({
        swarm_id: swarm.id, from_node: "dev1", to_node: "repo", kind: "merge",
        seq: mMerged.seq, label: "合并 abc1234", meta: { ok: true, merged_commit: "abc1234", conflicts: [] },
      });

      // dev2: reviewed pass on d2Sha, then killed in legacy DB (must NOT be superseded/discarded!)
      const d2Sha = "3333333333333333333333333333333333333333";
      const mDev2Rev = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_pass", text: `@dev2 [review_pass] commit: ${d2Sha}`,
      }).message;
      db.insertDispatchEdge({
        swarm_id: swarm.id, from_node: "rev", to_node: "dev2", kind: "review_pass", seq: mDev2Rev.seq,
      });
      db.updateWorkerState(swarm.id, "dev2", "killed");

      // Case A: Without gitResolver -> merge uses legacy_inferred
      const bf1 = db.backfillHistoricalLifecycle(swarm.id);
      assert.equal(bf1.seats_backfilled, 4);
      assert.equal(bf1.reviews_backfilled, 3);
      assert.equal(bf1.merges_backfilled, 1);
      assert.equal(bf1.assignments_backfilled, 3); // tArch, tRevFail, tRevPass

      const merges = db.listSwarmMerges(swarm.id);
      assert.equal(merges.length, 1);
      assert.equal(merges[0]?.evidence_quality, "legacy_inferred");
      assert.equal(merges[0]?.merge_oid, "abc1234");
      // Replay receipt queries must never return legacy-* placeholder OIDs
      assert.deepEqual(db.listSwarmMergeReceipts(swarm.id), []);
      assert.deepEqual(db.listWorkerMergeReceipts(dev1.id), []);

      const dev1Dels = db.listWorkerDeliverables(dev1.id);
      assert.deepEqual(
        dev1Dels.map((d) => [d.revision_no, d.state, d.source_oid]),
        [
          [1, "superseded", sha1],
          [2, "merged", sha2],
        ],
      );

      // Historical killed worker dev2 MUST be 'retired' (NOT superseded) and its deliverable stays 'approved' (NOT discarded/superseded)
      assert.equal(db.getSeatLifecycle(dev2.id)?.seat_state, "retired");
      assert.equal(db.getSeatLifecycle(dev2.id)?.replaced_by_worker_id, null);
      const dev2Dels = db.listWorkerDeliverables(dev2.id);
      assert.equal(dev2Dels.length, 1);
      assert.equal(dev2Dels[0]?.state, "approved");

      const archAssignments = db.listSwarmAssignments(swarm.id, { worker_id: arch.id });
      assert.equal(archAssignments.length, 1);
      assert.equal(archAssignments[0]?.state, "completed");
      assert.equal(archAssignments[0]?.result_seq, mArch.seq);

      // Re-running backfill is 100% idempotent
      const bf2 = db.backfillHistoricalLifecycle(swarm.id);
      assert.deepEqual(bf2, {
        seats_backfilled: 0,
        deliverables_backfilled: 0,
        reviews_backfilled: 0,
        merges_backfilled: 0,
        assignments_backfilled: 0,
      });

      // Case B: Separate swarm with gitResolver returning verified & reachable_only
      const swarm2 = db.createSwarm({ title: "Verified Backfill", repo_root: "/tmp/repo-hist-2", base_branch: "main" });
      const wA = db.addWorker({
        swarm_id: swarm2.id, name: "wa", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-hist-2/.wt/wa", worktree_branch: "poly-swarm/2/wa",
      });
      const wB = db.addWorker({
        swarm_id: swarm2.id, name: "wb", role: "author", capability: "author", backend: "cursor",
        workspace_mode: "share", workspace_path: "/tmp/repo-hist-2/.wt/wb", worktree_branch: "poly-swarm/2/wb",
      });
      const v = db.addWorker({
        swarm_id: swarm2.id, name: "v", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-hist-2",
      });
      const mReviewWa = db.postBoardMessage({
        swarm_id: swarm2.id, sender: "v", tag: "review_pass", text: `@wa [review_pass] commit: 4444444`,
      }).message;
      db.insertDispatchEdge({ swarm_id: swarm2.id, from_node: "v", to_node: "wa", kind: "review_pass", seq: mReviewWa.seq });
      const mMergeWa = db.postBoardMessage({
        swarm_id: swarm2.id, sender: "coordinator", tag: "done", text: "[merged] @wa merged (9999999).",
      }).message;
      db.insertDispatchEdge({
        swarm_id: swarm2.id, from_node: "wa", to_node: "repo", kind: "merge",
        seq: mMergeWa.seq, meta: { ok: true, merged_commit: "9999999" },
      });
      const mMergeWb = db.postBoardMessage({
        swarm_id: swarm2.id, sender: "coordinator", tag: "done", text: "[merged] @wb merged (8888888).",
      }).message;
      db.insertDispatchEdge({
        swarm_id: swarm2.id, from_node: "wb", to_node: "repo", kind: "merge",
        seq: mMergeWb.seq, meta: { ok: true, merged_commit: "8888888" },
      });

      const fullSrcA = "4444444".padEnd(40, "4");
      const fullParent1A = "0000001".padEnd(40, "0");
      const fullMergeA = "9999999".padEnd(40, "9");
      const fullMergeB = "8888888".padEnd(40, "8");
      const fullSrcB = "7777777".padEnd(40, "7");

      db.backfillHistoricalLifecycle(swarm2.id, ({ worker }) => {
        if (worker.id === wA.id) {
          return {
            merge_oid: fullMergeA,
            parent1_oid: fullParent1A,
            parent2_oid: fullSrcA,
            target_before_oid: fullParent1A,
            source_oid: fullSrcA,
            target_ref: "refs/heads/main",
            evidence_quality: "verified",
          };
        }
        return {
          merge_oid: fullMergeB,
          source_oid: fullSrcB,
          target_ref: "refs/heads/main",
          evidence_quality: "reachable_only",
        };
      });

      const s2Merges = db.listSwarmMerges(swarm2.id);
      assert.equal(s2Merges.find((m) => m.worker_id === wA.id)?.evidence_quality, "verified");
      assert.equal(s2Merges.find((m) => m.worker_id === wA.id)?.merge_oid, fullMergeA);
      const wADel = db.listWorkerDeliverables(wA.id)[0]!;
      assert.equal(wADel.source_oid, fullSrcA);
      assert.equal(db.listDeliverableReviews(wADel.id)[0]?.reviewed_oid, "4444444");
      assert.equal(s2Merges.find((m) => m.worker_id === wB.id)?.evidence_quality, "reachable_only");
      const s2Receipts = db.listSwarmMergeReceipts(swarm2.id);
      assert.equal(s2Receipts.length, 1);
      assert.equal(s2Receipts[0]?.worker_name, "wa");
      assert.equal(s2Receipts[0]?.evidence_quality, "verified");
    } finally {
      db.close();
    }
  });

  it("blocks superseded/aborted review assignments, stale/fail review_ids on merge, and unproven draft closes", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Review Gate", repo_root: "/tmp/repo-gate", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-gate/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const rev1 = db.addWorker({
        swarm_id: swarm.id, name: "rev1", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-gate", review_of: "dev",
      });
      const rev2 = db.addWorker({
        swarm_id: swarm.id, name: "rev2", role: "verifier", capability: "verifier", backend: "cursor",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-gate", review_of: "dev",
      });

      const c1 = "aa".repeat(20);
      const c2 = "bb".repeat(20);
      const p1 = "00".repeat(20);
      const m1 = "ff".repeat(20);

      const d1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: 1 });
      const asgA = db.openWorkerAssignment({ worker_id: rev1.id, target_deliverable_id: d1.id, trigger_seq: 2 });
      const asgB = db.openWorkerAssignment({ worker_id: rev1.id, target_deliverable_id: d1.id, trigger_seq: 3 });
      assert.equal(db.listSwarmAssignments(swarm.id, { worker_id: rev1.id }).find((a) => a.id === asgA.id)?.state, "superseded");

      // Active assignment B fails C1
      const failB = db.recordDeliveryReview({
        deliverable_id: d1.id,
        assignment_id: asgB.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "fail",
        reviewer_worker_id: rev1.id,
        board_seq: 4,
      });
      assert.equal(failB.appliedToDeliverableState, true);
      assert.equal(failB.deliverable.state, "changes_requested");

      // Superseded assignment A's late pass MUST NOT flip C1 back to approved
      const lateA = db.recordDeliveryReview({
        deliverable_id: d1.id,
        assignment_id: asgA.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev1.id,
        board_seq: 5,
      });
      assert.equal(lateA.appliedToDeliverableState, false);
      assert.equal(lateA.deliverable.state, "changes_requested");
      assert.equal(db.getOpenDeliverable(dev.id)?.state, "changes_requested");

      // Cross-reviewer aborted assignment also cannot advance state
      const asgC = db.openWorkerAssignment({ worker_id: rev2.id, target_deliverable_id: d1.id, trigger_seq: 6 });
      db.abortOpenAssignments(swarm.id, { worker_id: rev2.id, result_kind: "cancelled" });
      const abortedPass = db.recordDeliveryReview({
        deliverable_id: d1.id,
        assignment_id: asgC.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev2.id,
        board_seq: 7,
      });
      assert.equal(abortedPass.appliedToDeliverableState, false);
      assert.equal(abortedPass.deliverable.state, "changes_requested");

      // Resubmit same C1 into review_epoch = 2; epoch-1 fail review and superseded review cannot be used for merge
      const d1Epoch2 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: 8 });
      assert.equal(d1Epoch2.review_epoch, 2);
      assert.equal(d1Epoch2.state, "submitted");

      assert.throws(() => {
        db.recordDeliverableMerge({
          worker_id: dev.id,
          deliverable_id: d1Epoch2.id,
          repo_key: "/tmp/repo-gate",
          target_ref: "refs/heads/main",
          source_oid: c1,
          target_before_oid: p1,
          merge_oid: m1,
          parent1_oid: p1,
          parent2_oid: c1,
          review_id: failB.review.id,
        });
      }, /non-passing review/);

      assert.throws(() => {
        db.recordDeliverableMerge({
          worker_id: dev.id,
          deliverable_id: d1Epoch2.id,
          repo_key: "/tmp/repo-gate",
          target_ref: "refs/heads/main",
          source_oid: c1,
          target_before_oid: p1,
          merge_oid: m1,
          parent1_oid: p1,
          parent2_oid: c1,
          review_id: lateA.review.id,
        });
      }, /stale review.*review_epoch 1/);

      // Even within the same review_epoch, a pass review from a superseded/aborted assignment cannot pass merge gate
      const d1Epoch2FailOrPassAsg = db.openWorkerAssignment({ worker_id: rev2.id, target_deliverable_id: d1Epoch2.id, trigger_seq: 9 });
      const passEpoch2 = db.recordDeliveryReview({
        deliverable_id: d1Epoch2.id,
        assignment_id: d1Epoch2FailOrPassAsg.id,
        reviewed_oid: c1,
        review_epoch: 2,
        decision: "pass",
        reviewer_worker_id: rev2.id,
        board_seq: 10,
      });
      assert.equal(passEpoch2.appliedToDeliverableState, true);

      // Merging with valid epoch-2 pass succeeds
      db.recordDeliverableMerge({
        worker_id: dev.id,
        deliverable_id: d1Epoch2.id,
        repo_key: "/tmp/repo-gate",
        target_ref: "refs/heads/main",
        source_oid: c1,
        target_before_oid: p1,
        merge_oid: m1,
        parent1_oid: p1,
        parent2_oid: c1,
        review_id: passEpoch2.review.id,
        board_seq: 11,
      });

      // closeEmptyDraftToMerged requires non-empty current_oid AND draft cannot hold a different unmerged source_oid
      const draftWithNewCommit = db.ensureDraftDeliverable({ worker_id: dev.id, start_oid: c1, source_oid: c2 });
      assert.equal(draftWithNewCommit.state, "draft");
      assert.throws(() => {
        db.closeEmptyDraftToMerged({ worker_id: dev.id, current_oid: "  " });
      }, /requires a non-empty current_oid/);
      assert.throws(() => {
        db.closeEmptyDraftToMerged({ worker_id: dev.id, current_oid: c1 });
      }, /draft source_oid.*differs from latest merged OID/);
    } finally {
      db.close();
    }
  });

  it("backfills safely without fabricating SHA approvals, clobbering open revisions, or duplicating upgraded null-seq merges", () => {
    const db = makeDb();
    try {
      // 1) Pre-existing open C2 must not be approved by unpinned review or superseded by older C1 review
      const swarm1 = db.createSwarm({ title: "No Clobber", repo_root: "/tmp/repo-noclobber", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm1.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-noclobber/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const rev = db.addWorker({
        swarm_id: swarm1.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-noclobber", review_of: "dev",
      });

      const c1 = "11".repeat(20);
      const c2 = "22".repeat(20);
      db.postBoardMessage({ swarm_id: swarm1.id, sender: "rev", tag: "review_pass", text: "@dev [review_pass] looks good" });
      db.postBoardMessage({ swarm_id: swarm1.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] commit: ${c1}` });
      const openC2 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c2, submit_seq: 99 });

      // Empty merge edge (no ok:true, no commit SHA, no [merged] message) must NOT create a merge
      db.insertDispatchEdge({ swarm_id: swarm1.id, from_node: "dev", to_node: "repo", kind: "merge", label: "merge" });

      const bf = db.backfillHistoricalLifecycle(swarm1.id);
      assert.equal(bf.reviews_backfilled, 2);
      assert.equal(bf.merges_backfilled, 0);
      assert.equal(db.getOpenDeliverable(dev.id)?.id, openC2.id);
      assert.equal(db.getOpenDeliverable(dev.id)?.state, "submitted");
      assert.equal(db.getOpenDeliverable(dev.id)?.source_oid, c2);
      assert.equal(db.listSwarmMerges(swarm1.id).length, 0);

      // 2) Unpinned review followed by verified merge must NEVER rewrite review's reviewed_oid to merge's parent2_oid
      const swarm2 = db.createSwarm({ title: "Unpinned + Merge", repo_root: "/tmp/repo-unpinned", base_branch: "main" });
      const w2 = db.addWorker({
        swarm_id: swarm2.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-unpinned/.wt/dev", worktree_branch: "poly-swarm/2/dev",
      });
      const v2 = db.addWorker({
        swarm_id: swarm2.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-unpinned", review_of: "dev",
      });
      const mUnpinned = db.postBoardMessage({
        swarm_id: swarm2.id, sender: "rev", tag: "review_pass", text: "@dev [review_pass] approved",
      }).message;
      // Null-seq merge edge with short commit hint
      db.insertDispatchEdge({
        swarm_id: swarm2.id, from_node: "dev", to_node: "repo", kind: "merge",
        seq: null, label: "合并 abcd123", meta: { ok: true, merged_commit: "abcd123" },
      });

      // Run 1: without gitResolver -> legacy_inferred, NOT returned in replayable receipts
      const run1 = db.backfillHistoricalLifecycle(swarm2.id);
      assert.equal(run1.reviews_backfilled, 1);
      assert.equal(run1.merges_backfilled, 1);
      assert.equal(db.listSwarmMerges(swarm2.id).length, 1);
      assert.deepEqual(db.listSwarmMergeReceipts(swarm2.id), []);

      // Run 2: with gitResolver -> upgrades SAME merge row to verified without creating a second merge row
      const fullMerge = "abcd123".padEnd(40, "a");
      const fullParent1 = "1000000".padEnd(40, "1");
      const fullSrc = "2000000".padEnd(40, "2");
      const run2 = db.backfillHistoricalLifecycle(swarm2.id, () => ({
        merge_oid: fullMerge,
        parent1_oid: fullParent1,
        parent2_oid: fullSrc,
        target_before_oid: fullParent1,
        source_oid: fullSrc,
        target_ref: "refs/heads/main",
        evidence_quality: "verified",
      }));
      assert.equal(run2.merges_backfilled, 0);
      assert.equal(run2.reviews_backfilled, 0);

      const upgradedMerges = db.listSwarmMerges(swarm2.id);
      assert.equal(upgradedMerges.length, 1);
      assert.equal(upgradedMerges[0]?.evidence_quality, "verified");
      assert.equal(upgradedMerges[0]?.merge_oid, fullMerge);
      // Unpinned review was NOT fabricated to fullSrc and was NOT linked as merge's review_id
      assert.equal(upgradedMerges[0]?.review_id, null);
      const unpinnedReview = db.db
        .prepare(`SELECT * FROM worker_delivery_reviews WHERE board_seq = ?`)
        .get(mUnpinned.seq) as { reviewed_oid: string; reviewer_worker_id: string };
      assert.equal(unpinnedReview.reviewer_worker_id, v2.id);
      assert.equal(unpinnedReview.reviewed_oid, `legacy-review-${mUnpinned.seq}`);

      const receipts = db.listSwarmMergeReceipts(swarm2.id);
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0]?.evidence_quality, "verified");
      assert.equal(receipts[0]?.merge_oid, fullMerge);

      // Run 3: repeat with gitResolver is 100% idempotent
      const run3 = db.backfillHistoricalLifecycle(swarm2.id, () => ({
        merge_oid: fullMerge,
        parent1_oid: fullParent1,
        parent2_oid: fullSrc,
        target_before_oid: fullParent1,
        source_oid: fullSrc,
        target_ref: "refs/heads/main",
        evidence_quality: "verified",
      }));
      assert.deepEqual(run3, {
        seats_backfilled: 0,
        deliverables_backfilled: 0,
        reviews_backfilled: 0,
        merges_backfilled: 0,
        assignments_backfilled: 0,
      });
      assert.equal(db.listWorkerDeliverables(w2.id).filter((d) => d.state === "merged").length, 1);
    } finally {
      db.close();
    }
  });

  it("enforces applied_to_state gating across superseded/cross-reviewer assignments and board_seq ordering", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Audit Gate", repo_root: "/tmp/repo-audit", base_branch: "main" });
      const dev1 = db.addWorker({
        swarm_id: swarm.id, name: "dev1", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-audit/.wt/dev1", worktree_branch: "poly-swarm/1/dev1",
      });
      const dev2 = db.addWorker({
        swarm_id: swarm.id, name: "dev2", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-audit/.wt/dev2", worktree_branch: "poly-swarm/1/dev2",
      });
      const rev1 = db.addWorker({
        swarm_id: swarm.id, name: "rev1", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-audit", review_of: "dev1",
      });
      const rev2 = db.addWorker({
        swarm_id: swarm.id, name: "rev2", role: "verifier", capability: "verifier", backend: "cursor",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-audit", review_of: "dev2",
      });

      const c1 = "12".repeat(20);
      const c2 = "34".repeat(20);
      const p2 = "01".repeat(20);
      const m2 = "ee".repeat(20);

      // Case 1: Higher board_seq audit-only fail (superseded asgA) must NOT block lower board_seq active asgB pass
      const d1 = db.submitDeliverableRevision({ worker_id: dev1.id, source_oid: c1, submit_seq: 10 });
      const asgA = db.openWorkerAssignment({ worker_id: rev1.id, target_deliverable_id: d1.id, trigger_seq: 11 });
      const asgB = db.openWorkerAssignment({ worker_id: rev1.id, target_deliverable_id: d1.id, trigger_seq: 12 });

      const auditFail = db.recordDeliveryReview({
        deliverable_id: d1.id,
        assignment_id: asgA.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "fail",
        reviewer_worker_id: rev1.id,
        board_seq: 30,
      });
      assert.equal(auditFail.appliedToDeliverableState, false);
      assert.equal(auditFail.review.applied_to_state, 0);
      assert.equal(auditFail.deliverable.state, "submitted");

      const activePass = db.recordDeliveryReview({
        deliverable_id: d1.id,
        assignment_id: asgB.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev1.id,
        board_seq: 20,
      });
      assert.equal(activePass.appliedToDeliverableState, true);
      assert.equal(activePass.review.applied_to_state, 1);
      assert.equal(activePass.deliverable.state, "approved");

      // Case 2: Cross-reviewer replacement marks earlier active assignment's late pass as audit-only and blocks merge
      const d2 = db.submitDeliverableRevision({ worker_id: dev2.id, source_oid: c2, submit_seq: 40 });
      const r1Asg = db.openWorkerAssignment({ worker_id: rev1.id, target_deliverable_id: d2.id, trigger_seq: 41 });
      const r2Asg = db.openWorkerAssignment({ worker_id: rev2.id, target_deliverable_id: d2.id, trigger_seq: 42 });

      const r1LatePass = db.recordDeliveryReview({
        deliverable_id: d2.id,
        assignment_id: r1Asg.id,
        reviewed_oid: c2,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev1.id,
        board_seq: 43,
      });
      assert.equal(r1LatePass.appliedToDeliverableState, false);
      assert.equal(r1LatePass.review.applied_to_state, 0);
      assert.equal(r1LatePass.deliverable.state, "submitted");

      assert.throws(() => {
        db.recordDeliverableMerge({
          worker_id: dev2.id,
          deliverable_id: d2.id,
          repo_key: "/tmp/repo-audit",
          target_ref: "refs/heads/main",
          source_oid: c2,
          target_before_oid: p2,
          merge_oid: m2,
          parent1_oid: p2,
          parent2_oid: c2,
          review_id: r1LatePass.review.id,
        });
      }, /ineffective audit-only review.*applied_to_state=0/);

      const r2Pass = db.recordDeliveryReview({
        deliverable_id: d2.id,
        assignment_id: r2Asg.id,
        reviewed_oid: c2,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev2.id,
        board_seq: 44,
      });
      assert.equal(r2Pass.appliedToDeliverableState, true);
      assert.equal(r2Pass.review.applied_to_state, 1);
      assert.equal(r2Pass.deliverable.state, "approved");
    } finally {
      db.close();
    }
  });

  it("protects live origin deliverables from backfill mutation and archives unpinned backfill reviews closed", () => {
    const db = makeDb();
    try {
      // Subcase A: historical [review_pass] on same SHA must NOT mutate live changes_requested state or review_epoch
      const s1 = db.createSwarm({ title: "Protect Live", repo_root: "/tmp/repo-prot", base_branch: "main" });
      const dev1 = db.addWorker({
        swarm_id: s1.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-prot/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const rev1 = db.addWorker({
        swarm_id: s1.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-prot", review_of: "dev",
      });
      const c2 = "c2".repeat(20);
      const liveDeliv = db.submitDeliverableRevision({ worker_id: dev1.id, source_oid: c2, submit_seq: 1 });
      assert.equal(liveDeliv.origin, "live");
      db.recordDeliveryReview({
        deliverable_id: liveDeliv.id,
        reviewed_oid: c2,
        review_epoch: 1,
        decision: "fail",
        reviewer_worker_id: rev1.id,
        board_seq: 100,
      });
      assert.equal(db.getOpenDeliverable(dev1.id)?.state, "changes_requested");

      db.postBoardMessage({
        swarm_id: s1.id,
        sender: "rev",
        tag: "review_pass",
        text: `@dev [review_pass] commit: ${c2}`,
      });
      const bf1 = db.backfillHistoricalLifecycle(s1.id);
      assert.equal(bf1.reviews_backfilled, 1);

      const afterLive = db.getOpenDeliverable(dev1.id)!;
      assert.equal(afterLive.id, liveDeliv.id);
      assert.equal(afterLive.origin, "live");
      assert.equal(afterLive.state, "changes_requested");
      assert.equal(afterLive.review_epoch, 1);

      const reviews = db.listDeliverableReviews(liveDeliv.id);
      assert.equal(reviews.length, 2);
      const backfilledRev = reviews.find((r) => r.decision === "pass")!;
      assert.equal(backfilledRev.applied_to_state, 0);

      // Subcase B: unpinned historical [review_pass] with no deliverables archives as closed superseded + applied_to_state = 0
      const s2 = db.createSwarm({ title: "Unpinned Closed", repo_root: "/tmp/repo-unp", base_branch: "main" });
      const dev2 = db.addWorker({
        swarm_id: s2.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-unp/.wt/dev", worktree_branch: "poly-swarm/2/dev",
      });
      db.addWorker({
        swarm_id: s2.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-unp", review_of: "dev",
      });
      db.postBoardMessage({
        swarm_id: s2.id,
        sender: "rev",
        tag: "review_pass",
        text: "@dev [review_pass] LGTM without sha",
      });
      db.backfillHistoricalLifecycle(s2.id);

      assert.equal(db.getOpenDeliverable(dev2.id), null);
      const delivs2 = db.listWorkerDeliverables(dev2.id);
      assert.equal(delivs2.length, 1);
      assert.equal(delivs2[0]?.state, "superseded");
      assert.equal(delivs2[0]?.origin, "backfill");
      assert.equal(delivs2.some((d) => d.state === "approved" || d.state === "submitted"), false);
      const revs2 = db.listDeliverableReviews(delivs2[0]!.id);
      assert.equal(revs2.length, 1);
      assert.equal(revs2[0]?.applied_to_state, 0);
    } finally {
      db.close();
    }
  });

  it("never borrows live deliverables during merge backfill and retargets cleanly to C1 without retaining C2 reviews", () => {
    const db = makeDb();
    try {
      const c1 = "c1".repeat(20);
      const c2 = "c2".repeat(20);
      const p1 = "a0".repeat(20);
      const m1 = "f1".repeat(20);

      // Subcase A: live approved C2 must stay isolated from historical C1 merge backfill and upgrade
      const s1 = db.createSwarm({ title: "No Borrow Live", repo_root: "/tmp/repo-borrow", base_branch: "main" });
      const dev1 = db.addWorker({
        swarm_id: s1.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-borrow/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const rev1 = db.addWorker({
        swarm_id: s1.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-borrow", review_of: "dev",
      });
      const liveC2 = db.submitDeliverableRevision({ worker_id: dev1.id, source_oid: c2, submit_seq: 1 });
      db.recordDeliveryReview({
        deliverable_id: liveC2.id,
        reviewed_oid: c2,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev1.id,
        board_seq: 2,
      });
      db.insertDispatchEdge({
        swarm_id: s1.id,
        from_node: dev1.name,
        to_node: "repo",
        kind: "merge",
        label: "merge historical C1",
        meta: { ok: true, merged_commit: m1.slice(0, 8) },
      });

      db.backfillHistoricalLifecycle(s1.id);
      assert.equal(db.getOpenDeliverable(dev1.id)?.id, liveC2.id);
      assert.equal(db.getOpenDeliverable(dev1.id)?.state, "approved");
      assert.equal(db.listSwarmMerges(s1.id)[0]?.review_id, null);
      assert.notEqual(db.listSwarmMerges(s1.id)[0]?.deliverable_id, liveC2.id);

      db.backfillHistoricalLifecycle(s1.id, () => ({
        merge_oid: m1,
        parent1_oid: p1,
        parent2_oid: c1,
        target_before_oid: p1,
        source_oid: c1,
        target_ref: "refs/heads/main",
        evidence_quality: "verified",
      }));
      assert.equal(db.getOpenDeliverable(dev1.id)?.id, liveC2.id);
      assert.equal(db.getOpenDeliverable(dev1.id)?.state, "approved");
      const upgradedS1 = db.listSwarmMerges(s1.id)[0]!;
      assert.equal(upgradedS1.evidence_quality, "verified");
      assert.equal(upgradedS1.source_oid, c1);
      assert.equal(upgradedS1.review_id, null);

      // Subcase B: Run 1 binds backfill merge to backfill C2 deliverable + C2 review; Run 2 proves git source is C1 -> retargets & drops C2 review
      const s2 = db.createSwarm({ title: "Retarget Backfill", repo_root: "/tmp/repo-retarget", base_branch: "main" });
      const dev2 = db.addWorker({
        swarm_id: s2.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-retarget/.wt/dev", worktree_branch: "poly-swarm/2/dev",
      });
      db.addWorker({
        swarm_id: s2.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-retarget", review_of: "dev",
      });
      db.postBoardMessage({
        swarm_id: s2.id,
        sender: "rev",
        tag: "review_pass",
        text: `@dev [review_pass] commit: ${c2}`,
      });
      db.insertDispatchEdge({
        swarm_id: s2.id,
        from_node: dev2.name,
        to_node: "repo",
        kind: "merge",
        label: "merge unpinned edge",
        meta: { ok: true, merged_commit: m1.slice(0, 8) },
      });

      db.backfillHistoricalLifecycle(s2.id);
      const mergeBefore = db.listSwarmMerges(s2.id)[0]!;
      const oldDeliverableId = mergeBefore.deliverable_id;
      assert.equal(mergeBefore.source_oid, c2);
      assert.ok(mergeBefore.review_id, "Run 1 initially matched C2 backfill pass review");

      db.backfillHistoricalLifecycle(s2.id, () => ({
        merge_oid: m1,
        parent1_oid: p1,
        parent2_oid: c1,
        target_before_oid: p1,
        source_oid: c1,
        target_ref: "refs/heads/main",
        evidence_quality: "verified",
      }));
      const mergeAfter = db.listSwarmMerges(s2.id)[0]!;
      assert.equal(mergeAfter.evidence_quality, "verified");
      assert.equal(mergeAfter.source_oid, c1);
      assert.notEqual(mergeAfter.deliverable_id, oldDeliverableId);
      assert.equal(mergeAfter.review_id, null);
      const retargetedDeliv = db.listWorkerDeliverables(dev2.id).find((d) => d.id === mergeAfter.deliverable_id)!;
      assert.equal(retargetedDeliv.origin, "backfill");
      assert.equal(retargetedDeliv.source_oid, c1);
    } finally {
      db.close();
    }
  });

  it("ignores non-OID merge hints, filters reachable_only from receipts, and migrates origin/applied_to_state columns", () => {
    const db = makeDb();
    const { dbPath } = db;
    let dbClosed = false;
    try {
      const swarm = db.createSwarm({ title: "Filter & Migrate", repo_root: "/tmp/repo-filt", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-filt/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });

      // Non-OID merged_commit without ok:true or [merged] tag must NOT fabricate a merge
      db.insertDispatchEdge({
        swarm_id: swarm.id,
        from_node: dev.name,
        to_node: "repo",
        kind: "merge",
        label: "bad hint",
        meta: { merged_commit: "not-an-oid" },
      });
      const bfBad = db.backfillHistoricalLifecycle(swarm.id);
      assert.equal(bfBad.merges_backfilled, 0);
      assert.equal(db.listSwarmMerges(swarm.id).length, 0);

      // reachable_only merge with 40-char OIDs lives in worker_merges but stays excluded from replay receipts
      const mReach = "77".repeat(20);
      const pReach = "66".repeat(20);
      const sReach = "55".repeat(20);
      db.insertDispatchEdge({
        swarm_id: swarm.id,
        from_node: dev.name,
        to_node: "repo",
        kind: "merge",
        label: "reachable edge",
        meta: { ok: true, merged_commit: mReach.slice(0, 8) },
      });
      db.backfillHistoricalLifecycle(swarm.id, () => ({
        merge_oid: mReach,
        parent1_oid: pReach,
        parent2_oid: sReach,
        target_before_oid: pReach,
        source_oid: sReach,
        target_ref: "refs/heads/main",
        evidence_quality: "reachable_only",
      }));
      assert.equal(db.listSwarmMerges(swarm.id).length, 1);
      assert.equal(db.listSwarmMerges(swarm.id)[0]?.evidence_quality, "reachable_only");
      assert.equal(db.listWorkerMergeReceipts(dev.id).length, 0);
      assert.equal(db.listSwarmMergeReceipts(swarm.id).length, 0);

      const rev = db.addWorker({
        swarm_id: swarm.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-filt", review_of: "dev",
      });
      const legAsg = db.openWorkerAssignment({ worker_id: rev.id, trigger_seq: 99 });

      db.close();
      dbClosed = true;

      // Simulate legacy schema missing worker_deliverables.origin and worker_delivery_reviews.applied_to_state
      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec(`
          ALTER TABLE worker_deliverables DROP COLUMN origin;
          ALTER TABLE worker_delivery_reviews DROP COLUMN applied_to_state;
        `);
        const now = Date.now();
        raw
          .prepare(
            `INSERT INTO worker_deliverables (
               id, swarm_id, worker_id, revision_no, state, start_oid, source_oid, target_ref,
               submit_seq, review_epoch, created_at, updated_at, closed_at, reason
             ) VALUES ('deliv-leg-1', ?, ?, 9, 'approved', NULL, ?, 'refs/heads/main', 100, 1, ?, ?, NULL, NULL)`,
          )
          .run(swarm.id, dev.id, "44".repeat(20), now, now);
        raw
          .prepare(
            `INSERT INTO worker_delivery_reviews (
               id, swarm_id, deliverable_id, assignment_id, reviewed_oid, review_epoch,
               decision, reviewer_worker_id, turn_id, board_seq, verification_json, created_at
             ) VALUES ('rev-leg-1', ?, 'deliv-leg-1', ?, ?, 1, 'pass', ?, NULL, 101, NULL, ?)`,
          )
          .run(swarm.id, legAsg.id, "44".repeat(20), rev.id, now);
      } finally {
        raw.close();
      }

      const migrated = new PolySwarmDB(path.dirname(dbPath));
      try {
        const migDeliv = migrated.listWorkerDeliverables(dev.id).find((d) => d.id === "deliv-leg-1");
        assert.equal(migDeliv?.origin, "live");
        const migRev = migrated.listDeliverableReviews("deliv-leg-1").find((r) => r.id === "rev-leg-1");
        assert.equal(migRev?.applied_to_state, 1);
      } finally {
        migrated.close();
      }
    } finally {
      if (!dbClosed) db.close();
    }
  });

  it("keeps live C2 ahead of older backfilled C1 in getLatestMergedDeliverable and closeEmptyDraftToMerged", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Merge Ordering", repo_root: "/tmp/repo-ord", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-ord/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const rev = db.addWorker({
        swarm_id: swarm.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-ord", review_of: "dev",
      });

      const c1 = "11".repeat(20);
      const p1 = "01".repeat(20);
      const m1 = "a1".repeat(20);
      const c2 = "22".repeat(20);
      const p2 = "02".repeat(20);
      const m2 = "b2".repeat(20);

      // Live C2 is merged first at newer timestamp (revision_no = 1)
      const dC2 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c2, submit_seq: 10 });
      const revC2 = db.recordDeliveryReview({
        deliverable_id: dC2.id,
        reviewed_oid: c2,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev.id,
        board_seq: 11,
      });
      const mergedC2 = db.recordDeliverableMerge({
        worker_id: dev.id,
        deliverable_id: dC2.id,
        repo_key: "/tmp/repo-ord",
        target_ref: "refs/heads/main",
        source_oid: c2,
        target_before_oid: p2,
        merge_oid: m2,
        parent1_oid: p2,
        parent2_oid: c2,
        review_id: revC2.review.id,
        board_seq: 12,
        created_at: 2_000_000,
      });
      assert.equal(mergedC2.merge.origin, "engine");

      // Earlier historical C1 merge is backfilled later (gets higher revision_no = 2, origin = 'backfill')
      const m1Msg = db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "coordinator",
        tag: "merged",
        text: `[merged] @dev (${m1.slice(0, 8)}).`,
      }).message;
      const raw = new DatabaseSync(db.dbPath);
      try {
        raw.prepare(`UPDATE board_messages SET created_at = ? WHERE seq = ?`).run(1_000_000, m1Msg.seq);
      } finally {
        raw.close();
      }
      db.backfillHistoricalLifecycle(swarm.id, () => ({
        merge_oid: m1,
        parent1_oid: p1,
        parent2_oid: c1,
        target_before_oid: p1,
        source_oid: c1,
        target_ref: "refs/heads/main",
        evidence_quality: "verified",
      }));

      assert.equal(db.listWorkerDeliverables(dev.id).filter((d) => d.state === "merged").length, 2);
      assert.equal(db.getLatestMergedDeliverable(dev.id)?.id, dC2.id);

      // Open dirty draft then revert clean on C2: must match live C2 (and reject older C1)
      db.ensureDraftDeliverable({ worker_id: dev.id, start_oid: c2 });
      assert.throws(() => {
        db.closeEmptyDraftToMerged({ worker_id: dev.id, current_oid: c1 });
      }, /does not match latest merged OID/);

      const closed = db.closeEmptyDraftToMerged({ worker_id: dev.id, current_oid: c2 });
      assert.equal(closed.mergedDeliverable?.id, dC2.id);
      assert.equal(db.getOpenDeliverable(dev.id), null);
    } finally {
      db.close();
    }
  });

  it("keeps unapplied legacy reviews at applied_to_state=0 when migrating older schemas", () => {
    const db = makeDb();
    const { dbPath } = db;
    let dbClosed = false;
    try {
      const swarm = db.createSwarm({ title: "Legacy Applied Migration", repo_root: "/tmp/repo-mig2", base_branch: "main" });
      const dev1 = db.addWorker({
        swarm_id: swarm.id, name: "dev1", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-mig2/.wt/dev1", worktree_branch: "poly-swarm/1/dev1",
      });
      const dev2 = db.addWorker({
        swarm_id: swarm.id, name: "dev2", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-mig2/.wt/dev2", worktree_branch: "poly-swarm/1/dev2",
      });
      const dev3 = db.addWorker({
        swarm_id: swarm.id, name: "dev3", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-mig2/.wt/dev3", worktree_branch: "poly-swarm/1/dev3",
      });
      const rev1 = db.addWorker({
        swarm_id: swarm.id, name: "rev1", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-mig2", review_of: "dev1",
      });
      const rev2 = db.addWorker({
        swarm_id: swarm.id, name: "rev2", role: "verifier", capability: "verifier", backend: "cursor",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-mig2", review_of: "dev2",
      });

      const c1 = "a1".repeat(20);
      const c2 = "a2".repeat(20);
      const c3 = "a3".repeat(20);
      const p1 = "00".repeat(20);
      const m1 = "ff".repeat(20);

      const d1 = db.submitDeliverableRevision({ worker_id: dev1.id, source_oid: c1, submit_seq: 1 });
      const asg1 = db.openWorkerAssignment({ worker_id: rev1.id, target_deliverable_id: d1.id, trigger_seq: 2 });
      const asg2 = db.openWorkerAssignment({ worker_id: rev2.id, target_deliverable_id: d1.id, trigger_seq: 3 });

      const d2 = db.submitDeliverableRevision({ worker_id: dev2.id, source_oid: c2, submit_seq: 4 });
      const asgA = db.openWorkerAssignment({ worker_id: rev1.id, target_deliverable_id: d2.id, trigger_seq: 5 });
      const asgB = db.openWorkerAssignment({ worker_id: rev2.id, target_deliverable_id: d2.id, trigger_seq: 6 });

      const d3 = db.submitDeliverableRevision({ worker_id: dev3.id, source_oid: c3, submit_seq: 7 });
      const asg3 = db.openWorkerAssignment({ worker_id: rev2.id, target_deliverable_id: d3.id, trigger_seq: 8 });

      db.close();
      dbClosed = true;

      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec(`
          ALTER TABLE worker_deliverables DROP COLUMN origin;
          ALTER TABLE worker_delivery_reviews DROP COLUMN applied_to_state;
        `);
        const now = Date.now();
        // Legacy DB state: d1 stayed 'submitted' with rev-unapplied-1 (overtaken asg1 before asg2)
        raw
          .prepare(
            `INSERT INTO worker_delivery_reviews (
               id, swarm_id, deliverable_id, assignment_id, reviewed_oid, review_epoch,
               decision, reviewer_worker_id, turn_id, board_seq, verification_json, created_at
             ) VALUES ('rev-unapplied-1', ?, ?, ?, ?, 1, 'pass', ?, NULL, 10, NULL, ?)`,
          )
          .run(swarm.id, d1.id, asg1.id, c1, rev1.id, now);
        assert.ok(asg2.id);

        // Legacy DB state: d2 has >1 competing reviews in same (d2, epoch=1) without merge reference -> conservatively both 0
        raw
          .prepare(
            `INSERT INTO worker_delivery_reviews (
               id, swarm_id, deliverable_id, assignment_id, reviewed_oid, review_epoch,
               decision, reviewer_worker_id, turn_id, board_seq, verification_json, created_at
             ) VALUES ('rev-overtaken-2', ?, ?, ?, ?, 1, 'pass', ?, NULL, 11, NULL, ?)`,
          )
          .run(swarm.id, d2.id, asgA.id, c2, rev1.id, now);
        raw
          .prepare(
            `INSERT INTO worker_delivery_reviews (
               id, swarm_id, deliverable_id, assignment_id, reviewed_oid, review_epoch,
               decision, reviewer_worker_id, turn_id, board_seq, verification_json, created_at
             ) VALUES ('rev-winning-2', ?, ?, ?, ?, 1, 'pass', ?, NULL, 12, NULL, ?)`,
          )
          .run(swarm.id, d2.id, asgB.id, c2, rev2.id, now);
        raw.prepare(`UPDATE worker_deliverables SET state = 'approved' WHERE id = ?`).run(d2.id);

        // Legacy DB state: d3 has sole unique review backed by valid active assignment -> promoted to 1
        raw
          .prepare(
            `INSERT INTO worker_delivery_reviews (
               id, swarm_id, deliverable_id, assignment_id, reviewed_oid, review_epoch,
               decision, reviewer_worker_id, turn_id, board_seq, verification_json, created_at
             ) VALUES ('rev-sole-3', ?, ?, ?, ?, 1, 'pass', ?, NULL, 13, NULL, ?)`,
          )
          .run(swarm.id, d3.id, asg3.id, c3, rev2.id, now);
        raw.prepare(`UPDATE worker_deliverables SET state = 'approved' WHERE id = ?`).run(d3.id);
      } finally {
        raw.close();
      }

      const migrated = new PolySwarmDB(path.dirname(dbPath));
      try {
        const migRev1 = migrated.listDeliverableReviews(d1.id).find((r) => r.id === "rev-unapplied-1");
        assert.equal(migRev1?.applied_to_state, 0);
        assert.equal(migrated.getOpenDeliverable(dev1.id)?.state, "submitted");
        assert.throws(() => {
          migrated.recordDeliverableMerge({
            worker_id: dev1.id,
            deliverable_id: d1.id,
            repo_key: "/tmp/repo-mig2",
            target_ref: "refs/heads/main",
            source_oid: c1,
            target_before_oid: p1,
            merge_oid: m1,
            parent1_oid: p1,
            parent2_oid: c1,
            review_id: "rev-unapplied-1",
          });
        }, /ineffective audit-only review.*applied_to_state=0/);

        const migRevs2 = migrated.listDeliverableReviews(d2.id);
        assert.equal(migRevs2.find((r) => r.id === "rev-overtaken-2")?.applied_to_state, 0);
        assert.equal(migRevs2.find((r) => r.id === "rev-winning-2")?.applied_to_state, 0);

        const migRevs3 = migrated.listDeliverableReviews(d3.id);
        assert.equal(migRevs3.find((r) => r.id === "rev-sole-3")?.applied_to_state, 1);
      } finally {
        migrated.close();
      }
    } finally {
      if (!dbClosed) db.close();
    }
  });

  it("upgrades backfill board_seq placeholders in place when live active assignment records the same seq", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Upgrade Seq", repo_root: "/tmp/repo-upseq", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-upseq/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const rev = db.addWorker({
        swarm_id: swarm.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-upseq", review_of: "dev",
      });

      const c1 = "d1".repeat(20);
      const c2 = "d2".repeat(20);
      const p1 = "00".repeat(20);
      const m1 = "aa".repeat(20);

      // Subcase A: pinned [review_pass] backfilled first while active assignment exists
      const sub1 = db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "dev",
        tag: "done",
        text: `@coordinator [done] commit ${c1}`,
      }).message;
      const d1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: sub1.seq });
      const asg1 = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d1.id, trigger_seq: sub1.seq });
      const passMsg1 = db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "rev",
        tag: "review_pass",
        text: `@dev [review_pass] commit: ${c1}`,
      }).message;

      db.backfillHistoricalLifecycle(swarm.id);
      assert.equal(db.getOpenDeliverable(dev.id)?.state, "submitted");
      assert.equal(db.listDeliverableReviews(d1.id)[0]?.applied_to_state, 0);

      const liveRecorded1 = db.recordDeliveryReview({
        deliverable_id: d1.id,
        assignment_id: asg1.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev.id,
        board_seq: passMsg1.seq,
      });
      assert.equal(liveRecorded1.appliedToDeliverableState, true);
      assert.equal(liveRecorded1.review.applied_to_state, 1);
      assert.equal(liveRecorded1.review.assignment_id, asg1.id);
      assert.equal(liveRecorded1.deliverable.state, "approved");

      const merged1 = db.recordDeliverableMerge({
        worker_id: dev.id,
        deliverable_id: d1.id,
        repo_key: "/tmp/repo-upseq",
        target_ref: "refs/heads/main",
        source_oid: c1,
        target_before_oid: p1,
        merge_oid: m1,
        parent1_oid: p1,
        parent2_oid: c1,
        review_id: liveRecorded1.review.id,
        board_seq: passMsg1.seq + 100,
      });
      assert.equal(merged1.deliverable.state, "merged");

      // Subcase B: unpinned [review_pass] backfilled first while active assignment exists on d2
      const sub2 = db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "dev",
        tag: "done",
        text: `@coordinator [done] commit ${c2}`,
      }).message;
      const d2 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c2, submit_seq: sub2.seq });
      const asg2 = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d2.id, trigger_seq: sub2.seq });
      const passMsg2 = db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "rev",
        tag: "review_pass",
        text: "@dev [review_pass] LGTM",
      }).message;
      db.backfillHistoricalLifecycle(swarm.id);
      assert.equal(db.getOpenDeliverable(dev.id)?.state, "submitted");

      const liveRecorded2 = db.recordDeliveryReview({
        deliverable_id: d2.id,
        assignment_id: asg2.id,
        reviewed_oid: c2,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev.id,
        board_seq: passMsg2.seq,
      });
      assert.equal(liveRecorded2.appliedToDeliverableState, true);
      assert.equal(liveRecorded2.review.deliverable_id, d2.id);
      assert.equal(liveRecorded2.review.applied_to_state, 1);
      assert.equal(liveRecorded2.deliverable.state, "approved");
    } finally {
      db.close();
    }
  });

  it("isolates live submitDeliverableRevision on same SHA from prior backfill approvals and future backfill fails", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Resubmit Isolation", repo_root: "/tmp/repo-resub", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-resub/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      db.addWorker({
        swarm_id: swarm.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-resub", review_of: "dev",
      });

      const c1 = "e1".repeat(20);
      const p1 = "00".repeat(20);
      const m1 = "f2".repeat(20);

      // Historical C1 pass creates an open backfill 'approved' deliverable
      db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "rev",
        tag: "review_pass",
        text: `@dev [review_pass] commit: ${c1}`,
      });
      db.backfillHistoricalLifecycle(swarm.id);
      const bfOpen = db.getOpenDeliverable(dev.id)!;
      assert.equal(bfOpen.origin, "backfill");
      assert.equal(bfOpen.state, "approved");
      const bfPassReview = db.listDeliverableReviews(bfOpen.id)[0]!;

      // Live resubmission of same C1 must NOT inherit backfill 'approved' or 'origin=backfill'
      const liveC1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: 10 });
      assert.notEqual(liveC1.id, bfOpen.id);
      assert.equal(liveC1.origin, "live");
      assert.equal(liveC1.state, "submitted");
      assert.equal(liveC1.review_epoch, 1);
      assert.equal(db.listWorkerDeliverables(dev.id).find((d) => d.id === bfOpen.id)?.state, "superseded");

      assert.throws(() => {
        db.recordDeliverableMerge({
          worker_id: dev.id,
          deliverable_id: liveC1.id,
          repo_key: "/tmp/repo-resub",
          target_ref: "refs/heads/main",
          source_oid: c1,
          target_before_oid: p1,
          merge_oid: m1,
          parent1_oid: p1,
          parent2_oid: c1,
          review_id: bfPassReview.id,
        });
      }, /does not belong to deliverable/);

      // A subsequent historical [review_fail] on C1 must NEVER mutate liveC1 to changes_requested or bump epoch
      db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "rev",
        tag: "review_fail",
        text: `@dev [review_fail] commit: ${c1}`,
      });
      db.backfillHistoricalLifecycle(swarm.id);
      const afterFailBackfill = db.getOpenDeliverable(dev.id)!;
      assert.equal(afterFailBackfill.id, liveC1.id);
      assert.equal(afterFailBackfill.origin, "live");
      assert.equal(afterFailBackfill.state, "submitted");
      assert.equal(afterFailBackfill.review_epoch, 1);
    } finally {
      db.close();
    }
  });

  it("cleans orphaned C2 backfill deliverable and returns retargeted C1 in getLatestMergedDeliverable and closeEmptyDraftToMerged", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Retarget Cleanup", repo_root: "/tmp/repo-rt2", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-rt2/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      db.addWorker({
        swarm_id: swarm.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-rt2", review_of: "dev",
      });

      const c1 = "19".repeat(20);
      const c2 = "29".repeat(20);
      const p1 = "09".repeat(20);
      const m1 = "99".repeat(20);

      // Historical C1 approved -> C2 approved (supersedes C1), then unsequenced merge edge initially guesses C2
      db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "rev",
        tag: "review_pass",
        text: `@dev [review_pass] commit: ${c1}`,
      });
      db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "rev",
        tag: "review_pass",
        text: `@dev [review_pass] commit: ${c2}`,
      });
      db.insertDispatchEdge({
        swarm_id: swarm.id,
        from_node: dev.name,
        to_node: "repo",
        kind: "merge",
        label: "historical merge edge",
        meta: { ok: true, merged_commit: m1.slice(0, 8) },
      });

      db.backfillHistoricalLifecycle(swarm.id);
      const mBefore = db.listSwarmMerges(swarm.id)[0]!;
      const wrongC2Id = mBefore.deliverable_id;
      assert.equal(mBefore.source_oid, c2);
      assert.equal(db.getLatestMergedDeliverable(dev.id)?.id, wrongC2Id);

      // Re-run with gitResolver proving the merge actually merged C1 -> rebinds to existing C1 & retires C2
      db.backfillHistoricalLifecycle(swarm.id, () => ({
        merge_oid: m1,
        parent1_oid: p1,
        parent2_oid: c1,
        target_before_oid: p1,
        source_oid: c1,
        target_ref: "refs/heads/main",
        evidence_quality: "verified",
      }));

      const mAfter = db.listSwarmMerges(swarm.id)[0]!;
      assert.equal(mAfter.evidence_quality, "verified");
      assert.equal(mAfter.source_oid, c1);
      assert.notEqual(mAfter.deliverable_id, wrongC2Id);

      const delivs = db.listWorkerDeliverables(dev.id);
      const oldC2Deliv = delivs.find((d) => d.id === wrongC2Id)!;
      const newC1Deliv = delivs.find((d) => d.id === mAfter.deliverable_id)!;
      assert.equal(oldC2Deliv.state, "superseded");
      assert.equal(newC1Deliv.state, "merged");
      assert.equal(newC1Deliv.source_oid, c1);

      assert.equal(db.getLatestMergedDeliverable(dev.id)?.id, newC1Deliv.id);
      db.ensureDraftDeliverable({ worker_id: dev.id, start_oid: c1 });
      const closed = db.closeEmptyDraftToMerged({ worker_id: dev.id, current_oid: c1 });
      assert.equal(closed.mergedDeliverable?.id, newC1Deliv.id);
      assert.equal(db.getOpenDeliverable(dev.id), null);
    } finally {
      db.close();
    }
  });

  it("conservatively keeps multi-review and unlinked legacy epochs at applied_to_state=0 while trusting single valid or merge-cited reviews", () => {
    const db = makeDb();
    const { dbPath } = db;
    let dbClosed = false;
    try {
      const swarm = db.createSwarm({ title: "Conservative Migration", repo_root: "/tmp/repo-cmig", base_branch: "main" });
      const dev1 = db.addWorker({
        swarm_id: swarm.id, name: "dev1", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-cmig/.wt/dev1", worktree_branch: "poly-swarm/1/dev1",
      });
      const dev2 = db.addWorker({
        swarm_id: swarm.id, name: "dev2", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-cmig/.wt/dev2", worktree_branch: "poly-swarm/1/dev2",
      });
      const dev3 = db.addWorker({
        swarm_id: swarm.id, name: "dev3", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-cmig/.wt/dev3", worktree_branch: "poly-swarm/1/dev3",
      });
      const rev1 = db.addWorker({
        swarm_id: swarm.id, name: "rev1", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-cmig", review_of: "dev1",
      });
      const rev2 = db.addWorker({
        swarm_id: swarm.id, name: "rev2", role: "verifier", capability: "verifier", backend: "cursor",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-cmig", review_of: "dev1",
      });
      const rev3 = db.addWorker({
        swarm_id: swarm.id, name: "rev3", role: "verifier", capability: "verifier", backend: "codex",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-cmig", review_of: "dev2",
      });

      const c1 = "a7".repeat(20);
      const c2 = "b8".repeat(20);
      const c3 = "c8".repeat(20);
      const p1 = "00".repeat(20);
      const p2 = "02".repeat(20);
      const m1 = "f7".repeat(20);
      const m2 = "f8".repeat(20);

      // d1: valid pass #1 via asg1 -> overtaken by rev2 asg2 -> unapplied pass #2 via asg1 -> asg2 aborted
      const d1 = db.submitDeliverableRevision({ worker_id: dev1.id, source_oid: c1, submit_seq: 1 });
      const asg1 = db.openWorkerAssignment({ worker_id: rev1.id, target_deliverable_id: d1.id, trigger_seq: 2 });
      db.openWorkerAssignment({ worker_id: rev2.id, target_deliverable_id: d1.id, trigger_seq: 3 });
      db.abortOpenAssignments(swarm.id, { worker_id: rev2.id, result_kind: "cancelled" });

      // d2: sole unique review via asgSingle (separate verifier rev3) -> must become 1
      const d2 = db.submitDeliverableRevision({ worker_id: dev2.id, source_oid: c2, submit_seq: 4 });
      const asgSingle = db.openWorkerAssignment({ worker_id: rev3.id, target_deliverable_id: d2.id, trigger_seq: 5 });

      // d3: merged with 2 reviews in epoch where rev-cited-3 is referenced by worker_merges.review_id -> cited=1, uncited=0
      const d3 = db.submitDeliverableRevision({ worker_id: dev3.id, source_oid: c3, submit_seq: 6 });
      const asgM1 = db.openWorkerAssignment({ worker_id: rev1.id, target_deliverable_id: d3.id, trigger_seq: 7 });
      const asgM2 = db.openWorkerAssignment({ worker_id: rev2.id, target_deliverable_id: d3.id, trigger_seq: 8 });

      db.close();
      dbClosed = true;

      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec(`
          ALTER TABLE worker_deliverables DROP COLUMN origin;
          ALTER TABLE worker_delivery_reviews DROP COLUMN applied_to_state;
        `);
        // d1: first valid pass #1 (board_seq=10), then later unapplied pass #2 (board_seq=11) after aborted competition
        raw
          .prepare(
            `INSERT INTO worker_delivery_reviews (
               id, swarm_id, deliverable_id, assignment_id, reviewed_oid, review_epoch,
               decision, reviewer_worker_id, turn_id, board_seq, verification_json, created_at
             ) VALUES ('rev-first-1', ?, ?, ?, ?, 1, 'pass', ?, NULL, 10, NULL, 1000)`,
          )
          .run(swarm.id, d1.id, asg1.id, c1, rev1.id);
        raw
          .prepare(
            `INSERT INTO worker_delivery_reviews (
               id, swarm_id, deliverable_id, assignment_id, reviewed_oid, review_epoch,
               decision, reviewer_worker_id, turn_id, board_seq, verification_json, created_at
             ) VALUES ('rev-second-unapplied-1', ?, ?, ?, ?, 1, 'pass', ?, NULL, 11, NULL, 2000)`,
          )
          .run(swarm.id, d1.id, asg1.id, c1, rev1.id);
        raw.prepare(`UPDATE worker_deliverables SET state = 'approved' WHERE id = ?`).run(d1.id);

        // d2: sole valid review backed by active assignment
        raw
          .prepare(
            `INSERT INTO worker_delivery_reviews (
               id, swarm_id, deliverable_id, assignment_id, reviewed_oid, review_epoch,
               decision, reviewer_worker_id, turn_id, board_seq, verification_json, created_at
             ) VALUES ('rev-sole-2', ?, ?, ?, ?, 1, 'pass', ?, NULL, 12, NULL, 2500)`,
          )
          .run(swarm.id, d2.id, asgSingle.id, c2, rev3.id);
        raw.prepare(`UPDATE worker_deliverables SET state = 'approved' WHERE id = ?`).run(d2.id);

        // d3: multi-review epoch where worker_merges explicitly cites rev-cited-3
        raw
          .prepare(
            `INSERT INTO worker_delivery_reviews (
               id, swarm_id, deliverable_id, assignment_id, reviewed_oid, review_epoch,
               decision, reviewer_worker_id, turn_id, board_seq, verification_json, created_at
             ) VALUES ('rev-cited-3', ?, ?, ?, ?, 1, 'pass', ?, NULL, 14, NULL, 3000)`,
          )
          .run(swarm.id, d3.id, asgM1.id, c3, rev1.id);
        raw
          .prepare(
            `INSERT INTO worker_delivery_reviews (
               id, swarm_id, deliverable_id, assignment_id, reviewed_oid, review_epoch,
               decision, reviewer_worker_id, turn_id, board_seq, verification_json, created_at
             ) VALUES ('rev-extra-3', ?, ?, ?, ?, 1, 'pass', ?, NULL, 15, NULL, 3100)`,
          )
          .run(swarm.id, d3.id, asgM2.id, c3, rev2.id);
        raw.prepare(`UPDATE worker_deliverables SET state = 'merged', closed_at = 3200 WHERE id = ?`).run(d3.id);
        raw
          .prepare(
            `INSERT INTO worker_merges (
               id, swarm_id, worker_id, deliverable_id, repo_key, target_ref,
               source_oid, target_before_oid, merge_oid, parent1_oid, parent2_oid,
               review_id, board_seq, origin, evidence_quality, created_at
             ) VALUES ('mrg-leg-3', ?, ?, ?, '/tmp/repo-cmig', 'refs/heads/main', ?, ?, ?, ?, ?, 'rev-cited-3', 16, 'engine', 'verified', 3200)`,
          )
          .run(swarm.id, dev3.id, d3.id, c3, p2, m2, p2, c3);
      } finally {
        raw.close();
      }

      const migrated = new PolySwarmDB(path.dirname(dbPath));
      try {
        // Multi-review (d1, epoch 1) with no explicit merge.review_id conservatively leaves BOTH at 0
        const revs1 = migrated.listDeliverableReviews(d1.id);
        assert.equal(revs1.find((r) => r.id === "rev-first-1")?.applied_to_state, 0);
        assert.equal(revs1.find((r) => r.id === "rev-second-unapplied-1")?.applied_to_state, 0);

        for (const revId of ["rev-first-1", "rev-second-unapplied-1"]) {
          assert.throws(() => {
            migrated.recordDeliverableMerge({
              worker_id: dev1.id,
              deliverable_id: d1.id,
              repo_key: "/tmp/repo-cmig",
              target_ref: "refs/heads/main",
              source_oid: c1,
              target_before_oid: p1,
              merge_oid: m1,
              parent1_oid: p1,
              parent2_oid: c1,
              review_id: revId,
            });
          }, /ineffective audit-only review.*applied_to_state=0/);
        }

        // Single valid un-overtaken review on d2 is promoted to 1
        assert.equal(migrated.listDeliverableReviews(d2.id).find((r) => r.id === "rev-sole-2")?.applied_to_state, 1);

        // Merge-cited rev-cited-3 is promoted to 1 while extra competing review stays 0
        const revs3 = migrated.listDeliverableReviews(d3.id);
        assert.equal(revs3.find((r) => r.id === "rev-cited-3")?.applied_to_state, 1);
        assert.equal(revs3.find((r) => r.id === "rev-extra-3")?.applied_to_state, 0);
      } finally {
        migrated.close();
      }
    } finally {
      if (!dbClosed) db.close();
    }
  });

  it("prevents invalidated assignments from claiming backfill board_seq placeholders while letting later active ones upgrade", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "No Hijack Placeholder", repo_root: "/tmp/repo-nohijack", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-nohijack/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const rev = db.addWorker({
        swarm_id: swarm.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-nohijack", review_of: "dev",
      });

      const c1 = "b7".repeat(20);
      const subMsg = db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "dev",
        tag: "done",
        text: `@coordinator [done] commit ${c1}`,
      }).message;
      const d1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: subMsg.seq });
      const asgA = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d1.id, trigger_seq: subMsg.seq });
      const asgB = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d1.id, trigger_seq: subMsg.seq });

      const passMsg = db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "rev",
        tag: "review_pass",
        text: `@dev [review_pass] commit: ${c1}`,
      }).message;

      db.backfillHistoricalLifecycle(swarm.id);
      const before = db.listDeliverableReviews(d1.id)[0]!;
      assert.equal(before.assignment_id, null);
      assert.equal(before.applied_to_state, 0);
      assert.equal((JSON.parse(before.verification_json!) as { backfill?: boolean }).backfill, true);

      // Replay with superseded assignment A must NOT strip backfill marker or bind assignment_id
      const rejectedA = db.recordDeliveryReview({
        deliverable_id: d1.id,
        assignment_id: asgA.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev.id,
        board_seq: passMsg.seq,
      });
      assert.equal(rejectedA.appliedToDeliverableState, false);
      assert.equal(rejectedA.deliverable.state, "submitted");
      assert.equal(rejectedA.review.assignment_id, null);
      assert.equal(rejectedA.review.applied_to_state, 0);
      assert.equal((JSON.parse(rejectedA.review.verification_json!) as { backfill?: boolean }).backfill, true);

      // Active assignment B still succeeds cleanly against the untouched placeholder
      const upgradedB = db.recordDeliveryReview({
        deliverable_id: d1.id,
        assignment_id: asgB.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev.id,
        board_seq: passMsg.seq,
      });
      assert.equal(upgradedB.appliedToDeliverableState, true);
      assert.equal(upgradedB.review.assignment_id, asgB.id);
      assert.equal(upgradedB.review.applied_to_state, 1);
      assert.equal(upgradedB.deliverable.state, "approved");
    } finally {
      db.close();
    }
  });

  it("blocks upgrading applied/merge-referenced reviews and rejects cross-author board_seq rebinding", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Protect Applied & Author", repo_root: "/tmp/repo-prot2", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-prot2/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const other = db.addWorker({
        swarm_id: swarm.id, name: "other", role: "author", capability: "author", backend: "cursor",
        workspace_mode: "share", workspace_path: "/tmp/repo-prot2/.wt/other", worktree_branch: "poly-swarm/1/other",
      });
      const rev = db.addWorker({
        swarm_id: swarm.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-prot2", review_of: "dev",
      });

      const c1 = "c7".repeat(20);
      const c2 = "d7".repeat(20);
      const p1 = "01".repeat(20);
      const m1 = "e7".repeat(20);

      // Case A: applied_to_state=1 & merge-referenced historical C1 review must NEVER be re-bound to live resubmission
      const bfPassMsg = db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "rev",
        tag: "review_pass",
        text: `@dev [review_pass] commit: ${c1}`,
      }).message;
      db.insertDispatchEdge({
        swarm_id: swarm.id,
        from_node: dev.name,
        to_node: "repo",
        kind: "merge",
        label: "historical merge",
        meta: { ok: true, merged_commit: m1.slice(0, 8) },
      });
      db.backfillHistoricalLifecycle(swarm.id, () => ({
        merge_oid: m1,
        parent1_oid: p1,
        parent2_oid: c1,
        target_before_oid: p1,
        source_oid: c1,
        target_ref: "refs/heads/main",
        evidence_quality: "verified",
      }));

      const mergeBefore = db.listSwarmMerges(swarm.id)[0]!;
      const bfRevId = mergeBefore.review_id!;
      const bfDelivId = mergeBefore.deliverable_id;
      assert.ok(bfRevId);

      const liveC1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: 10 });
      const liveAsg = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: liveC1.id, trigger_seq: 11 });
      assert.throws(() => {
        db.recordDeliveryReview({
          deliverable_id: liveC1.id,
          assignment_id: liveAsg.id,
          reviewed_oid: c1,
          review_epoch: 1,
          decision: "pass",
          reviewer_worker_id: rev.id,
          board_seq: bfPassMsg.seq,
        });
      }, /Conflicting delivery review/);

      assert.equal(db.getOpenDeliverable(dev.id)?.state, "submitted");
      assert.equal(db.listSwarmMerges(swarm.id)[0]?.review_id, bfRevId);
      assert.equal(db.listDeliverableReviews(bfDelivId).find((r) => r.id === bfRevId)?.deliverable_id, bfDelivId);

      // Case B: unpinned backfill review for @dev must NEVER be re-bound to @other's deliverable
      const otherDeliv = db.submitDeliverableRevision({ worker_id: other.id, source_oid: c2, submit_seq: 20 });
      const otherAsg = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: otherDeliv.id, trigger_seq: 21 });
      const devUnpinnedMsg = db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "rev",
        tag: "review_pass",
        text: "@dev [review_pass] LGTM for dev only",
      }).message;
      db.backfillHistoricalLifecycle(swarm.id);

      assert.throws(() => {
        db.recordDeliveryReview({
          deliverable_id: otherDeliv.id,
          assignment_id: otherAsg.id,
          reviewed_oid: c2,
          review_epoch: 1,
          decision: "pass",
          reviewer_worker_id: rev.id,
          board_seq: devUnpinnedMsg.seq,
        });
      }, /Conflicting delivery review/);

      assert.equal(db.getOpenDeliverable(other.id)?.state, "submitted");
      const devUnpinnedDeliv = db.listWorkerDeliverables(dev.id).find((d) => d.source_oid === `legacy-review-${devUnpinnedMsg.seq}`)!;
      const devUnpinnedRev = db.listDeliverableReviews(devUnpinnedDeliv.id)[0]!;
      assert.equal(devUnpinnedRev.assignment_id, null);
      assert.equal(devUnpinnedRev.applied_to_state, 0);
      assert.equal((JSON.parse(devUnpinnedRev.verification_json!) as { backfill?: boolean }).backfill, true);
    } finally {
      db.close();
    }
  });

  it("rejects upgrading prior-epoch or pre-submit/pre-trigger board_seq messages into later deliverables or assignments", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Seq Ordering Guard", repo_root: "/tmp/repo-seqord", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-seqord/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const rev = db.addWorker({
        swarm_id: swarm.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-seqord", review_of: "dev",
      });

      const c1 = "e8".repeat(20);
      const c2 = "e9".repeat(20);
      const p1 = "00".repeat(20);
      const m1 = "fa".repeat(20);

      // Subcase A (#725 #2): epoch 1 pass at seq=2 -> epoch 1 fail -> resubmit same SHA at seq=4 + epoch 2 task -> backfill -> replay seq=2 rejected
      const sub1 = db.postBoardMessage({
        swarm_id: swarm.id, sender: "dev", tag: "done", text: `@coordinator [done] commit ${c1}`,
      }).message;
      const d1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: sub1.seq });
      const epoch1PassMsg = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] commit: ${c1}`,
      }).message; // seq=2 (before epoch 2!)
      const epoch1FailMsg = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_fail", text: `@dev [review_fail] commit: ${c1}`,
      }).message; // seq=3
      db.recordDeliveryReview({
        deliverable_id: d1.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "fail",
        reviewer_worker_id: rev.id,
        board_seq: epoch1FailMsg.seq,
      });

      const sub2Msg = db.postBoardMessage({
        swarm_id: swarm.id, sender: "dev", tag: "done", text: `@coordinator [done] resubmit ${c1}`,
      }).message; // seq=4
      const d1Epoch2 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: sub2Msg.seq });
      assert.equal(d1Epoch2.review_epoch, 2);
      const asgEpoch2 = db.openWorkerAssignment({
        worker_id: rev.id,
        target_deliverable_id: d1Epoch2.id,
        trigger_seq: sub2Msg.seq,
      });

      db.backfillHistoricalLifecycle(swarm.id);

      assert.throws(() => {
        db.recordDeliveryReview({
          deliverable_id: d1Epoch2.id,
          assignment_id: asgEpoch2.id,
          reviewed_oid: c1,
          review_epoch: 2,
          decision: "pass",
          reviewer_worker_id: rev.id,
          board_seq: epoch1PassMsg.seq,
        });
      }, /Conflicting delivery review/);

      assert.equal(db.getOpenDeliverable(dev.id)?.state, "submitted");
      const oldRev = db.listDeliverableReviews(d1Epoch2.id).find((r) => r.board_seq === epoch1PassMsg.seq)!;
      assert.equal(oldRev.applied_to_state, 0);
      assert.throws(() => {
        db.recordDeliverableMerge({
          worker_id: dev.id,
          deliverable_id: d1Epoch2.id,
          repo_key: "/tmp/repo-seqord",
          target_ref: "refs/heads/main",
          source_oid: c1,
          target_before_oid: p1,
          merge_oid: m1,
          parent1_oid: p1,
          parent2_oid: c1,
          review_id: oldRev.id,
        });
      }, /stale review|ineffective audit-only review/);

      // Subcase B: even within review_epoch=1, pre-submit / pre-trigger unpinned message cannot claim later submission c2
      db.disposeOpenDeliverable({ worker_id: dev.id, state: "discarded", reason: "reset" });
      const staleUnpinned = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_pass", text: "@dev [review_pass] stale LGTM",
      }).message;
      const subC2Msg = db.postBoardMessage({
        swarm_id: swarm.id, sender: "dev", tag: "done", text: `@coordinator [done] commit ${c2}`,
      }).message;
      const d2 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c2, submit_seq: subC2Msg.seq });
      const asgC2 = db.openWorkerAssignment({
        worker_id: rev.id,
        target_deliverable_id: d2.id,
        trigger_seq: subC2Msg.seq,
      });

      db.backfillHistoricalLifecycle(swarm.id);
      assert.throws(() => {
        db.recordDeliveryReview({
          deliverable_id: d2.id,
          assignment_id: asgC2.id,
          reviewed_oid: c2,
          review_epoch: 1,
          decision: "pass",
          reviewer_worker_id: rev.id,
          board_seq: staleUnpinned.seq,
        });
      }, /Conflicting delivery review/);
      assert.equal(db.getOpenDeliverable(dev.id)?.state, "submitted");
    } finally {
      db.close();
    }
  });

  it("blocks first-time entry of prior-epoch messages without backfill, blocks cancelled/failed turn reuse, and keeps un-cited legacy merged reviews at 0", () => {
    const db = makeDb();
    const { dbPath } = db;
    let dbClosed = false;
    try {
      // Subcase 1 (#729 #1): WITHOUT any prior backfill, first-time recording of seq=2 against epoch-2 resubmission throws
      const s1 = db.createSwarm({ title: "No Backfill Seq Guard", repo_root: "/tmp/repo-nobf", base_branch: "main" });
      const dev1 = db.addWorker({
        swarm_id: s1.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-nobf/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const rev1 = db.addWorker({
        swarm_id: s1.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-nobf", review_of: "dev",
      });
      const c1 = "f1".repeat(20);
      const sub1 = db.postBoardMessage({ swarm_id: s1.id, sender: "dev", tag: "done", text: `@coordinator [done] ${c1}` }).message;
      const d1 = db.submitDeliverableRevision({ worker_id: dev1.id, source_oid: c1, submit_seq: sub1.seq });
      const oldPass = db.postBoardMessage({ swarm_id: s1.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] commit: ${c1}` }).message;
      const failMsg = db.postBoardMessage({ swarm_id: s1.id, sender: "rev", tag: "review_fail", text: `@dev [review_fail] commit: ${c1}` }).message;
      db.recordDeliveryReview({
        deliverable_id: d1.id, reviewed_oid: c1, review_epoch: 1, decision: "fail", reviewer_worker_id: rev1.id, board_seq: failMsg.seq,
      });
      const sub2 = db.postBoardMessage({ swarm_id: s1.id, sender: "dev", tag: "done", text: `@coordinator [done] resubmit ${c1}` }).message;
      const d1Ep2 = db.submitDeliverableRevision({ worker_id: dev1.id, source_oid: c1, submit_seq: sub2.seq });
      const asgEp2 = db.openWorkerAssignment({ worker_id: rev1.id, target_deliverable_id: d1Ep2.id, trigger_seq: sub2.seq });

      assert.throws(() => {
        db.recordDeliveryReview({
          deliverable_id: d1Ep2.id,
          assignment_id: asgEp2.id,
          reviewed_oid: c1,
          review_epoch: 2,
          decision: "pass",
          reviewer_worker_id: rev1.id,
          board_seq: oldPass.seq,
        });
      }, /Conflicting delivery review.*predates/);
      assert.equal(db.getOpenDeliverable(dev1.id)?.state, "submitted");
      assert.equal(db.listDeliverableReviews(d1Ep2.id).some((r) => r.board_seq === oldPass.seq), false);

      // Subcase 2 (#729 #2): Cancelled turn-1 pass backfilled -> retry turn-2 on same trigger_seq cannot claim or overwrite turn-1
      const s2 = db.createSwarm({ title: "Turn Ownership Guard", repo_root: "/tmp/repo-turng", base_branch: "main" });
      const dev2 = db.addWorker({
        swarm_id: s2.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-turng/.wt/dev", worktree_branch: "poly-swarm/2/dev",
      });
      const rev2 = db.addWorker({
        swarm_id: s2.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-turng", review_of: "dev",
      });
      const c2 = "f2".repeat(20);
      const subMsg2 = db.postBoardMessage({ swarm_id: s2.id, sender: "dev", tag: "done", text: `@coordinator [done] ${c2}` }).message;
      const d2 = db.submitDeliverableRevision({ worker_id: dev2.id, source_oid: c2, submit_seq: subMsg2.seq });
      db.openWorkerAssignment({ worker_id: rev2.id, target_deliverable_id: d2.id, trigger_seq: subMsg2.seq });
      const t1 = db.createTurn({
        swarm_id: s2.id, worker_name: "rev", backend: "grok", mode: "readonly", trigger_seq: subMsg2.seq, prompt_preview: "r1",
      });
      const t1PassMsg = db.postBoardMessage({
        swarm_id: s2.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] commit: ${c2}`, turn_id: t1.id,
      }).message;
      db.completeTurn(t1.id, { status: "cancelled", error_kind: "cancelled", duration_ms: 20, tool_calls_count: 1 });
      db.abortOpenAssignments(s2.id, { worker_id: rev2.id, result_kind: "cancelled" });

      db.backfillHistoricalLifecycle(s2.id);
      const bfAuditRow = db.listDeliverableReviews(d2.id)[0]!;
      assert.equal(bfAuditRow.turn_id, t1.id);
      assert.equal(bfAuditRow.applied_to_state, 0);
      assert.equal(db.getOpenDeliverable(dev2.id)?.state, "submitted");

      // Retry turn-2 on same trigger_seq attempts to claim t1PassMsg.seq with turn_id = t2.id
      const asgRetry = db.openWorkerAssignment({ worker_id: rev2.id, target_deliverable_id: d2.id, trigger_seq: subMsg2.seq });
      const t2 = db.createTurn({
        swarm_id: s2.id, worker_name: "rev", backend: "grok", mode: "readonly", trigger_seq: subMsg2.seq, prompt_preview: "r2",
      });
      assert.throws(() => {
        db.recordDeliveryReview({
          deliverable_id: d2.id,
          assignment_id: asgRetry.id,
          reviewed_oid: c2,
          review_epoch: 1,
          decision: "pass",
          reviewer_worker_id: rev2.id,
          turn_id: t2.id,
          board_seq: t1PassMsg.seq,
        });
      }, /Conflicting delivery review/);
      assert.equal(db.getOpenDeliverable(dev2.id)?.state, "submitted");
      const unchangedRow = db.listDeliverableReviews(d2.id)[0]!;
      assert.equal(unchangedRow.turn_id, t1.id);
      assert.equal(unchangedRow.assignment_id, null);
      assert.equal(unchangedRow.applied_to_state, 0);

      // Even a completed turn's placeholder cannot be silently reassigned onto a different turn_id
      const c3 = "f3".repeat(20);
      const subMsg3 = db.postBoardMessage({ swarm_id: s2.id, sender: "dev", tag: "done", text: `@coordinator [done] ${c3}` }).message;
      const d3 = db.submitDeliverableRevision({ worker_id: dev2.id, source_oid: c3, submit_seq: subMsg3.seq });
      const tOk = db.createTurn({
        swarm_id: s2.id, worker_name: "rev", backend: "grok", mode: "readonly", trigger_seq: subMsg3.seq, prompt_preview: "ok",
      });
      const tOkPassMsg = db.postBoardMessage({
        swarm_id: s2.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] commit: ${c3}`, turn_id: tOk.id,
      }).message;
      db.completeTurn(tOk.id, { status: "completed", error_kind: "none", duration_ms: 20, tool_calls_count: 1 });
      db.backfillHistoricalLifecycle(s2.id);
      const asgOtherTurn = db.openWorkerAssignment({ worker_id: rev2.id, target_deliverable_id: d3.id, trigger_seq: subMsg3.seq });
      assert.throws(() => {
        db.recordDeliveryReview({
          deliverable_id: d3.id,
          assignment_id: asgOtherTurn.id,
          reviewed_oid: c3,
          review_epoch: 1,
          decision: "pass",
          reviewer_worker_id: rev2.id,
          turn_id: t2.id,
          board_seq: tOkPassMsg.seq,
        });
      }, /Conflicting delivery review/);
      assert.equal(db.listDeliverableReviews(d3.id)[0]?.turn_id, tOk.id);

      // Subcase 3 (#729 suggestion): un-cited merged deliverable (review_id=NULL) stays applied_to_state=0 on migration
      const s3 = db.createSwarm({ title: "Uncited Merged Legacy", repo_root: "/tmp/repo-umrg", base_branch: "main" });
      const dev3 = db.addWorker({
        swarm_id: s3.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-umrg/.wt/dev", worktree_branch: "poly-swarm/3/dev",
      });
      const rev3 = db.addWorker({
        swarm_id: s3.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-umrg", review_of: "dev",
      });
      const cm = "f4".repeat(20);
      const pm = "04".repeat(20);
      const mm = "f5".repeat(20);
      const dUnCited = db.submitDeliverableRevision({ worker_id: dev3.id, source_oid: cm, submit_seq: 1 });
      const asgUnCited = db.openWorkerAssignment({ worker_id: rev3.id, target_deliverable_id: dUnCited.id, trigger_seq: 2 });

      db.close();
      dbClosed = true;

      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec(`
          ALTER TABLE worker_deliverables DROP COLUMN origin;
          ALTER TABLE worker_delivery_reviews DROP COLUMN applied_to_state;
        `);
        const now = Date.now();
        raw
          .prepare(
            `INSERT INTO worker_delivery_reviews (
               id, swarm_id, deliverable_id, assignment_id, reviewed_oid, review_epoch,
               decision, reviewer_worker_id, turn_id, board_seq, verification_json, created_at
             ) VALUES ('rev-uncited-merged', ?, ?, ?, ?, 1, 'pass', ?, NULL, 900, NULL, ?)`,
          )
          .run(s3.id, dUnCited.id, asgUnCited.id, cm, rev3.id, now);
        raw.prepare(`UPDATE worker_deliverables SET state = 'merged', closed_at = ? WHERE id = ?`).run(now, dUnCited.id);
        raw
          .prepare(
            `INSERT INTO worker_merges (
               id, swarm_id, worker_id, deliverable_id, repo_key, target_ref,
               source_oid, target_before_oid, merge_oid, parent1_oid, parent2_oid,
               review_id, board_seq, origin, evidence_quality, created_at
             ) VALUES ('mrg-uncited', ?, ?, ?, '/tmp/repo-umrg', 'refs/heads/main', ?, ?, ?, ?, ?, NULL, 901, 'engine', 'verified', ?)`,
          )
          .run(s3.id, dev3.id, dUnCited.id, cm, pm, mm, pm, cm, now);
      } finally {
        raw.close();
      }

      const migrated = new PolySwarmDB(path.dirname(dbPath));
      try {
        const uncitedRev = migrated.listDeliverableReviews(dUnCited.id).find((r) => r.id === "rev-uncited-merged");
        assert.equal(uncitedRev?.applied_to_state, 0);
      } finally {
        migrated.close();
      }
    } finally {
      if (!dbClosed) db.close();
    }
  });

  it("rejects merges backed by turns that were later cancelled/failed or still running, and rejects claiming prior completed turn_id onto a new assignment", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Turn Finality & Binding", repo_root: "/tmp/repo-turnfin", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-turnfin/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const rev = db.addWorker({
        swarm_id: swarm.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-turnfin", review_of: "dev",
      });

      const c1 = "e1".repeat(20);
      const p1 = "00".repeat(20);
      const m1 = "a1".repeat(20);

      // Case 1 (#738 #1): Review recorded while turn-run is 'running', then turn-run becomes 'cancelled' -> merge MUST reject
      const sub1 = db.postBoardMessage({ swarm_id: swarm.id, sender: "dev", tag: "done", text: `@coordinator [done] ${c1}` }).message;
      const d1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: sub1.seq });
      const asgRun = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d1.id, trigger_seq: sub1.seq });
      const turnRun = db.createTurn({
        swarm_id: swarm.id, worker_name: "rev", backend: "grok", mode: "readonly", trigger_seq: sub1.seq, prompt_preview: "run review",
      });
      const passMsg1 = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] commit: ${c1}`, turn_id: turnRun.id,
      }).message;

      const recordedDuringRun = db.recordDeliveryReview({
        deliverable_id: d1.id,
        assignment_id: asgRun.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev.id,
        turn_id: turnRun.id,
        board_seq: passMsg1.seq,
      });
      assert.equal(recordedDuringRun.appliedToDeliverableState, true);

      // Even while turn is still 'running', merge cannot proceed without 'completed'
      assert.throws(() => {
        db.recordDeliverableMerge({
          worker_id: dev.id, deliverable_id: d1.id, repo_key: "/tmp/repo-turnfin", target_ref: "refs/heads/main",
          source_oid: c1, target_before_oid: p1, merge_oid: m1, parent1_oid: p1, parent2_oid: c1,
          review_id: recordedDuringRun.review.id,
        });
      }, /has status 'running'/);

      // After turn is cancelled, merge MUST still reject
      db.completeTurn(turnRun.id, { status: "cancelled", error_kind: "cancelled", duration_ms: 25, tool_calls_count: 1 });
      assert.throws(() => {
        db.recordDeliverableMerge({
          worker_id: dev.id, deliverable_id: d1.id, repo_key: "/tmp/repo-turnfin", target_ref: "refs/heads/main",
          source_oid: c1, target_before_oid: p1, merge_oid: m1, parent1_oid: p1, parent2_oid: c1,
          review_id: recordedDuringRun.review.id,
        });
      }, /has status 'cancelled'/);

      // Case 2 (#738 #2): Assignment A's completed turn-a emits pass & is backfilled; later Assignment B opens with same trigger_seq
      // Replaying with turn-a + Assignment B MUST reject (cannot bind Assignment A's turn onto Assignment B)
      const c2 = "e2".repeat(20);
      const m2 = "a2".repeat(20);
      const sub2 = db.postBoardMessage({ swarm_id: swarm.id, sender: "dev", tag: "done", text: `@coordinator [done] ${c2}` }).message;
      const d2 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c2, submit_seq: sub2.seq });
      const asgA = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d2.id, trigger_seq: sub2.seq });
      const turnA = db.createTurn({
        swarm_id: swarm.id, worker_name: "rev", backend: "grok", mode: "readonly", trigger_seq: sub2.seq, prompt_preview: "asgA review",
      });
      const passMsg2 = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] commit: ${c2}`, turn_id: turnA.id,
      }).message;
      db.completeTurn(turnA.id, { status: "completed", error_kind: "none", duration_ms: 25, tool_calls_count: 1 });

      db.backfillHistoricalLifecycle(swarm.id);
      const asgB = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d2.id, trigger_seq: sub2.seq });
      assert.equal(
        db.listSwarmAssignments(swarm.id, { worker_id: rev.id }).find((a) => a.id === asgA.id)?.state,
        "superseded",
      );

      assert.throws(() => {
        db.recordDeliveryReview({
          deliverable_id: d2.id,
          assignment_id: asgB.id,
          reviewed_oid: c2,
          review_epoch: 1,
          decision: "pass",
          reviewer_worker_id: rev.id,
          turn_id: turnA.id,
          board_seq: passMsg2.seq,
        });
      }, /Conflicting delivery review/);

      assert.equal(db.getOpenDeliverable(dev.id)?.state, "submitted");
      const bfRev2 = db.listDeliverableReviews(d2.id)[0]!;
      assert.equal(bfRev2.assignment_id, null);
      assert.equal(bfRev2.applied_to_state, 0);
      assert.throws(() => {
        db.recordDeliverableMerge({
          worker_id: dev.id, deliverable_id: d2.id, repo_key: "/tmp/repo-turnfin", target_ref: "refs/heads/main",
          source_oid: c2, target_before_oid: p1, merge_oid: m2, parent1_oid: p1, parent2_oid: c2,
          review_id: bfRev2.id,
        });
      }, /ineffective audit-only review.*applied_to_state=0/);
    } finally {
      db.close();
    }
  });

  it("uses explicit turn.assignment_id to protect assignment B on backfill and rejects same-ms unlinked or prior turns", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Explicit Turn Assignment", repo_root: "/tmp/repo-expta", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-expta/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const rev = db.addWorker({
        swarm_id: swarm.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-expta", review_of: "dev",
      });

      const p1 = "00".repeat(20);

      // Case 1 (#743 #1): A (no turn started) superseded by B on same trigger_seq -> B completes turnB -> backfill -> B records review cleanly
      const c1 = "a5".repeat(20);
      const m1 = "b5".repeat(20);
      const sub1 = db.postBoardMessage({ swarm_id: swarm.id, sender: "dev", tag: "done", text: `@coordinator [done] ${c1}` }).message;
      const d1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: sub1.seq });
      const asgA = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d1.id, trigger_seq: sub1.seq });
      const asgB = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d1.id, trigger_seq: sub1.seq });

      const turnB = db.createTurn({
        swarm_id: swarm.id, worker_name: "rev", backend: "grok", mode: "readonly",
        trigger_seq: sub1.seq, assignment_id: asgB.id, prompt_preview: "B review",
      });
      assert.equal(turnB.assignment_id, asgB.id);
      const passMsg1 = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] commit: ${c1}`, turn_id: turnB.id,
      }).message;
      db.completeTurn(turnB.id, { status: "completed", error_kind: "none", duration_ms: 15, tool_calls_count: 1 });

      // Backfill BEFORE B records its review must NOT bind turnB to superseded asgA or create rival assignment above asgB
      db.backfillHistoricalLifecycle(swarm.id);
      const assignmentsAfterBf = db.listSwarmAssignments(swarm.id, { worker_id: rev.id });
      assert.equal(assignmentsAfterBf.find((a) => a.id === asgA.id)?.result_turn_id, null);
      assert.equal(assignmentsAfterBf.find((a) => a.id === asgB.id)?.state, "active");

      const recordedB = db.recordDeliveryReview({
        deliverable_id: d1.id,
        assignment_id: asgB.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev.id,
        turn_id: turnB.id,
        board_seq: passMsg1.seq,
      });
      assert.equal(recordedB.appliedToDeliverableState, true);
      assert.equal(recordedB.review.applied_to_state, 1);
      assert.equal(recordedB.deliverable.state, "approved");

      const merged1 = db.recordDeliverableMerge({
        worker_id: dev.id, deliverable_id: d1.id, repo_key: "/tmp/repo-expta", target_ref: "refs/heads/main",
        source_oid: c1, target_before_oid: p1, merge_oid: m1, parent1_oid: p1, parent2_oid: c1,
        review_id: recordedB.review.id, board_seq: passMsg1.seq + 1,
      });
      assert.equal(merged1.deliverable.state, "merged");

      // Also verify legacy/unlinked turnB (assignment_id=null) is NOT misbound to superseded asgA during backfill either
      const c1b = "a6".repeat(20);
      const sub1b = db.postBoardMessage({ swarm_id: swarm.id, sender: "dev", tag: "done", text: `@coordinator [done] ${c1b}` }).message;
      const d1b = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1b, submit_seq: sub1b.seq });
      const asgA2 = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d1b.id, trigger_seq: sub1b.seq });
      const asgB2 = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d1b.id, trigger_seq: sub1b.seq });
      const turnB2 = db.createTurn({
        swarm_id: swarm.id, worker_name: "rev", backend: "grok", mode: "readonly",
        trigger_seq: sub1b.seq, prompt_preview: "unlinked B2",
      });
      const raw = new DatabaseSync(db.dbPath);
      try {
        // Ensure turnB2 is strictly newer than asgB2.created_at while unlinked (simulating async turn start)
        raw.prepare(`UPDATE turns SET started_at = ? WHERE id = ?`).run(asgB2.created_at + 5, turnB2.id);
      } finally {
        raw.close();
      }
      const passMsg1b = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] commit: ${c1b}`, turn_id: turnB2.id,
      }).message;
      db.completeTurn(turnB2.id, { status: "completed", error_kind: "none", duration_ms: 10, tool_calls_count: 1 });
      db.backfillHistoricalLifecycle(swarm.id);
      assert.equal(
        db.listSwarmAssignments(swarm.id, { worker_id: rev.id }).find((a) => a.id === asgA2.id)?.result_turn_id,
        null,
      );
      const recordedB2 = db.recordDeliveryReview({
        deliverable_id: d1b.id,
        assignment_id: asgB2.id,
        reviewed_oid: c1b,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev.id,
        turn_id: turnB2.id,
        board_seq: passMsg1b.seq,
      });
      assert.equal(recordedB2.appliedToDeliverableState, true);
      db.disposeOpenDeliverable({ worker_id: dev.id, state: "discarded", reason: "next subcase" });

      // Case 2 (#743 #2): Same-millisecond unlinked or A-owned turnA finishes AFTER B supersedes A -> MUST NOT claim onto B
      const c2 = "c5".repeat(20);
      const m2 = "d5".repeat(20);
      const sub2 = db.postBoardMessage({ swarm_id: swarm.id, sender: "dev", tag: "done", text: `@coordinator [done] ${c2}` }).message;
      const d2 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c2, submit_seq: sub2.seq });
      const asgOld = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d2.id, trigger_seq: sub2.seq });
      const turnOldUnlinked = db.createTurn({
        swarm_id: swarm.id, worker_name: "rev", backend: "grok", mode: "readonly",
        trigger_seq: sub2.seq, prompt_preview: "A unlinked same ms",
      });
      const asgNew = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d2.id, trigger_seq: sub2.seq });
      // Align started_at to exact same millisecond as asgNew.created_at so we prove <= same-ms guard works!
      const rawSameMs = new DatabaseSync(db.dbPath);
      try {
        rawSameMs
          .prepare(`UPDATE turns SET started_at = ? WHERE id = ?`)
          .run(asgNew.created_at, turnOldUnlinked.id);
      } finally {
        rawSameMs.close();
      }
      const passMsgOld = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] commit: ${c2}`, turn_id: turnOldUnlinked.id,
      }).message;
      db.completeTurn(turnOldUnlinked.id, { status: "completed", error_kind: "none", duration_ms: 5, tool_calls_count: 1 });

      // First-time entry (NO backfill beforehand) trying to pass turnOldUnlinked + asgNew MUST throw
      assert.throws(() => {
        db.recordDeliveryReview({
          deliverable_id: d2.id,
          assignment_id: asgNew.id,
          reviewed_oid: c2,
          review_epoch: 1,
          decision: "pass",
          reviewer_worker_id: rev.id,
          turn_id: turnOldUnlinked.id,
          board_seq: passMsgOld.seq,
        });
      }, /Conflicting delivery review/);
      assert.equal(db.getOpenDeliverable(dev.id)?.state, "submitted");

      // Even if turnA had explicit assignment_id: asgOld.id, asgNew cannot claim it
      const turnExplicitOld = db.createTurn({
        swarm_id: swarm.id, worker_name: "rev", backend: "grok", mode: "readonly",
        trigger_seq: sub2.seq, assignment_id: asgOld.id, prompt_preview: "A explicit",
      });
      const passMsgExplicitOld = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] commit: ${c2}`, turn_id: turnExplicitOld.id,
      }).message;
      db.completeTurn(turnExplicitOld.id, { status: "completed", error_kind: "none", duration_ms: 5, tool_calls_count: 1 });
      assert.throws(() => {
        db.recordDeliveryReview({
          deliverable_id: d2.id,
          assignment_id: asgNew.id,
          reviewed_oid: c2,
          review_epoch: 1,
          decision: "pass",
          reviewer_worker_id: rev.id,
          turn_id: turnExplicitOld.id,
          board_seq: passMsgExplicitOld.seq,
        });
      }, /Conflicting delivery review/);

      // Whereas same-ms turnNew created explicitly with assignment_id: asgNew.id succeeds cleanly!
      const turnExplicitNew = db.createTurn({
        swarm_id: swarm.id, worker_name: "rev", backend: "grok", mode: "readonly",
        trigger_seq: sub2.seq, assignment_id: asgNew.id, prompt_preview: "B explicit same ms",
      });
      const rawSameMsNew = new DatabaseSync(db.dbPath);
      try {
        rawSameMsNew
          .prepare(`UPDATE turns SET started_at = ? WHERE id = ?`)
          .run(asgNew.created_at, turnExplicitNew.id);
      } finally {
        rawSameMsNew.close();
      }
      const passMsgNew = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] commit: ${c2}`, turn_id: turnExplicitNew.id,
      }).message;
      db.completeTurn(turnExplicitNew.id, { status: "completed", error_kind: "none", duration_ms: 5, tool_calls_count: 1 });

      const validNew = db.recordDeliveryReview({
        deliverable_id: d2.id,
        assignment_id: asgNew.id,
        reviewed_oid: c2,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev.id,
        turn_id: turnExplicitNew.id,
        board_seq: passMsgNew.seq,
      });
      assert.equal(validNew.appliedToDeliverableState, true);
      assert.equal(validNew.deliverable.state, "approved");

      const merged2 = db.recordDeliverableMerge({
        worker_id: dev.id, deliverable_id: d2.id, repo_key: "/tmp/repo-expta", target_ref: "refs/heads/main",
        source_oid: c2, target_before_oid: p1, merge_oid: m2, parent1_oid: p1, parent2_oid: c2,
        review_id: validNew.review.id, board_seq: passMsgNew.seq + 1,
      });
      assert.equal(merged2.deliverable.state, "merged");
    } finally {
      db.close();
    }
  });

  it("enforces persisted turn.assignment_id when input.assignment_id is omitted and keeps prior unlinked backfill generations below live work", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Default Assignment & Backfill Gen", repo_root: "/tmp/repo-defasg", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-defasg/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const rev = db.addWorker({
        swarm_id: swarm.id, name: "rev", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-defasg", review_of: "dev",
      });

      const p1 = "00".repeat(20);

      // Case 1 (#747 #1): turnA explicitly bound to asgA; asgB supersedes asgA; omitting assignment_id still sees asgA is superseded
      const c1 = "a9".repeat(20);
      const m1 = "b9".repeat(20);
      const sub1 = db.postBoardMessage({ swarm_id: swarm.id, sender: "dev", tag: "done", text: `@coordinator [done] ${c1}` }).message;
      const d1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: sub1.seq });
      const asgA = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d1.id, trigger_seq: sub1.seq });
      const turnA = db.createTurn({
        swarm_id: swarm.id, worker_name: "rev", backend: "grok", mode: "readonly",
        trigger_seq: sub1.seq, assignment_id: asgA.id, prompt_preview: "bound A",
      });
      const passMsg1 = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] commit: ${c1}`, turn_id: turnA.id,
      }).message;
      db.completeTurn(turnA.id, { status: "completed", error_kind: "none", duration_ms: 15, tool_calls_count: 1 });

      // asgB supersedes asgA before review is recorded; caller omits assignment_id!
      db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d1.id, trigger_seq: sub1.seq });

      const omittedRes = db.recordDeliveryReview({
        deliverable_id: d1.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev.id,
        turn_id: turnA.id,
        board_seq: passMsg1.seq,
      });
      assert.equal(omittedRes.appliedToDeliverableState, false);
      assert.equal(omittedRes.review.applied_to_state, 0);
      assert.equal(omittedRes.review.assignment_id, asgA.id);
      assert.equal(omittedRes.deliverable.state, "submitted");

      assert.throws(() => {
        db.recordDeliverableMerge({
          worker_id: dev.id, deliverable_id: d1.id, repo_key: "/tmp/repo-defasg", target_ref: "refs/heads/main",
          source_oid: c1, target_before_oid: p1, merge_oid: m1, parent1_oid: p1, parent2_oid: c1,
          review_id: omittedRes.review.id,
        });
      }, /ineffective audit-only review.*applied_to_state=0/);

      db.disposeOpenDeliverable({ worker_id: dev.id, state: "discarded", reason: "next case" });

      // Case 2 (#747 #2): First backfill binds active asgB to turnB; then older unlinked turnOld completes & triggers 2nd backfill;
      // 2nd backfill MUST NOT insert a generation > asgB.generation that would suppress asgB!
      const c2 = "c9".repeat(20);
      const m2 = "d9".repeat(20);
      const sub2 = db.postBoardMessage({ swarm_id: swarm.id, sender: "dev", tag: "done", text: `@coordinator [done] ${c2}` }).message;
      const d2 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c2, submit_seq: sub2.seq });

      // Start an unlinked older turnOld while still running before asgB starts
      const turnOld = db.createTurn({
        swarm_id: swarm.id, worker_name: "rev", backend: "grok", mode: "readonly",
        trigger_seq: sub1.seq, prompt_preview: "older unlinked turn",
      });
      const asgB = db.openWorkerAssignment({ worker_id: rev.id, target_deliverable_id: d2.id, trigger_seq: sub2.seq });
      const turnB = db.createTurn({
        swarm_id: swarm.id, worker_name: "rev", backend: "grok", mode: "readonly",
        trigger_seq: sub2.seq, assignment_id: asgB.id, prompt_preview: "live B turn",
      });
      const passMsgB = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] commit: ${c2}`, turn_id: turnB.id,
      }).message;
      db.completeTurn(turnB.id, { status: "completed", error_kind: "none", duration_ms: 15, tool_calls_count: 1 });

      // Backfill 1: binds asgB.result_turn_id = turnB.id while turnOld is still 'running'
      db.backfillHistoricalLifecycle(swarm.id);
      assert.equal(
        db.listSwarmAssignments(swarm.id, { worker_id: rev.id }).find((a) => a.id === asgB.id)?.result_turn_id,
        turnB.id,
      );

      // Older unlinked turnOld finishes now and emits a message on sub1; Backfill 2 runs
      const passOldMsg = db.postBoardMessage({
        swarm_id: swarm.id, sender: "rev", tag: "review_pass", text: `@dev [review_pass] stale pass`, turn_id: turnOld.id,
      }).message;
      db.completeTurn(turnOld.id, { status: "completed", error_kind: "none", duration_ms: 30, tool_calls_count: 1 });
      db.backfillHistoricalLifecycle(swarm.id);

      const asgListAfter2 = db.listSwarmAssignments(swarm.id, { worker_id: rev.id });
      const backfilledOldAsg = asgListAfter2.find((a) => a.result_turn_id === turnOld.id);
      assert.ok(backfilledOldAsg);
      assert.ok(backfilledOldAsg.generation < asgB.generation, "unlinked older turn must get generation < live asgB");
      assert.ok(passOldMsg.seq > sub2.seq);

      // Subsequent live recording of asgB + turnB MUST still succeed cleanly and advance d2 -> approved -> merged!
      const validB = db.recordDeliveryReview({
        deliverable_id: d2.id,
        assignment_id: asgB.id,
        reviewed_oid: c2,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev.id,
        turn_id: turnB.id,
        board_seq: passMsgB.seq,
      });
      assert.equal(validB.appliedToDeliverableState, true);
      assert.equal(validB.review.applied_to_state, 1);
      assert.equal(validB.deliverable.state, "approved");

      const merged2 = db.recordDeliverableMerge({
        worker_id: dev.id, deliverable_id: d2.id, repo_key: "/tmp/repo-defasg", target_ref: "refs/heads/main",
        source_oid: c2, target_before_oid: p1, merge_oid: m2, parent1_oid: p1, parent2_oid: c2,
        review_id: validB.review.id, board_seq: passOldMsg.seq + 1,
      });
      assert.equal(merged2.deliverable.state, "merged");
    } finally {
      db.close();
    }
  });

  it("keeps cross-verifier backfilled audit assignments at generation <= 0 so they never suppress live assignments", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Cross Reviewer Backfill Gen", repo_root: "/tmp/repo-xrevgen", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-xrevgen/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const revA = db.addWorker({
        swarm_id: swarm.id, name: "reva", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-xrevgen", review_of: "dev",
      });
      const revB = db.addWorker({
        swarm_id: swarm.id, name: "revb", role: "verifier", capability: "verifier", backend: "cursor",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-xrevgen", review_of: "dev",
      });

      const c1 = "e4".repeat(20);
      const p1 = "00".repeat(20);
      const m1 = "f4".repeat(20);

      const subMsg = db.postBoardMessage({
        swarm_id: swarm.id, sender: "dev", tag: "done", text: `@coordinator [done] ${c1}`,
      }).message;
      const d1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: subMsg.seq });

      // Verifier A has a completed legacy/unlinked turn (no worker_assignments row)
      const turnA = db.createTurn({
        swarm_id: swarm.id, worker_name: "reva", backend: "grok", mode: "readonly",
        trigger_seq: subMsg.seq, prompt_preview: "revA old turn",
      });
      const revAMsg = db.postBoardMessage({
        swarm_id: swarm.id, sender: "reva", tag: "review_fail", text: `@dev [review_fail] commit: ${c1}`, turn_id: turnA.id,
      }).message;
      db.completeTurn(turnA.id, { status: "completed", error_kind: "none", duration_ms: 15, tool_calls_count: 1 });

      // Verifier B holds the current live active assignment on d1 (generation = 1)
      const asgB = db.openWorkerAssignment({ worker_id: revB.id, target_deliverable_id: d1.id, trigger_seq: subMsg.seq });
      assert.equal(asgB.generation, 1);

      // Run backfill AFTER asgB already exists: revA's backfilled audit row MUST have generation <= 0
      db.backfillHistoricalLifecycle(swarm.id);
      const revAAsgs = db.listSwarmAssignments(swarm.id, { worker_id: revA.id });
      assert.equal(revAAsgs.length, 1);
      assert.ok(revAAsgs[0]!.generation <= 0, `expected revA backfilled generation <= 0, got ${revAAsgs[0]!.generation}`);
      assert.equal(revAMsg.seq > subMsg.seq, true);

      // Verifier B now finishes and passes d1 -> MUST advance to approved and pass merge gate!
      const turnB = db.createTurn({
        swarm_id: swarm.id, worker_name: "revb", backend: "cursor", mode: "readonly",
        trigger_seq: subMsg.seq, assignment_id: asgB.id, prompt_preview: "revB current turn",
      });
      const passBMsg = db.postBoardMessage({
        swarm_id: swarm.id, sender: "revb", tag: "review_pass", text: `@dev [review_pass] commit: ${c1}`, turn_id: turnB.id,
      }).message;
      db.completeTurn(turnB.id, { status: "completed", error_kind: "none", duration_ms: 15, tool_calls_count: 1 });

      const recB = db.recordDeliveryReview({
        deliverable_id: d1.id,
        assignment_id: asgB.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: revB.id,
        turn_id: turnB.id,
        board_seq: passBMsg.seq,
      });
      assert.equal(recB.appliedToDeliverableState, true);
      assert.equal(recB.review.applied_to_state, 1);
      assert.equal(recB.deliverable.state, "approved");

      const merged = db.recordDeliverableMerge({
        worker_id: dev.id,
        deliverable_id: d1.id,
        repo_key: "/tmp/repo-xrevgen",
        target_ref: "refs/heads/main",
        source_oid: c1,
        target_before_oid: p1,
        merge_oid: m1,
        parent1_oid: p1,
        parent2_oid: c1,
        review_id: recB.review.id,
        board_seq: passBMsg.seq + 1,
      });
      assert.equal(merged.deliverable.state, "merged");
    } finally {
      db.close();
    }
  });

  it("decrements backfilled generations strictly at <= 0 without collisions when binding live assignment and multiple unlinked turns in one pass", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "Decrement Backfill Gen", repo_root: "/tmp/repo-decgen", base_branch: "main" });
      const dev = db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "share", workspace_path: "/tmp/repo-decgen/.wt/dev", worktree_branch: "poly-swarm/1/dev",
      });
      const rev1 = db.addWorker({
        swarm_id: swarm.id, name: "rev1", role: "verifier", capability: "verifier", backend: "grok",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-decgen", review_of: "dev",
      });
      const rev2 = db.addWorker({
        swarm_id: swarm.id, name: "rev2", role: "verifier", capability: "verifier", backend: "cursor",
        workspace_mode: "inherit", workspace_path: "/tmp/repo-decgen", review_of: "dev",
      });

      const c1 = "f6".repeat(20);
      const p1 = "00".repeat(20);
      const m1 = "a6".repeat(20);
      const sub1 = db.postBoardMessage({ swarm_id: swarm.id, sender: "dev", tag: "done", text: `@coordinator [done] ${c1}` }).message;
      const d1 = db.submitDeliverableRevision({ worker_id: dev.id, source_oid: c1, submit_seq: sub1.seq });

      // Subcase A (#755 / #759): rev1 has active generation=1 assignment bound to turn-zz-live,
      // while 2 unlinked turns share the exact same started_at millisecond and sort lexicographically BEFORE turn-zz-live.
      const asg1 = db.openWorkerAssignment({ worker_id: rev1.id, target_deliverable_id: d1.id, trigger_seq: sub1.seq });
      assert.equal(asg1.generation, 1);
      const turnLive = db.createTurn({
        id: "turn-zz-live",
        swarm_id: swarm.id,
        worker_name: "rev1",
        backend: "grok",
        mode: "readonly",
        trigger_seq: sub1.seq,
        assignment_id: asg1.id,
        prompt_preview: "live turn",
      });
      const passLiveMsg = db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "rev1",
        tag: "review_pass",
        text: `@dev [review_pass] commit: ${c1}`,
        turn_id: turnLive.id,
      }).message;
      db.completeTurn(turnLive.id, { status: "completed", error_kind: "none", duration_ms: 10, tool_calls_count: 1 });

      const unlinked1 = db.createTurn({
        id: "turn-aa-u1",
        swarm_id: swarm.id,
        worker_name: "rev1",
        backend: "grok",
        mode: "readonly",
        trigger_seq: sub1.seq,
        prompt_preview: "unlinked 1",
      });
      db.completeTurn(unlinked1.id, { status: "completed", error_kind: "none", duration_ms: 10, tool_calls_count: 1 });

      const unlinked2 = db.createTurn({
        id: "turn-aa-u2",
        swarm_id: swarm.id,
        worker_name: "rev1",
        backend: "grok",
        mode: "readonly",
        trigger_seq: sub1.seq,
        prompt_preview: "unlinked 2",
      });
      db.completeTurn(unlinked2.id, { status: "completed", error_kind: "none", duration_ms: 10, tool_calls_count: 1 });

      // Force identical started_at millisecond so ORDER BY started_at ASC, id ASC visits turn-aa-u1, turn-aa-u2 BEFORE turn-zz-live.
      const sameTsA = turnLive.started_at;
      const rawA = new DatabaseSync(db.dbPath);
      try {
        rawA
          .prepare(`UPDATE turns SET started_at = ? WHERE id IN (?, ?, ?)`)
          .run(sameTsA, unlinked1.id, unlinked2.id, turnLive.id);
      } finally {
        rawA.close();
      }

      // Single backfill call must bind asg1.result_turn_id = turnLive.id AND insert unlinked1/2 with generations 0 and -1 cleanly.
      const bf = db.backfillHistoricalLifecycle(swarm.id);
      assert.equal(bf.assignments_backfilled, 2);

      const rev1Asgs = db.listSwarmAssignments(swarm.id, { worker_id: rev1.id });
      const liveAsgAfter = rev1Asgs.find((a) => a.id === asg1.id)!;
      assert.equal(liveAsgAfter.result_turn_id, turnLive.id);
      assert.equal(liveAsgAfter.generation, 1);

      const u1Asg = rev1Asgs.find((a) => a.result_turn_id === unlinked1.id)!;
      const u2Asg = rev1Asgs.find((a) => a.result_turn_id === unlinked2.id)!;
      assert.equal(u1Asg.generation, 0);
      assert.equal(u2Asg.generation, -1);

      // Live review & merge on asg1 proceed unobstructed
      const rec = db.recordDeliveryReview({
        deliverable_id: d1.id,
        assignment_id: asg1.id,
        reviewed_oid: c1,
        review_epoch: 1,
        decision: "pass",
        reviewer_worker_id: rev1.id,
        turn_id: turnLive.id,
        board_seq: passLiveMsg.seq,
      });
      assert.equal(rec.appliedToDeliverableState, true);
      assert.equal(rec.deliverable.state, "approved");

      const merged = db.recordDeliverableMerge({
        worker_id: dev.id,
        deliverable_id: d1.id,
        repo_key: "/tmp/repo-decgen",
        target_ref: "refs/heads/main",
        source_oid: c1,
        target_before_oid: p1,
        merge_oid: m1,
        parent1_oid: p1,
        parent2_oid: c1,
        review_id: rec.review.id,
        board_seq: passLiveMsg.seq + 1,
      });
      assert.equal(merged.deliverable.state, "merged");

      // Subcase B (#755 / #759 generation=5 variant): same-ms + earlier lexical unlinked turn IDs still bind asg5 and backfill <= 0 (0, -1).
      const asg5 = db.openWorkerAssignment({ worker_id: rev2.id, generation: 5, trigger_seq: sub1.seq });
      const t5 = db.createTurn({
        id: "turn-zz-g5",
        swarm_id: swarm.id,
        worker_name: "rev2",
        backend: "cursor",
        mode: "readonly",
        trigger_seq: sub1.seq,
        assignment_id: asg5.id,
        prompt_preview: "g5 live",
      });
      db.completeTurn(t5.id, { status: "completed", error_kind: "none", duration_ms: 10, tool_calls_count: 1 });
      const t5u1 = db.createTurn({
        id: "turn-aa-g5u1",
        swarm_id: swarm.id,
        worker_name: "rev2",
        backend: "cursor",
        mode: "readonly",
        trigger_seq: sub1.seq,
        prompt_preview: "g5 u1",
      });
      db.completeTurn(t5u1.id, { status: "completed", error_kind: "none", duration_ms: 10, tool_calls_count: 1 });
      const t5u2 = db.createTurn({
        id: "turn-aa-g5u2",
        swarm_id: swarm.id,
        worker_name: "rev2",
        backend: "cursor",
        mode: "readonly",
        trigger_seq: sub1.seq,
        prompt_preview: "g5 u2",
      });
      db.completeTurn(t5u2.id, { status: "completed", error_kind: "none", duration_ms: 10, tool_calls_count: 1 });

      const sameTsB = t5.started_at;
      const rawB = new DatabaseSync(db.dbPath);
      try {
        rawB
          .prepare(`UPDATE turns SET started_at = ? WHERE id IN (?, ?, ?)`)
          .run(sameTsB, t5u1.id, t5u2.id, t5.id);
      } finally {
        rawB.close();
      }

      const bfB = db.backfillHistoricalLifecycle(swarm.id);
      assert.equal(bfB.assignments_backfilled, 2);
      const rev2Asgs = db.listSwarmAssignments(swarm.id, { worker_id: rev2.id });
      assert.equal(rev2Asgs.find((a) => a.id === asg5.id)?.result_turn_id, t5.id);
      const b1 = rev2Asgs.find((a) => a.result_turn_id === t5u1.id)!;
      const b2 = rev2Asgs.find((a) => a.result_turn_id === t5u2.id)!;
      assert.equal(b1.generation, 0);
      assert.equal(b2.generation, -1);
    } finally {
      db.close();
    }
  });
});
