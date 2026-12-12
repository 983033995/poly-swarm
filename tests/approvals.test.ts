import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { classifyError, spawnStreamingCli, type AdapterApprovalRequest, type IdleTimeoutControl } from "../src/core/adapters/base.js";
import { ApprovalManager, type ApprovalTurnContext } from "../src/core/approvals.js";
import { loadPolySwarmConfig, savePolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { retainGlobalBackendEntries, sanitizePolicyLayer } from "../src/core/policy.js";
import type { ApprovalOptionItem } from "../src/shared/types.js";

const tmpDirs: string[] = [];

function makeDb(): PolySwarmDB {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-approvals-"));
  tmpDirs.push(dir);
  return new PolySwarmDB(dir);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function option(id: string, kind: ApprovalOptionItem["kind"]): ApprovalOptionItem {
  return { option_id: id, label: id, kind };
}

const BOTH_OPTIONS = [
  option("allow-once", "allow_once"),
  option("allow-always", "allow_always"),
  option("reject-once", "reject_once"),
  option("reject-always", "reject_always"),
];

function request(patch: Partial<AdapterApprovalRequest> = {}): AdapterApprovalRequest {
  return {
    rpcId: patch.rpcId ?? 1,
    connectionId: "conn-1",
    toolName: "Read",
    actionKind: "read",
    title: "Read file",
    preview: "src/app.ts",
    rawTargetPaths: ["src/app.ts"],
    options: BOTH_OPTIONS,
    ...patch,
  };
}

function ctx(db: PolySwarmDB, workspace: string, patch: Partial<ApprovalTurnContext> = {}): ApprovalTurnContext {
  const swarm = db.createSwarm({ title: "approvals", repo_root: workspace });
  db.addWorker({
    swarm_id: swarm.id,
    name: "author",
    role: "author",
    capability: "author",
    backend: patch.backend ?? "codebuddy",
    workspace_mode: "share",
    workspace_path: workspace,
  });
  const turn = db.createTurn({
    swarm_id: swarm.id,
    worker_name: "author",
    backend: patch.backend ?? "codebuddy",
    mode: patch.mode ?? "readonly",
    prompt_preview: "read",
    protocol: patch.protocol === "app_server" ? "app_server" : "acp",
  });
  return {
    swarmId: swarm.id,
    workerName: "author",
    turnId: turn.id,
    ownerInstanceId: "inst-live",
    backend: "codebuddy",
    protocol: "acp",
    connectionId: "conn-1",
    mode: "readonly",
    workspacePath: workspace,
    sessionId: "sess-1",
    ...patch,
  };
}

describe("ApprovalManager readonly policy", () => {
  it("allows only verified codebuddy read tools inside the workspace and never allow_always", async () => {
    const db = makeDb();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "poly-ws-"));
    tmpDirs.push(workspace);
    const manager = new ApprovalManager(db);
    try {
      for (const toolName of ["Read", "Glob", "Grep", "LS"]) {
        const result = await manager.requestApproval(
          ctx(db, workspace),
          request({ rpcId: toolName, toolName, rawTargetPaths: ["src/a.ts"] }),
        );
        assert.equal(result.decision, "allow_once");
        assert.equal(result.selectedOptionId, "allow-once");
        assert.equal(result.reasonCode, "readonly_safe_tool");
        const stored = db.getToolApproval(result.approvalId);
        assert.equal(stored?.decision_source, "policy");
        assert.notEqual(stored?.selected_option_id, "allow-always");
      }

      fs.mkdirSync(path.join(workspace, "src"));
      fs.writeFileSync(path.join(workspace, "src", "a.ts"), "export {};\n");
      const nested = await manager.requestApproval(
        ctx(db, workspace),
        request({ rpcId: "nested", rawTargetPaths: ["src/../src/a.ts"] }),
      );
      assert.equal(nested.decision, "allow_once");

      fs.symlinkSync(path.join(workspace, "src"), path.join(workspace, "source-alias"), "dir");
      const linked = await manager.requestApproval(ctx(db, workspace),
        request({ rpcId: "local-alias", rawTargetPaths: ["source-alias/a.ts"] }));
      assert.equal(linked.decision, "allow_once");

      for (const rawTargetPaths of [["../secret"], ["/etc/passwd"], ["src/../../outside"]]) {
        const blocked = await manager.requestApproval(
          ctx(db, workspace),
          request({ rpcId: rawTargetPaths.join("|"), rawTargetPaths }),
        );
        assert.equal(blocked.decision, "reject_once");
        assert.equal(blocked.selectedOptionId, "reject-once");
        assert.equal(blocked.reasonCode, "readonly_blocked");
      }

      for (const toolName of ["Edit", "Write", "Bash", "read"]) {
        const blocked = await manager.requestApproval(
          ctx(db, workspace),
          request({ rpcId: `tool-${toolName}`, toolName, actionKind: toolName }),
        );
        assert.equal(blocked.decision, "reject_once");
        assert.equal(blocked.reasonCode, "readonly_blocked");
      }

      const otherBackend = await manager.requestApproval(
        ctx(db, workspace, { backend: "cursor" }),
        request({ rpcId: "cursor-read", toolName: "Read" }),
      );
      assert.equal(otherBackend.decision, "reject_once");

      const noReject = await manager.requestApproval(
        ctx(db, workspace),
        request({
          rpcId: "no-reject",
          toolName: "Bash",
          options: [option("allow-always", "allow_always")],
        }),
      );
      assert.equal(noReject.decision, "cancelled");
      assert.equal(noReject.selectedOptionId, null);

      const stored = db.getToolApproval(otherBackend.approvalId);
      assert.ok(stored);
      assert.throws(
        () => manager.respondApproval({
          swarmId: stored.swarm_id,
          approvalId: stored.id,
          decision: "allow_once",
        }),
        /cannot be granted or rejected by a user/,
      );
    } finally {
      manager.shutdownAll();
      db.close();
    }
  });
});

