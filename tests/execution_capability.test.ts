import assert from "node:assert/strict";
import { it } from "node:test";
import { PolySwarmDB } from "../src/core/db.js";
import {
  EXECUTION_CAPABILITY_TTL_MS,
  executionCapabilityContext,
  hasExecutionCapabilityQualification,
  recordExecutionCapabilityQualification,
} from "../src/core/execution_capability.js";

const context = executionCapabilityContext({
  backend: "codex",
  adapterProtocol: "headless_cli",
  hostContext: { host: "codex", vendor_family: "openai" },
  serviceVersion: "0.6.0",
  adapterBuildSha256: "d".repeat(64),
  repositoryScopeSha256: "f".repeat(64),
  seatConfigSha256: "1".repeat(64),
  cliVersion: "codex-cli 1.2.3",
  cliBinarySha256: "a".repeat(64),
  sessionLifecycle: "new",
  workspaceMode: "share",
  topology: { workspace_device: "14", gitdir_device: "14", layout: "linked_worktree", gitdir_relation: "outside_workspace" },
});

it("accepts only fresh qualification evidence for the exact CLI, host, session and Git topology", (t) => {
  const db = new PolySwarmDB(":memory:");
  t.after(() => db.close());
  const now = Date.now() - 10;
  recordExecutionCapabilityQualification(db, context, {
    outcome: "qualified", source_oid: "b".repeat(40), parent_oid: "c".repeat(40), exit_code: 0,
    commit_created: true, verified_direct_child: true, worktree_clean: true, commit_command_verified: true,
    tool_calls: 3, observed_at: now,
  });
  assert.equal(hasExecutionCapabilityQualification(db, context, now), true);
  assert.equal(hasExecutionCapabilityQualification(db, { ...context, host: "workbuddy" }, now), false);
  assert.equal(hasExecutionCapabilityQualification(db, { ...context, cli_version: "codex-cli 1.2.4" }, now), false);
  assert.equal(hasExecutionCapabilityQualification(db, { ...context, adapter_build_sha256: "e".repeat(64) }, now), false);
  assert.equal(hasExecutionCapabilityQualification(db, { ...context, repository_scope_sha256: "2".repeat(64) }, now), false);
  assert.equal(hasExecutionCapabilityQualification(db, { ...context, seat_config_sha256: "3".repeat(64) }, now), false);
  assert.equal(hasExecutionCapabilityQualification(db, { ...context, session_lifecycle: "resumed" }, now), false);
  assert.equal(hasExecutionCapabilityQualification(db, { ...context, workspace_mode: "branch" }, now), false);
  assert.equal(hasExecutionCapabilityQualification(db, {
    ...context, write_topology: { ...context.write_topology, layout: "isolated_clone", gitdir_relation: "inside_workspace" },
  }, now), false);
  assert.equal(hasExecutionCapabilityQualification(db, context, now + EXECUTION_CAPABILITY_TTL_MS), true);
  assert.equal(hasExecutionCapabilityQualification(db, context, now + EXECUTION_CAPABILITY_TTL_MS + 1), false);
  const row = db.db.prepare("SELECT key, value_json FROM app_kv WHERE key LIKE 'execution_capability:%'").get()!;
  const original = JSON.parse(String(row.value_json));
  db.setAppKv(String(row.key), { ...original, context: { ...original.context, host: "workbuddy" } });
  assert.equal(hasExecutionCapabilityQualification(db, context, now), false, "the stored context must agree with the lookup");
  db.setAppKv(String(row.key), { ...original, proof: { outcome: "rejected", reason: "permission_denied", exit_code: 1, observed_at: now } });
  assert.equal(hasExecutionCapabilityQualification(db, context, now), false, "a pass label cannot override a denied observation");
});

it("never records Mock or incomplete self-reported qualification data", (t) => {
  const db = new PolySwarmDB(":memory:");
  t.after(() => db.close());
  assert.throws(() => recordExecutionCapabilityQualification(db, { ...context, backend: "mock" } as typeof context, {
    outcome: "qualified", source_oid: "b".repeat(40), parent_oid: "c".repeat(40), exit_code: 0, commit_created: true,
    verified_direct_child: true, worktree_clean: true, commit_command_verified: true,
    tool_calls: 1, observed_at: Date.now(),
  }));
  assert.equal(db.db.prepare("SELECT key FROM app_kv WHERE key LIKE 'execution_capability:%'").all().length, 0);
});

it("lets a newer failed calibration immediately revoke an earlier pass", (t) => {
  const db = new PolySwarmDB(":memory:");
  t.after(() => db.close());
  const now = Date.now() - 10;
  recordExecutionCapabilityQualification(db, context, {
    outcome: "qualified", source_oid: "b".repeat(40), parent_oid: "c".repeat(40), exit_code: 0,
    commit_created: true, verified_direct_child: true, worktree_clean: true, commit_command_verified: true,
    tool_calls: 1, observed_at: now,
  });
  recordExecutionCapabilityQualification(db, context, {
    outcome: "rejected", reason: "permission_denied", exit_code: 1, observed_at: now + 1,
  });
  assert.equal(hasExecutionCapabilityQualification(db, context, now + 1), false);
  for (const observed_at of [now, now + 1]) {
    recordExecutionCapabilityQualification(db, context, {
      outcome: "qualified", source_oid: "b".repeat(40), parent_oid: "c".repeat(40), exit_code: 0,
      commit_created: true, verified_direct_child: true, worktree_clean: true, commit_command_verified: true,
      tool_calls: 1, observed_at,
    });
    assert.equal(hasExecutionCapabilityQualification(db, context, now + 1), false);
  }
});