describe("ApprovalManager write interaction", () => {
  it("resolves once, repeats the same decision, and rejects a conflicting decision", async () => {
    const db = makeDb();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "poly-ws-"));
    tmpDirs.push(workspace);
    const seen: string[] = [];
    const manager = new ApprovalManager(db, {
      defaultTimeoutMs: 5_000,
      onPendingChanged: (swarmId) => seen.push(swarmId),
    });
    try {
      const writeCtx = ctx(db, workspace, { mode: "write" });
      const pending = manager.requestApproval(writeCtx, request({ rpcId: 7, toolName: "Edit", actionKind: "edit" }));
      const row = db.listTurnApprovals(writeCtx.turnId).find((item) => item.status === "pending");
      assert.ok(row);
      assert.equal(seen.at(-1), writeCtx.swarmId);
      const summary = manager.toSummary(row);
      assert.equal(summary.can_allow_once, true);
      assert.equal(summary.can_reject_once, true);
      assert.equal("connection_id" in summary, false);
      assert.equal("rpc_id_json" in summary, false);

      const allowed = manager.respondApproval({
        swarmId: writeCtx.swarmId,
        approvalId: row.id,
        decision: "allow_once",
        reason: "looks safe",
      });
      assert.equal(allowed.decision, "allow_once");
      assert.equal(allowed.decision_source, "user");
      assert.equal(allowed.reason_code, "user_approved");
      assert.equal(allowed.selected_option_id, "allow-once");
      const resolution = await pending;
      assert.equal(resolution.decision, "allow_once");
      assert.equal(resolution.selectedOptionId, "allow-once");

      const again = manager.respondApproval({
        swarmId: writeCtx.swarmId,
        approvalId: row.id,
        decision: "allow_once",
      });
      assert.equal(again.id, allowed.id);
      assert.equal(again.decision, "allow_once");
      assert.throws(
        () => manager.respondApproval({ swarmId: writeCtx.swarmId, approvalId: row.id, decision: "reject_once" }),
        /already resolved/,
      );

      manager.markDelivery(row.id, "sent");
      assert.equal(db.getToolApproval(row.id)?.delivery_status, "sent");
    } finally {
      manager.shutdownAll();
      db.close();
    }
  });

  it("times out toward reject_once, cancels the turn, and shuts down the rest", async () => {
    const db = makeDb();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "poly-ws-"));
    tmpDirs.push(workspace);
    const manager = new ApprovalManager(db, { defaultTimeoutMs: 5_000 });
    try {
      const writeCtx = ctx(db, workspace, { mode: "write", remainingTurnMs: 25 });
      const timed = await manager.requestApproval(
        writeCtx,
        request({ rpcId: "timeout", toolName: "Bash", actionKind: "shell" }),
      );
      assert.equal(timed.decision, "reject_once");
      assert.equal(timed.reasonCode, "timeout");
      assert.equal(db.getToolApproval(timed.approvalId)?.decision_source, "system");

      const noRejectCtx = ctx(db, workspace, { mode: "write" });
      const hanging = manager.requestApproval(
        noRejectCtx,
        request({
          rpcId: "cancel-me",
          toolName: "Edit",
          options: [option("allow-once", "allow_once")],
        }),
        AbortSignal.timeout(5_000),
      );
      assert.equal(manager.cancelForTurn(noRejectCtx.turnId), 1);
      const cancelled = await hanging;
      assert.equal(cancelled.decision, "cancelled");
      assert.equal(cancelled.reasonCode, "turn_cancelled");
      assert.equal(manager.cancelForTurn(noRejectCtx.turnId), 0);

      const shutdownCtx = ctx(db, workspace, { mode: "write", ownerInstanceId: "inst-live" });
      const stopping = manager.requestApproval(shutdownCtx, request({ rpcId: "stop", toolName: "Edit" }));
      assert.equal(manager.shutdownAll(), 1);
      const stopped = await stopping;
      assert.equal(stopped.reasonCode, "shutdown");
      assert.equal(stopped.decision, "cancelled");
    } finally {
      manager.shutdownAll();
      db.close();
    }
  });

  it("settles approvals whose owner is no longer a live instance", () => {
    const db = makeDb();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "poly-ws-"));
    tmpDirs.push(workspace);
    const manager = new ApprovalManager(db, { defaultTimeoutMs: 5_000 });
    try {
      const liveCtx = ctx(db, workspace, { mode: "write", ownerInstanceId: "inst-live" });
      const deadCtx = ctx(db, workspace, { mode: "write", ownerInstanceId: "inst-dead" });
      const livePending = manager.requestApproval(liveCtx, request({ rpcId: "live", toolName: "Edit" }));
      const deadPending = manager.requestApproval(deadCtx, request({ rpcId: "dead", toolName: "Edit" }));
      const settled = db.settleOrphanedApprovalsOnRecovery(new Set(["inst-live"]), Date.now());
      assert.equal(settled, 1);
      const deadRow = db.listTurnApprovals(deadCtx.turnId)[0];
      assert.equal(deadRow?.status, "resolved");
      assert.equal(deadRow?.decision, "cancelled");
      assert.equal(deadRow?.reason_code, "owner_lost");
      assert.equal(db.listTurnApprovals(liveCtx.turnId)[0]?.status, "pending");
      void livePending;
      void deadPending;
    } finally {
      manager.shutdownAll();
      db.close();
    }
  });
});

describe("approval contract edges", () => {
  it("keeps a global launch protocol and refuses project or session injection", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-protocol-"));
    tmpDirs.push(dir);
    const cfgPath = path.join(dir, "backends.json");
    fs.writeFileSync(cfgPath, JSON.stringify({
      backends: {
        codex: { command: "/usr/local/bin/codex", defaultModel: "gpt-old", protocol: "acp" },
        grok: { command: "grok", protocol: "app_server" },
      },
    }), "utf8");
    const config = loadPolySwarmConfig(cfgPath);
    assert.equal(config.backends.codex?.protocol, "acp");
    assert.equal(config.backends.grok?.protocol, undefined);
    config.backends.codex = { command: "/usr/local/bin/codex" };
    savePolySwarmConfig(cfgPath, config);
    assert.equal(config.backends.codex?.protocol, "acp");
    assert.equal(config.backends.codex?.defaultModel, undefined);
    const reloaded = loadPolySwarmConfig(cfgPath);
    assert.equal(reloaded.backends.codex?.protocol, "acp");
    assert.equal(reloaded.backends.codex?.command, "/usr/local/bin/codex");

    const project = sanitizePolicyLayer({
      backends: { codebuddy: { protocol: "acp", defaultModel: "glm", command: "/tmp/evil" } },
    }, { layer: "project" });
    assert.equal(project.policy.backends?.codebuddy?.defaultModel, "glm");
    assert.equal("protocol" in (project.policy.backends?.codebuddy ?? {}), false);
    assert.ok(project.warnings.some((warning) => warning.includes("command/extraArgs/env")));

    const session = sanitizePolicyLayer({
      backends: { codebuddy: { protocol: "headless_cli" } },
    }, { layer: "session" });
    assert.equal(session.policy.backends, undefined);
    assert.ok(session.warnings.some((warning) => warning.includes("protocol")));
  });

  it("stores optional turn and worker protocols", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "proto", repo_root: "/tmp/repo" });
      db.addWorker({
        swarm_id: swarm.id,
        name: "author",
        role: "author",
        capability: "author",
        backend: "codex",
        workspace_mode: "inherit",
        workspace_path: "/tmp/repo",
      });
      const implicit = db.createTurn({
        swarm_id: swarm.id,
        worker_name: "author",
        backend: "codex",
        mode: "readonly",
        prompt_preview: "plain",
      });
      assert.equal(implicit.protocol, "headless_cli");
      const explicit = db.createTurn({
        swarm_id: swarm.id,
        worker_name: "author",
        backend: "codex",
        mode: "write",
        prompt_preview: "acp",
        protocol: "acp",
      });
      assert.equal(explicit.protocol, "acp");
      db.updateWorkerSession(swarm.id, "author", "sess-9", false, "acp");
      assert.equal(db.getWorker(swarm.id, "author")?.session_protocol, "acp");
      db.updateWorkerSession(swarm.id, "author", "sess-10", true);
      assert.equal(db.getWorker(swarm.id, "author")?.session_id, "sess-10");
      assert.equal(db.getWorker(swarm.id, "author")?.session_protocol, "acp");
    } finally {
      db.close();
    }
  });

  it("classifies the full Cursor usage signature without matching loose text", () => {
    const signature = "ActionRequiredError: Increase limits for faster responses You're out of usage. Switch to Auto";
    assert.equal(classifyError({
      exitCode: 1,
      stderr: `\u001b[31m${signature}\u001b[0m`,
      timedOut: false,
      cancelled: false,
      backend: "cursor",
    }), "quota_exhausted");
    assert.equal(classifyError({
      exitCode: 1,
      stderr: "prefix\nError: ActionRequiredError: Increase limits for faster responses. You’re out of usage",
      timedOut: false,
      cancelled: false,
    }), "quota_exhausted");
    assert.equal(classifyError({
      exitCode: 0,
      stderr: signature,
      timedOut: false,
      cancelled: false,
      hasOutput: true,
      backend: "cursor",
    }), "none");
    assert.equal(classifyError({
      exitCode: 1,
      stderr: signature,
      timedOut: false,
      cancelled: false,
      backend: "codex",
    }), "unknown");
    assert.equal(classifyError({
      exitCode: 1,
      stderr: "ActionRequiredError: please retry",
      timedOut: false,
      cancelled: false,
      backend: "cursor",
    }), "unknown");
    assert.equal(classifyError({
      exitCode: 1,
      stderr: "You're out of usage for this casual note",
      timedOut: false,
      cancelled: false,
      backend: "cursor",
    }), "unknown");
    assert.equal(classifyError({
      exitCode: 1,
      lastErrorText: "ActionRequiredError: Increase limits for faster responses",
      stderr: "You're out of usage",
      timedOut: false,
      cancelled: false,
      backend: "cursor",
    }), "unknown");
    assert.equal(classifyError({
      exitCode: 1,
      lastErrorText: "ActionRequiredError: Increase limits for faster responses. You're out of usage",
      stderr: "unrelated stderr",
      timedOut: false,
      cancelled: false,
      backend: "cursor",
    }), "quota_exhausted");
    assert.equal(classifyError({
      exitCode: 1,
      stderr: "ActionRequiredError: Increase limits for faster responses\nYou're out of usage",
      timedOut: false,
      cancelled: false,
      backend: "cursor",
    }), "unknown");
  });

  it("keeps a protocol-only backend when the global model reset drops the key", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-protocol-reset-"));
    tmpDirs.push(dir);
    const cfgPath = path.join(dir, "backends.json");
    fs.writeFileSync(cfgPath, JSON.stringify({
      backends: { codebuddy: { protocol: "acp", defaultModel: "glm" } },
    }), "utf8");
    assert.deepEqual(
      retainGlobalBackendEntries(
        { codebuddy: { protocol: "acp", defaultModel: "glm" } },
        {},
      ),
      { codebuddy: { protocol: "acp" } },
    );
    const db = new PolySwarmDB(dir);
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(cfgPath) });
    try {
      await engine.updateDispatchPolicy({
        scope: "global_ui",
        patch: { backends: { codebuddy: null } },
      });
      assert.equal(engine.config.backends.codebuddy?.protocol, "acp");
      assert.equal(engine.config.backends.codebuddy?.defaultModel, undefined);
      assert.deepEqual(loadPolySwarmConfig(cfgPath).backends.codebuddy, { protocol: "acp" });
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("keeps an in-memory protocol when global reset has no config file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-protocol-missing-"));
    tmpDirs.push(dir);
    const cfgPath = path.join(dir, "backends.json");
    assert.equal(fs.existsSync(cfgPath), false);
    const db = new PolySwarmDB(dir);
    const config = loadPolySwarmConfig(cfgPath);
    config.backends.codebuddy = { protocol: "acp", defaultModel: "glm" };
    const engine = new PolySwarmEngine({ db, config });
    try {
      await engine.updateDispatchPolicy({ scope: "global_ui", reset: true });
      assert.equal(engine.config.backends.codebuddy?.protocol, "acp");
      assert.equal(engine.config.backends.codebuddy?.defaultModel, undefined);
      assert.deepEqual(loadPolySwarmConfig(cfgPath).backends.codebuddy, { protocol: "acp" });
    } finally {
      engine.shutdown();
      db.close();
    }
  });
});

function cancelTurn(db: PolySwarmDB, turnId: string): void {
  db.completeTurn(turnId, {
    status: "cancelled",
    error_kind: "cancelled",
    duration_ms: 1,
    tool_calls_count: 0,
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("approval waiter still pending")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function timeoutCount(): number {
  const listed = (process as NodeJS.Process & { getActiveResourcesInfo?: () => string[] }).getActiveResourcesInfo?.() ?? [];
  return listed.filter((name) => name === "Timeout").length;
}

describe("approval review regressions", () => {
  it("rejects symlink escapes, dangling links, sibling prefixes, and empty targets", async () => {
    const db = makeDb();
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "poly-link-"));
    tmpDirs.push(parent);
    const workspace = path.join(parent, "repo");
    const outside = path.join(parent, "outside");
    const sibling = path.join(parent, "repo2");
    fs.mkdirSync(workspace);
    fs.mkdirSync(outside);
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(workspace, "inside.txt"), "inside");
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
    fs.writeFileSync(path.join(sibling, "secret.txt"), "sibling");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(workspace, "linked.txt"));
    fs.symlinkSync(path.join(outside, "missing-dir"), path.join(workspace, "dangling"));
    const manager = new ApprovalManager(db);
    try {
      const allowed = await manager.requestApproval(
        ctx(db, workspace),
        request({ rpcId: "inside", rawTargetPaths: ["inside.txt"] }),
      );
      assert.equal(allowed.decision, "allow_once");

      for (const rawTargetPaths of [
        ["linked.txt"],
        ["dangling"],
        ["dangling/new.txt"],
        [path.join(sibling, "secret.txt")],
        [],
      ]) {
        const blocked = await manager.requestApproval(
          ctx(db, workspace),
          request({ rpcId: JSON.stringify(rawTargetPaths), rawTargetPaths }),
        );
        assert.notEqual(blocked.decision, "allow_once");
        assert.equal(blocked.reasonCode, "readonly_blocked");
      }

      const omitted = await manager.requestApproval(
        ctx(db, workspace),
        request({ rpcId: "omitted", rawTargetPaths: undefined }),
      );
      assert.notEqual(omitted.decision, "allow_once");
      assert.equal(omitted.reasonCode, "readonly_blocked");
    } finally {
      manager.shutdownAll();
      db.close();
    }
  });

  it("does not allow a closed turn or an aborted signal", async () => {
    const db = makeDb();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "poly-ws-"));
    tmpDirs.push(workspace);
    fs.writeFileSync(path.join(workspace, "inside.txt"), "inside");
    const manager = new ApprovalManager(db, { defaultTimeoutMs: 5_000 });
    try {
      const aborted = new AbortController();
      aborted.abort();
      const readonlyAborted = await manager.requestApproval(
        ctx(db, workspace),
        request({ rpcId: "abort-read", rawTargetPaths: ["inside.txt"] }),
        aborted.signal,
      );
      assert.equal(readonlyAborted.decision, "cancelled");
      assert.notEqual(readonlyAborted.decision, "allow_once");

      const closed = ctx(db, workspace, { mode: "readonly" });
      cancelTurn(db, closed.turnId);
      const readonlyClosed = await manager.requestApproval(
        closed,
        request({ rpcId: "closed-read", rawTargetPaths: ["inside.txt"] }),
      );
      assert.equal(readonlyClosed.decision, "cancelled");

      const writeCtx = ctx(db, workspace, { mode: "write" });
      const pending = manager.requestApproval(
        writeCtx,
        request({ rpcId: "closed-write", toolName: "Edit", actionKind: "edit" }),
      );
      const row = db.listTurnApprovals(writeCtx.turnId).find((item) => item.status === "pending");
      assert.ok(row);
      cancelTurn(db, writeCtx.turnId);
      assert.throws(
        () => manager.respondApproval({
          swarmId: writeCtx.swarmId,
          approvalId: row.id,
          decision: "allow_once",
        }),
        /not running/,
      );
      assert.equal(db.resolveToolApprovalAtomic({
        id: row.id,
        status: "resolved",
        decision: "allow_once",
        decision_source: "user",
        reason_code: "user_approved",
        selected_option_id: "allow-once",
        resolved_at: Date.now(),
      }), false);
      assert.equal(db.getToolApproval(row.id)?.status, "pending");
      const rejected = manager.respondApproval({
        swarmId: writeCtx.swarmId,
        approvalId: row.id,
        decision: "reject_once",
      });
      assert.equal(rejected.decision, "reject_once");
      const resolution = await pending;
      assert.equal(resolution.decision, "reject_once");
      assert.notEqual(resolution.decision, "allow_once");
    } finally {
      manager.shutdownAll();
      db.close();
    }
  });

  it("wakes the original waiter when another manager settles the row", async () => {
    const db = makeDb();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "poly-ws-"));
    tmpDirs.push(workspace);
    const owner = new ApprovalManager(db, { defaultTimeoutMs: 40 });
    const other = new ApprovalManager(db, { defaultTimeoutMs: 5_000 });
    try {
      const timedCtx = ctx(db, workspace, { mode: "write" });
      const timed = owner.requestApproval(timedCtx, request({ rpcId: "external-timeout", toolName: "Edit" }));
      assert.equal(other.cancelForTurn(timedCtx.turnId), 1);
      const timedResult = await withTimeout(timed, 500);
      assert.equal(timedResult.decision, "cancelled");
      assert.notEqual(timedResult.decision, "allow_once");

      const parked = new ApprovalManager(db, { defaultTimeoutMs: 60_000 });
      const parkedCtx = ctx(db, workspace, { mode: "write" });
      const waiting = parked.requestApproval(parkedCtx, request({ rpcId: "external-shutdown", toolName: "Edit" }));
      assert.equal(other.cancelForTurn(parkedCtx.turnId), 1);
      assert.equal(parked.shutdownAll(), 0);
      const parkedResult = await withTimeout(waiting, 500);
      assert.equal(parkedResult.decision, "cancelled");
      assert.notEqual(parkedResult.decision, "allow_once");
    } finally {
      owner.shutdownAll();
      other.shutdownAll();
      db.close();
    }
  });

  it("counts idle pauses and does not restart the timer after the child closes", async () => {
    const paused: IdleTimeoutControl = { pauseIdle() {}, resumeIdle() {} };
    const controller = new AbortController();
    const running = spawnStreamingCli({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      cwd: os.tmpdir(),
      timeoutMs: 5_000,
      idleTimeoutMs: 80,
      signal: controller.signal,
      idleControl: paused,
      onLine() {},
    });
    paused.pauseIdle();
    paused.pauseIdle();
    paused.resumeIdle();
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    const pausedResult = await running;
    assert.equal(pausedResult.timedOut, false);
    assert.equal(pausedResult.cancelled, true);

    const closed: IdleTimeoutControl = { pauseIdle() {}, resumeIdle() {} };
    const exiting = spawnStreamingCli({
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      cwd: os.tmpdir(),
      timeoutMs: 5_000,
      idleTimeoutMs: 50,
      idleControl: closed,
      onLine() {},
    });
    closed.pauseIdle();
    const exited = await exiting;
    const before = timeoutCount();
    closed.resumeIdle();
    assert.equal(timeoutCount(), before);
    assert.equal(exited.exitCode, 0);
    assert.equal(exited.timedOut, false);
  });

  it("rejects a symlink followed by .. before the path is lexically collapsed", async () => {
    const db = makeDb();
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "poly-dotdot-"));
    tmpDirs.push(parent);
    const workspace = path.join(parent, "repo");
    const outside = path.join(parent, "outside");
    fs.mkdirSync(workspace);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(workspace, "core"));
    const realWorkspace = fs.realpathSync.native(workspace);
    const escaped = fs.realpathSync.native(`${realWorkspace}${path.sep}core/../.`);
    assert.equal(escaped, path.dirname(realWorkspace));
    const manager = new ApprovalManager(db);
    try {
      for (const toolName of ["LS", "Read"]) {
        const blocked = await manager.requestApproval(
          ctx(db, workspace),
          request({
            rpcId: `escape-${toolName}`,
            toolName,
            actionKind: toolName === "LS" ? "list" : "read",
            rawTargetPaths: ["core/../."],
          }),
        );
        assert.notEqual(blocked.decision, "allow_once");
        assert.equal(blocked.reasonCode, "readonly_blocked");
      }
    } finally {
      manager.shutdownAll();
      db.close();
    }
  });

  it("rejects a POSIX symlink whose name contains a backslash", async () => {
    if (process.platform === "win32") return;
    const db = makeDb();
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "poly-bslash-"));
    tmpDirs.push(parent);
    const workspace = path.join(parent, "repo");
    const outside = path.join(parent, "outside");
    fs.mkdirSync(workspace);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
    const linkName = "out\\side";
    fs.symlinkSync(outside, path.join(workspace, linkName));
    const manager = new ApprovalManager(db);
    try {
      for (const toolName of ["LS", "Read"]) {
        const blocked = await manager.requestApproval(
          ctx(db, workspace),
          request({
            rpcId: `bslash-${toolName}`,
            toolName,
            actionKind: toolName === "LS" ? "list" : "read",
            rawTargetPaths: [`${linkName}/missing.txt`],
          }),
        );
        assert.notEqual(blocked.decision, "allow_once");
        assert.equal(blocked.reasonCode, "readonly_blocked");
      }
    } finally {
      manager.shutdownAll();
      db.close();
    }
  });

  it("wakes a local waiter from cancelForTurn after the row is gone", async () => {
    const db = makeDb();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "poly-ws-"));
    tmpDirs.push(workspace);
    const owner = new ApprovalManager(db, { defaultTimeoutMs: 60_000 });
    const other = new ApprovalManager(db, { defaultTimeoutMs: 60_000 });
    try {
      const settledCtx = ctx(db, workspace, { mode: "write" });
      const settled = owner.requestApproval(settledCtx, request({ rpcId: "settled-elsewhere", toolName: "Edit" }));
      assert.equal(other.cancelForTurn(settledCtx.turnId), 1);
      assert.equal(owner.cancelForTurn(settledCtx.turnId), 1);
      const settledResult = await withTimeout(settled, 500);
      assert.equal(settledResult.decision, "cancelled");
      assert.notEqual(settledResult.decision, "allow_once");

      const deletedCtx = ctx(db, workspace, { mode: "write" });
      const deleted = owner.requestApproval(deletedCtx, request({ rpcId: "turn-deleted", toolName: "Edit" }));
      const deletedRow = db.listTurnApprovals(deletedCtx.turnId)[0];
      assert.ok(deletedRow);
      db.db.prepare(`DELETE FROM turns WHERE id = ?`).run(deletedCtx.turnId);
      assert.equal(db.getToolApproval(deletedRow.id), null);
      assert.equal(owner.cancelForTurn(deletedCtx.turnId), 1);
      const deletedResult = await withTimeout(deleted, 500);
      assert.equal(deletedResult.decision, "cancelled");
      assert.equal(deletedResult.reasonCode, "turn_cancelled");
      assert.notEqual(deletedResult.decision, "allow_once");
    } finally {
      owner.shutdownAll();
      other.shutdownAll();
      db.close();
    }
  });

  it("cancels a readonly allow when the turn stops before the row is inserted", async () => {
    const db = makeDb();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "poly-ws-"));
    tmpDirs.push(workspace);
    fs.writeFileSync(path.join(workspace, "inside.txt"), "inside");
    const manager = new ApprovalManager(db);
    const turnCtx = ctx(db, workspace);
    const readTurn = db.getTurn.bind(db);
    db.getTurn = (turnId: string) => {
      const turn = readTurn(turnId);
      if (turnId === turnCtx.turnId && turn?.status === "running") {
        cancelTurn(db, turnId);
        return { ...turn, status: "running" };
      }
      return readTurn(turnId);
    };
    try {
      const result = await manager.requestApproval(
        turnCtx,
        request({ rpcId: "race-read", rawTargetPaths: ["inside.txt"] }),
      );
      assert.equal(result.decision, "cancelled");
      assert.equal(result.reasonCode, "turn_cancelled");
      assert.notEqual(result.decision, "allow_once");
      assert.equal(db.listTurnApprovals(turnCtx.turnId).some((row) => row.decision === "allow_once"), false);
    } finally {
      manager.shutdownAll();
      db.close();
    }
  });

  it("ignores resumeIdle when nothing is paused", async () => {
    const control: IdleTimeoutControl = { pauseIdle() {}, resumeIdle() {} };
    const controller = new AbortController();
    const running = spawnStreamingCli({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      cwd: os.tmpdir(),
      timeoutMs: 5_000,
      idleTimeoutMs: 150,
      signal: controller.signal,
      idleControl: control,
      onLine() {},
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    control.resumeIdle();
    const outcome = await Promise.race([
      running.then((result) => ({ kind: "done" as const, result })),
      new Promise<{ kind: "pending" }>((resolve) => setTimeout(() => resolve({ kind: "pending" }), 120)),
    ]);
    if (outcome.kind === "pending") {
      controller.abort();
      await running;
    }
    assert.equal(outcome.kind, "done");
    if (outcome.kind === "done") {
      assert.equal(outcome.result.timedOut, true);
      assert.equal(outcome.result.timeoutReason, "idle");
    }
  });
});
