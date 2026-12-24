import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import type { AdapterRunInput } from "../src/core/adapters/base.js";
import { createCommitCalibrationExecutor, makeTestCliBinary, qualifyTestAuthorCommit } from "./helpers/commit_qualification.js";
import { REAL_BACKEND_IDS } from "../src/core/adapters/registry.js";
import { AgyAccounts } from "../src/core/agy_accounts.js";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { fetchHostConversationMeta } from "../src/core/host_conversations.js";
import { runGit, WorkspaceManager } from "../src/core/worktree.js";
import { startDashboardHttpServer } from "../src/server/http.js";
import {
  buildWorkbenchToolMeta,
  createPolySwarmMcpServer,
  INLINE_APP_URI,
  instructionsForMcpHost,
} from "../src/server/mcp.js";
import { STAFF_SCHEDULE_SCHEMA, staffScheduleFingerprint, staffScheduleKey, type StaffScheduleReceipt } from "../src/core/staff_scheduler.js";
import type { AgyCompanyView, BackendModelOption, BoardMessage, CandidateEvaluation, DashboardSnapshot, StaffRosterMember, TeamAttachResult, TeamSummary, ToolApprovalRecord, UiPreferencesRecord } from "../src/shared/types.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

class StdioMcpClient {
  private proc: ReturnType<typeof spawn>;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private buffer = "";

  constructor(serverPath: string, dataDir: string, configPath: string, extraArgs: string[] = [], env?: NodeJS.ProcessEnv) {
    this.proc = spawn(
      process.execPath,
      [serverPath, "--data-dir", dataDir, "--config", configPath, ...extraArgs],
      { stdio: ["pipe", "pipe", "pipe"], env },
    );
    this.proc.stdout?.setEncoding("utf8");
    this.proc.stdout?.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message: string } };
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message));
          else p.resolve(msg.result);
        }
      }
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request '${method}' timed out`));
      }, 10_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.proc.stdin?.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async close(): Promise<void> {
    this.proc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 150));
  }
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

it("routes WorkBuddy workbench tools to its native panel without weakening other hosts", () => {
  assert.deepEqual(buildWorkbenchToolMeta("workbuddy", "workbench"), {
    ui: { resourceUri: "ui://poly-swarm/dashboard.html" },
    workbuddy: { ui: { launchSurface: "panel" } },
    "com.google.antigravity/ui": { entrypoints: [{ type: "aux_pane", title: "Poly Swarm" }] },
  });
  assert.deepEqual(buildWorkbenchToolMeta("workbuddy", "global"), {
    ui: { resourceUri: "ui://poly-swarm/dashboard.html" },
    workbuddy: { ui: { launchSurface: "panel" } },
    "com.google.antigravity/ui": { entrypoints: [{ type: "global", title: "Poly Swarm" }] },
  });
  assert.deepEqual(buildWorkbenchToolMeta("antigravity", "workbench"), {
    ui: { resourceUri: "ui://poly-swarm/dashboard.html" },
    "com.google.antigravity/ui": { entrypoints: [{ type: "aux_pane", title: "Poly Swarm" }] },
  });
  assert.match(instructionsForMcpHost("workbuddy"), /explicit swarm_id/);
  assert.match(instructionsForMcpHost("codex"), /open_in_codex/);
});

it("binds commit capability calibration to the local host conversation and forwards only user selectors", async () => {
  const dataDir = makeTempDir("poly-mcp-calibration-");
  const repo = makeTempDir("poly-mcp-calibration-repo-");
  await runGit(repo, ["init", "-b", "main"]);
  await runGit(repo, ["config", "user.name", "Poly Test"]);
  await runGit(repo, ["config", "user.email", "poly@example.com"]);
  fs.writeFileSync(path.join(repo, "README.md"), "synthetic fixture\n", "utf8");
  await runGit(repo, ["add", "-A"]);
  await runGit(repo, ["commit", "-m", "init"]);
  const configPath = path.join(dataDir, "backends.json");
  fs.writeFileSync(configPath, JSON.stringify({}));
  const db = new PolySwarmDB(dataDir);
  const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(configPath), explicitHost: "codex" });
  const swarm = await engine.createSwarm({
    title: "Calibration binding test", repo_root: repo, conversation_id: "bound-conversation",
  });
  const calls: Array<Record<string, unknown>> = [];
  (engine as unknown as {
    calibrateGitCommitCapability: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  }).calibrateGitCommitCapability = async (input) => {
    calls.push(input);
    return { status: "inconclusive" };
  };
  const server = createPolySwarmMcpServer(engine, undefined, false, { host: "codex" });
  const tools = (server as unknown as {
    _registeredTools: Record<string, {
      handler: (args: Record<string, unknown>, extra: unknown) => Promise<{
        isError?: boolean; structuredContent?: Record<string, unknown>;
      }>;
    }>;
  })._registeredTools;
  const call = (conversationId: string | undefined, workspacePath: string | undefined, extraArgs = {}) =>
    tools.poly_swarm!.handler({
      action: "calibrate_commit_capability",
      swarm_id: swarm.id,
      staff_id: "registered-codex-seat",
      workspace_mode: "branch",
      host: "caller-cannot-set-host",
      proof: { outcome: "qualified", source_oid: "a".repeat(40) },
      ...extraArgs,
    }, {
      _meta: {
        ...(conversationId ? { conversationId } : {}),
        ...(workspacePath ? { workspacePath } : {}),
      },
    });

  try {
    const missingHostBinding = await call(undefined, repo);
    assert.equal(missingHostBinding.isError, true);
    const wrongConversation = await call("other-conversation", repo);
    assert.equal(wrongConversation.isError, true);
    const wrongRepo = await call("bound-conversation", path.join(repo, "nested"));
    assert.equal(wrongRepo.isError, true);
    assert.equal(calls.length, 0);

    const valid = await call("bound-conversation", repo, { workspace_mode: "share" });
    assert.equal(valid.isError, undefined);
    assert.equal(valid.structuredContent?.status, "inconclusive");
    assert.deepEqual(calls, [{
      swarm_id: swarm.id,
      staff_id: "registered-codex-seat",
      workspace_mode: "share",
    }]);
    await engine.createSwarm({ title: "New active task", repo_root: repo, conversation_id: "bound-conversation" });
    assert.equal((await call("bound-conversation", repo)).isError, true, "the previous task is no longer the active binding");
    assert.equal(calls.length, 1);
  } finally {
    await server.close();
    engine.shutdown();
    db.close();
  }
});

it("does not let WorkBuddy implicitly select a task or repository", async () => {
  const root = makeTempDir("poly-workbuddy-strict-");
  await runGit(root, ["init", "-b", "main"]);
  await runGit(root, ["config", "user.name", "Test"]);
  await runGit(root, ["config", "user.email", "test@example.invalid"]);
  fs.writeFileSync(path.join(root, "README.md"), "test\n");
  await runGit(root, ["add", "README.md"]);
  await runGit(root, ["commit", "-m", "init"]);

  const dataDir = makeTempDir("poly-workbuddy-data-");
  const db = new PolySwarmDB(dataDir);
  const config = loadPolySwarmConfig(path.join(dataDir, "missing-config.json"));
  config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }]));
  const engine = new PolySwarmEngine({ db, config });
  const mcp = createPolySwarmMcpServer(engine, (id) => `http://127.0.0.1:18801/?${id ? `swarm_id=${id}` : "surface=global"}`, false, { host: "workbuddy" });
  type ToolReply = { isError?: boolean; content: Array<{ type?: string; text?: string }>; structuredContent?: Record<string, unknown> };
  const tools = (mcp as unknown as {
    _registeredTools: Record<string, {
      handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolReply>;
    }>;
  })._registeredTools;
  try {
    const latest = await engine.createSwarm({ title: "Existing", repo_root: root, base_branch: "main" });
    const implicit = await tools.poly_swarm_open!.handler({ auto_select: true }, {});
    assert.equal(implicit.structuredContent?.swarm, null);

    const explicitRepo = await tools.poly_swarm_open!.handler({ repo_root: root, auto_select: false }, {});
    assert.equal((explicitRepo.structuredContent?.swarm as { id: string }).id, latest.id);

    const explicit = await tools.poly_swarm_open!.handler({ swarm_id: latest.id }, {});
    assert.equal((explicit.structuredContent?.swarm as { id: string }).id, latest.id);
    assert.equal((explicit.structuredContent?.ui_focus as { swarm_id: string }).swarm_id, latest.id);

    const invalidRoot = await tools.poly_swarm_dispatch!.handler({
      title: "Must not infer a workspace", repo_root: "relative/repo", workers: [],
    }, {});
    assert.equal(invalidRoot.isError, true);
    assert.match(invalidRoot.content[0]?.text ?? "", /absolute repo_root/);
  } finally {
    engine.shutdown();
    db.close();
  }
});

it("imports both hosts' talent once and shares later edits without sharing their task data", async () => {
  const home = makeTempDir("poly-shared-talent-");
  const codexHome = path.join(home, ".codex");
  const codexDir = path.join(codexHome, "poly-swarm", "data");
  const agyDir = path.join(home, ".gemini", "antigravity", "plugin_data", "poly-swarm");
  const config = path.join(home, "backends.json");
  fs.writeFileSync(config, JSON.stringify({ backends: Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])) }));
  const company = "agy-" + "a".repeat(24);
  const member = { id: "aria", name: "Aria", backend: "agy", role: "researcher", company_id: company };
  const codexLegacy = new PolySwarmDB(codexDir);
  const agyLegacy = new PolySwarmDB(agyDir);
  codexLegacy.addAgyCompany(company, "Codex account company");
  codexLegacy.setAppKv("staff_roster", [member]);
  codexLegacy.setAppKv("ui_preferences", { theme: "dark" });
  agyLegacy.setAppKv("staff_roster", [{ id: "nova", name: "Nova", backend: "codex", role: "author" }]);
  const agyTask = agyLegacy.createSwarm({ title: "Antigravity task", repo_root: home });
  codexLegacy.close();
  agyLegacy.close();

  const env = { ...process.env, HOME: home, CODEX_HOME: codexHome };
  const connect = async (dir: string) => {
    const client = new StdioMcpClient(path.resolve("dist/server.mjs"), dir, config, ["--share-talent"], env);
    clients.push(client);
    await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    client.notify("notifications/initialized");
    return client;
  };
  const call = async <T>(client: StdioMcpClient, name: string, args: Record<string, unknown>) => {
    const result = await client.request("tools/call", { name, arguments: args }) as { isError?: boolean; structuredContent: T };
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return result.structuredContent;
  };
  const roster = async (client: StdioMcpClient) =>
    (await call<{ staff_roster: StaffRosterMember[] }>(client, "app_staff_roster", { op: "list" })).staff_roster;
  const clients: StdioMcpClient[] = [];
  try {
    // Antigravity starts first, but imports the Codex company and preserves employee bindings.
    const agy = await connect(agyDir);
    const codex = await connect(codexDir);
    assert.deepEqual((await roster(agy)).map(({ id, company_id }) => [id, company_id]), [["aria", company], ["nova", null]]);
    const models = { name: "Shared company", enabled: false, default_model: "test-model", default_effort: "high" };
    await call(agy, "app_agy_companies", { op: "update", id: company, config: models });
    const { agy_companies } = await call<{ agy_companies: AgyCompanyView[] }>(codex, "app_agy_companies", { op: "list" });
    assert.deepEqual(agy_companies.map(({ name, enabled, default_model, default_effort }) => ({ name, enabled, default_model, default_effort })), [models]);
    await Promise.all([
      call(codex, "app_staff_roster", { op: "upsert", member: { ...member, title: "Research lead" } }),
      call(agy, "app_staff_roster", { op: "upsert", member: { id: "leo", name: "Leo", backend: "codex", role: "author" } }),
    ]);
    assert.equal((await roster(agy)).find(({ id }) => id === "aria")?.title, "Research lead");
    assert.equal((await roster(codex)).find(({ id }) => id === "leo")?.name, "Leo");
    await call(codex, "app_staff_roster", { op: "delete", id: "nova" });
    assert.deepEqual((await roster(await connect(agyDir))).map(({ id }) => id), ["aria", "leo"]);

    const codexDb = new PolySwarmDB(codexDir);
    const agyDb = new PolySwarmDB(agyDir);
    try {
      assert.equal(codexDb.getSwarm(agyTask.id), null);
      assert.equal(agyDb.getSwarm(agyTask.id)?.title, "Antigravity task");
      assert.deepEqual(codexDb.getAppKv("staff_roster"), [member]);
      assert.equal(agyDb.getAppKv("ui_preferences"), null);
    } finally {
      codexDb.close();
      agyDb.close();
    }
  } finally {
    await Promise.all(clients.map((client) => client.close()));
  }
});

it("keeps Codex chat tasks isolated and recoverable across MCP disconnect and service restart", async () => {
  const dir = makeTempDir("poly-codex-");
  const bundle = path.resolve("dist/server.mjs");
  const config = path.join(dir, "backends.json");
  const socket = path.join(dir, "mcp.sock");
  const repo = path.join(dir, "workspace");
  fs.mkdirSync(repo);
  const fake = path.join(dir, "fake-cli");
  fs.writeFileSync(fake, "#!/bin/sh\nprintf 'test-cli 1.0\n'\n", { mode: 0o700 });
  fs.writeFileSync(config, JSON.stringify({ backends: Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { command: fake }])) }));

  let daemon: ReturnType<typeof spawn> | undefined;
  let client: StdioMcpClient | undefined;
  const stop = async () => {
    await client?.close();
    client = undefined;
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const done = once(daemon, "exit");
      daemon.kill("SIGTERM");
      await done;
    }
  };
  const connect = async () => {
    const bridge = new StdioMcpClient(bundle, dir, config, ["--mcp-connect", socket]);
    client = bridge;
    await bridge.request("initialize", {
      protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "poly-codex-test", version: "1.0.0" },
    });
    bridge.notify("notifications/initialized");
  };
  const start = async (port: string) => {
    daemon = spawn(process.execPath, [bundle, "--mcp-socket", socket, "--http-port", port, "--data-dir", dir, "--config", config],
      { stdio: ["ignore", "ignore", "pipe"] });
    const child = daemon;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    let output = "";
    try {
      while (!output.includes("Codex service ready")) {
        const [chunk] = await once(child.stderr!, "data", { signal: controller.signal });
        output += chunk.toString();
      }
    } catch (err) {
      throw new Error(`Codex service did not start: ${output}`, { cause: err });
    } finally { clearTimeout(timer); }
    assert.ok(!output.includes("#action_token="), "daemon stderr must not contain the action token");
    assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
    await connect();
  };
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    await client!.request("tools/call", { name, arguments: args }) as {
      isError?: boolean; content: { text?: string }[];
      structuredContent?: { swarm?: { id: string } | null; team?: { id: string } | null; revision?: number; workbench_url?: string; surface?: string };
    };
  const http = (url: string, init?: RequestInit) => fetch(url, { signal: AbortSignal.timeout(5000), ...init });
  const dispatch = (chat: string, worker: string, sleepMs: number) => call("poly_swarm_dispatch", {
    conversation_id: chat, repo_root: repo, title: chat,
    workers: [{ name: worker, backend: "mock", role: "verifier", workspace_mode: "inherit", auto_fallback: false,
      brief: `[MOCK:${JSON.stringify({ text: `answer from ${worker}`, sleepMs })}]` }],
  });

  try {
    await start("0");
    const a = await dispatch("chat-a", "alpha", 1000);
    assert.equal(a.isError, undefined, JSON.stringify(a));
    const aId = a.structuredContent!.swarm!.id;
    const aUrl = new URL(a.structuredContent!.workbench_url!);
    const actionToken = (url: URL) => new URLSearchParams(url.hash.slice(1)).get("action_token") ?? "";
    const token = actionToken(aUrl);
    assert.match(token, /^[a-f0-9]{48}$/);
    const postHeaders = {
      "Content-Type": "application/json", Origin: aUrl.origin, "X-Poly-Swarm-Action-Token": token,
    };
    assert.match(a.content[0]!.text!, /@alpha · mock · verifier/);
    assert.ok(a.content[0]!.text!.includes(`[打开本次工作台](${aUrl.href})`));

    await client!.close();
    await connect();
    const b = await dispatch("chat-b", "bravo", 0);
    assert.equal(b.isError, undefined, JSON.stringify(b));
    const bId = b.structuredContent!.swarm!.id;
    assert.notEqual(aId, bId);
    const inlineResource = await client!.request("resources/read", { uri: "ui://poly-swarm/inline-nodes.html" }) as {
      contents: { text: string }[];
    };
    assert.match(inlineResource.contents[0]!.text, /id="inline-workbench" hidden/);
    const expanded = await call("app_get_dashboard", { swarm_id: aId, surface: "workbench", auto_select: false });
    assert.equal(expanded.structuredContent?.swarm?.id, aId);
    assert.equal(expanded.structuredContent?.surface, "workbench");
    const teamId = expanded.structuredContent?.team?.id;
    assert.ok(teamId);
    const teamDefault = await call("poly_team_workflow_default", { op: "get", team_id: teamId });
    assert.equal(teamDefault.structuredContent?.revision, 0);
    const setDefault = await call("poly_team_workflow_default", {
      op: "save", team_id: teamId, expected_revision: 0, draft: { template_id: "business_decision", objective: "private draft input" },
    });
    assert.equal(setDefault.isError, undefined, JSON.stringify(setDefault));
    const readDefault = await http(aUrl.origin + "/api/team-workflow-default", {
      method: "POST", headers: {"content-type":"application/json",origin:aUrl.origin},
      body: JSON.stringify({op:"get",team_id:teamId}),
    });
    assert.equal(readDefault.status, 200);
    const structure = await readDefault.json() as { revision: number; draft: { objective: string } };
    assert.equal(structure.revision, 1);
    assert.equal(structure.draft.objective, "");
    const suggested = await call("poly_workflow_route", {
      op: "preview", conversation_id: "chat-a", title: "Ambiguous request", request: "看看这个接口",
      intent: { kind: "unclear", scope: "unclear", confidence: "low", risk: "normal",
        reason: "The requested changes are unclear.", deliverable: "A diagnosis or a code change" },
    });
    assert.equal(suggested.isError, undefined, JSON.stringify(suggested));
    assert.match(suggested.content[0]?.text ?? "", /needs_clarification/);
    assert.equal((await call("poly_swarm_dispatch", { conversation_id: "chat-b", swarm_id: aId })).isError, true);
    assert.equal((await call("poly_deliverable_workflow", { op: "get", conversation_id: "chat-b", swarm_id: aId })).isError, true);
    const draftResult = await call("poly_deliverable_workflow", {
      op: "save_draft", conversation_id: "chat-a", swarm_id: aId, expected_revision: 0,
      draft: { template_id: "business_decision", title: "Chat → workbench" },
    });
    assert.equal(draftResult.isError, undefined, JSON.stringify(draftResult));
    const draftFromPanel = await http(aUrl.origin + "/api/deliverable-workflow", {
      method: "POST", headers: postHeaders,
      body: JSON.stringify({op:"get",swarm_id:aId}),
    });
    assert.equal(draftFromPanel.status,200);
    assert.equal((await draftFromPanel.json() as {draft:{title:string}}).draft.title,"Chat → workbench");
    const schedule = { task: "read", strategy: "economy", brief: "Review the local fixture", preview: true };
    assert.equal((await call("poly_swarm_schedule", { conversation_id: "chat-b", swarm_id: aId, schedule })).isError, true);
    assert.equal((await call("poly_swarm_schedule", { conversation_id: "chat-b", swarm_id: bId, schedule })).isError, undefined);
    assert.equal((await call("poly_swarm_open", { conversation_id: "chat-b", swarm_id: aId })).structuredContent?.swarm?.id, aId);
    assert.equal((await call("poly_swarm_open", { conversation_id: "chat-b" })).structuredContent?.swarm?.id, bId);
    assert.equal((await call("poly_swarm_open", { conversation_id: "other", repo_root: repo, auto_select: true })).structuredContent?.swarm, null);

    const detailUrl = `${aUrl.origin}/api/worker?swarm_id=${aId}&name=alpha`;
    const deadline = Date.now() + 5000;
    let turns: { status: string; output_text: string }[];
    do {
      turns = (await (await http(detailUrl)).json()).turns;
      if (turns[0]?.status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    assert.equal(turns?.length, 1);
    assert.equal(turns[0]?.status, "completed");
    assert.match(turns[0]!.output_text, /answer from alpha/);

    const hub = await call("poly_swarm_hub");
    const hubUrl = new URL(hub.structuredContent!.workbench_url!);
    assert.equal(hubUrl.origin + hubUrl.pathname + hubUrl.search, `${aUrl.origin}/?surface=global`);
    assert.ok(actionToken(hubUrl) === token, "hub and workbench must use the same service token");
    assert.equal(hub.structuredContent?.swarm, null);
    assert.equal((await http(hubUrl.href)).status, 200);
    const savePreference = (headers = postHeaders) => http(`${aUrl.origin}/api/preferences`, {
      method: "POST", headers, body: JSON.stringify({ patch: { theme: "light" } }),
    });
    assert.equal((await savePreference()).status, 200);

    await stop();
    await start(aUrl.port);
    const reopenedUrl = new URL((await call("poly_swarm_open", { conversation_id: "chat-a" })).structuredContent!.workbench_url!);
    assert.equal(reopenedUrl.origin + reopenedUrl.pathname + reopenedUrl.search, aUrl.origin + aUrl.pathname + aUrl.search);
    const freshToken = actionToken(reopenedUrl);
    assert.ok(freshToken !== token, "service restart must rotate the action token");
    assert.equal((await savePreference()).status, 403);
    assert.equal((await savePreference({ ...postHeaders, "X-Poly-Swarm-Action-Token": freshToken })).status, 200);
    assert.equal((await call("poly_swarm_open", { conversation_id: "chat-b" })).structuredContent?.swarm?.id, bId);
    const redirect = await http(`${aUrl.origin}/codex?conversation_id=chat-a`, { redirect: "manual" });
    assert.equal(redirect.headers.get("location"), `${aUrl.pathname}${aUrl.search}`);
    assert.equal((await http(reopenedUrl.href)).status, 200);
    assert.equal((await (await http(detailUrl)).json()).turns.length, 1);
    assert.equal((await (await http(`${aUrl.origin}/api/preferences`)).json()).ui_preferences.theme, "light");

    const recapReadonly = await call("poly_swarm_recap", { conversation_id: "chat-a", finish: false });
    assert.equal(recapReadonly.isError, undefined);
    assert.match(recapReadonly.content[0]!.text!, /@alpha · mock/);
    assert.equal((recapReadonly.structuredContent as { default_collapsed?: boolean })?.default_collapsed, true);
    assert.equal((await call("poly_swarm_recap", { conversation_id: "chat-b", swarm_id: aId, finish: true })).isError, true);
    const recapFinish = await call("poly_swarm_recap", { conversation_id: "chat-a", finish: true, summary: "Codex recap done" });
    assert.equal(recapFinish.isError, undefined);
    assert.match(recapFinish.content[0]!.text!, /已完成/);
    assert.ok(recapFinish.content[0]!.text!.includes(`[打开本次工作台](${reopenedUrl.href})`));
  } finally { await stop(); }
});

it("advertises a usable fragment token for standalone HTTP without sending it in a GET", async () => {
  const dir = makeTempDir("poly-standalone-http-");
  const config = path.join(dir, "backends.json");
  fs.writeFileSync(config, JSON.stringify({
    backends: Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])),
  }));
  const child = spawn(process.execPath, [
    path.resolve("dist/server.mjs"), "--http-port", "0", "--data-dir", dir, "--config", config,
  ], { stdio: ["pipe", "ignore", "pipe"] });
  try {
    const signal = AbortSignal.timeout(5000);
    let output = "";
    while (!output.includes("MCP server started")) {
      const [chunk] = await once(child.stderr, "data", { signal });
      output += chunk.toString();
    }
    const link = /HTTP dashboard listening at (http:\/\/[^\s]+)/.exec(output)?.[1];
    assert.ok(link, "startup must display the workbench link");
    const url = new URL(link);
    const token = new URLSearchParams(url.hash.slice(1)).get("action_token");
    assert.ok(token && /^[a-f0-9]{48}$/.test(token), "token must be in the fragment");
    assert.equal(url.searchParams.has("action_token"), false);
    const dashboard = await fetch(`${url.origin}/api/dashboard`, { signal });
    assert.equal(dashboard.status, 200);
    assert.ok(!(await dashboard.text()).includes(token), "GET must not echo the token");
    const write = await fetch(`${url.origin}/api/preferences`, {
      method: "POST", signal,
      headers: { "Content-Type": "application/json", Origin: url.origin, "X-Poly-Swarm-Action-Token": token },
      body: JSON.stringify({ patch: { theme: "dark" } }),
    });
    assert.equal(write.status, 200);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, "exit");
      child.kill("SIGTERM");
      await done;
    }
  }
});

describe("MCP Server Stdio E2E", () => {
  it("exposes UI resource, model tools, v0.3 tabs, isolated config, and queue-free inline UI", async () => {
    const serverBundle = path.resolve(process.cwd(), "dist", "server.mjs");
    assert.ok(fs.existsSync(serverBundle), `Missing ${serverBundle}; run build first`);

    const dataDir = makeTempDir("poly-mcp-e2e-");
    const cfgPath = path.join(dataDir, "backends.json");
    const fakeCli = path.join(dataDir, "fake-cli");
    fs.writeFileSync(fakeCli, '#!/bin/sh\nif [ "$1" = --version ]; then echo "poly-swarm-test 1.0.0"; else echo "[]"; fi\n', { mode: 0o700 });
    const fakeCodex = path.join(dataDir, "fake-codex");
    const fakeEnvFile = path.join(dataDir, "codex-catalog-key");
    const failCatalog = path.join(dataDir, "fail-catalog");
    fs.writeFileSync(fakeEnvFile, "fixture-only\n", { mode: 0o600 });
    fs.writeFileSync(fakeCodex, `#!/usr/bin/env node
if (process.argv[2] === "app-server") {
  const read = require("node:readline").createInterface({ input: process.stdin });
  const fs = require("node:fs");
  const send = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + "\\n");
  let initialized = false;
  read.on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") return send(id, {});
    if (method === "initialized") { initialized = true; return; }
    if (method !== "model/list" || !initialized || params.includeHidden !== false ||
        process.env.POLY_TEST_CODEX_KEY !== "fixture-only" || fs.existsSync(${JSON.stringify(failCatalog)})) process.exit(1);
    if (params.cursor === "next") return send(id, { data: [{ model: "provider-model-b" }], nextCursor: null });
    send(id, { data: [
      { id: "picker-key", model: "provider-model-a", displayName: "Provider Model A" },
      { model: "private-hidden-model", hidden: true },
    ], nextCursor: "next" });
  });
} else process.stdout.write(process.argv[2] === "--version" ? "poly-swarm-test 1.0.0\\n" : "[]\\n");
`, { mode: 0o700 });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        backends: {
          ...Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { command: fakeCli }])),
          codex: { command: fakeCodex, defaultModel: "gpt-6.2-sol", envFiles: { POLY_TEST_CODEX_KEY: fakeEnvFile } },
          cursor: { command: fakeCli, defaultModel: "openai/gpt-6.2-sol" },
          qoder: { command: fakeCli, enabled: false },
        },
      }),
      "utf8",
    );
    const client = new StdioMcpClient(serverBundle, dataDir, cfgPath);

    try {
      const init = (await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "poly-swarm-test", version: "1.0.0" },
      })) as { capabilities?: { tools?: unknown; resources?: unknown } };

      assert.ok(init.capabilities?.tools);
      assert.ok(init.capabilities?.resources);
      client.notify("notifications/initialized");

      const toolsRes = (await client.request("tools/list")) as {
        tools: Array<{ name: string; _meta?: Record<string, unknown> }>;
      };
      const byName = new Map(toolsRes.tools.map((t) => [t.name, t]));

      for (const expectedModelTool of [
        "poly_swarm_open",
        "poly_swarm_hub",
        "poly_swarm_dispatch",
        "poly_swarm_recap",
        "poly_native",
        "poly_swarm",
        "poly_board_post",
        "poly_board_read",
        "poly_board_wait",
        "poly_worker_inspect",
        "poly_workflow",
        "poly_deliverable_workflow",
        "poly_workflow_route",
        "poly_team_workflow_default",
      ]) {
        assert.ok(byName.has(expectedModelTool), `Missing model tool: ${expectedModelTool}`);
      }

      const recapMeta = byName.get("poly_swarm_recap")?._meta as
        | {
            ui?: { resourceUri?: string };
            "com.google.antigravity/ui"?: unknown;
            "openai/ui"?: { preferredModelDisplayMode?: string };
          }
        | undefined;
      assert.equal(recapMeta?.ui?.resourceUri, "ui://poly-swarm/inline-nodes.html");
      assert.equal(recapMeta?.["com.google.antigravity/ui"], undefined);
      assert.equal(recapMeta?.["openai/ui"]?.preferredModelDisplayMode, "inline");

      const openMeta = byName.get("poly_swarm_open")?._meta as
        | {
            ui?: { resourceUri?: string };
            "com.google.antigravity/ui"?: { entrypoints?: Array<{ type: string; title: string }> };
          }
        | undefined;
      assert.equal(openMeta?.ui?.resourceUri, "ui://poly-swarm/dashboard.html");
      const entryTypes = openMeta?.["com.google.antigravity/ui"]?.entrypoints?.map((e) => e.type) ?? [];
      assert.ok(entryTypes.includes("aux_pane"));
      assert.equal(entryTypes.includes("global"), false);

      const hubMeta = byName.get("poly_swarm_hub")?._meta as
        | {
            ui?: { resourceUri?: string };
            "com.google.antigravity/ui"?: { entrypoints?: Array<{ type: string; title: string }> };
          }
        | undefined;
      assert.equal(hubMeta?.ui?.resourceUri, "ui://poly-swarm/dashboard.html");
      const hubEntryTypes = hubMeta?.["com.google.antigravity/ui"]?.entrypoints?.map((e) => e.type) ?? [];
      assert.deepEqual(hubEntryTypes, ["global"]);

      const hubCall = (await client.request("tools/call", {
        name: "poly_swarm_hub",
        arguments: {},
      })) as {
        isError?: boolean;
        structuredContent?: { surface?: string; swarm?: unknown; ui_focus?: { workbench_alive?: boolean } };
      };
      assert.notEqual(hubCall.isError, true);
      assert.equal(hubCall.structuredContent?.surface, "global");
      assert.equal(hubCall.structuredContent?.swarm, null);
      assert.equal(hubCall.structuredContent?.ui_focus?.workbench_alive, false);

      const dispatchMeta = byName.get("poly_swarm_dispatch")?._meta as
        | {
            ui?: { resourceUri?: string };
            "com.google.antigravity/ui"?: unknown;
            "openai/ui"?: { preferredModelDisplayMode?: string };
          }
        | undefined;
      assert.equal(dispatchMeta?.ui?.resourceUri, "ui://poly-swarm/inline-nodes.html");
      assert.equal(dispatchMeta?.["com.google.antigravity/ui"], undefined);
      assert.equal(dispatchMeta?.["openai/ui"]?.preferredModelDisplayMode, "inline");

      const scheduleMeta = byName.get("poly_swarm_schedule")?._meta as
        | {
            ui?: { resourceUri?: string };
            "openai/ui"?: { preferredModelDisplayMode?: string };
          }
        | undefined;
      assert.equal(scheduleMeta?.ui?.resourceUri, INLINE_APP_URI);
      assert.equal(scheduleMeta?.["openai/ui"]?.preferredModelDisplayMode, "inline");

      const swarmControlMeta = byName.get("poly_swarm")?._meta as
        | { ui?: { resourceUri?: string } }
        | undefined;
      assert.equal(swarmControlMeta?.ui?.resourceUri, undefined);

      for (const appTool of [
        "app_get_dashboard",
        "app_native_action",
        "app_native_events",
        "app_native_messages",
        "app_respond_approval",
        "app_team_action",
        "app_preferences",
        "app_focus_worker",
        "app_get_worker_detail",
        "app_get_turn_events",
        "app_board_post",
        "app_worker_action",
        "app_evaluate_candidates",
        "app_list_backend_models",
        "app_update_backend_config",
        "app_get_dispatch_graph",
        "app_get_dispatch_policy",
        "app_update_dispatch_policy",
      ]) {
        const meta = byName.get(appTool)?._meta as { ui?: { visibility?: string[] } } | undefined;
        assert.deepEqual(meta?.ui?.visibility, ["app"], `Tool ${appTool} must be app-only`);
      }

      for (const resUri of [
        "ui://poly-swarm/dashboard.html",
        "ui://poly-swarm/inline-nodes.html",
      ]) {
        const resRead = (await client.request("resources/read", {
          uri: resUri,
        })) as {
          contents: Array<{ uri: string; mimeType: string; text: string }>;
        };
        const htmlItem = resRead.contents[0]!;
        assert.equal(htmlItem.mimeType, "text/html;profile=mcp-app");
        assert.ok(htmlItem.text.includes("Poly Swarm"));
        const maxBytes = resUri.endsWith("/dashboard.html") ? 2 * 1024 * 1024 : 1024 * 1024;
        assert.ok(Buffer.byteLength(htmlItem.text, "utf8") < maxBytes);
        assert.equal(/<script[^>]+src=["']https?:/i.test(htmlItem.text), false);
        if (resUri === "ui://poly-swarm/inline-nodes.html") {
          assert.equal(
            htmlItem.text.includes("请调用 poly_swarm_open"),
            false,
            "inline UI must not auto-send poly_swarm_open prompts into chat queue",
          );
        }
        if (resUri === "ui://poly-swarm/dashboard.html") {
          assert.ok(htmlItem.text.includes("工作台"));
          assert.ok(htmlItem.text.includes("流程"));
          assert.ok(htmlItem.text.includes("群聊"));
          assert.ok(htmlItem.text.includes("人力"));
          assert.ok(htmlItem.text.includes("人力资源"));
          assert.ok(htmlItem.text.includes("项目组历史"));
          assert.ok(htmlItem.text.includes("设置"));
        }
      }

      // Local-only CLI detection + explicit disabled state wording (zero model calls)
      const backendsCall = (await client.request("tools/call", {
        name: "poly_swarm",
        arguments: { action: "backends" },
      })) as {
        content?: Array<{ text?: string }>;
        structuredContent?: {
          backends?: Array<{ backend: string; installed: number }>;
        };
      };
      const backendsText = backendsCall.content?.[0]?.text ?? "";
      assert.ok(
        backendsText.includes("- qoder: disabled (in config)"),
        `Expected disabled wording in:\n${backendsText}`,
      );
      const health = backendsCall.structuredContent?.backends ?? [];
      assert.equal(health.length, REAL_BACKEND_IDS.length);
      const installedIds = health.filter((b) => b.installed === 1).map((b) => b.backend);
      for (const expectedInstalled of ["agy", "cursor", "grok", "opencode", "trae"]) {
        assert.ok(
          installedIds.includes(expectedInstalled),
          `Expected '${expectedInstalled}' to be detected locally; got: ${installedIds.join(",")}`,
        );
      }

      // Verify global surface does not claim workbench_alive before workbench opens
      const globalDashRes = (await client.request("tools/call", {
        name: "app_get_dashboard",
        arguments: { surface: "global" },
      })) as { isError?: boolean; structuredContent?: { ui_focus?: { workbench_alive?: boolean } } };
      assert.notEqual(globalDashRes.isError, true);
      assert.equal(globalDashRes.structuredContent?.ui_focus?.workbench_alive, false);

      // An empty workbench starts unbound when no swarms exist.
      const openEmptyRes = (await client.request("tools/call", {
        name: "poly_swarm_open",
        arguments: {},
      })) as {
        isError?: boolean;
        structuredContent?: { swarm?: unknown; backends?: unknown[]; ui_focus?: { tab?: string } };
      };
      assert.notEqual(openEmptyRes.isError, true);
      assert.equal(openEmptyRes.structuredContent?.swarm, null);
      assert.equal(openEmptyRes.structuredContent?.backends?.length, REAL_BACKEND_IDS.length);
      assert.equal(openEmptyRes.structuredContent?.ui_focus?.tab, "detail");

      // The SDK exposes the JSON-RPC request's _meta in the tool callback.
      const createdRes = (await client.request("tools/call", {
        name: "poly_swarm",
        arguments: { action: "create", title: "Session A" },
        _meta: { conversationId: "host-chat", workspacePath: pathToFileURL(dataDir).href },
      })) as { isError?: boolean; structuredContent?: DashboardSnapshot };
      assert.notEqual(createdRes.isError, true);
      const swId = createdRes.structuredContent?.swarm?.id;
      const teamId = createdRes.structuredContent?.team?.id;
      assert.ok(swId);
      assert.ok(teamId);
      assert.equal(createdRes.structuredContent?.swarm?.repo_root, dataDir);
      assert.equal(createdRes.structuredContent?.active_conversation_id, "host-chat");

      const defaultWorkbenchAfterCreate = (await client.request("tools/call", {
        name: "poly_swarm_open",
        arguments: {},
      })) as { structuredContent?: DashboardSnapshot };
      assert.equal(defaultWorkbenchAfterCreate.structuredContent?.swarm?.id, swId);
      assert.equal(defaultWorkbenchAfterCreate.structuredContent?.match_reason, "recent_active_team");

      const disabledAutoAfterCreate = (await client.request("tools/call", {
        name: "poly_swarm_open",
        arguments: { auto_select: false },
      })) as { structuredContent?: DashboardSnapshot };
      assert.equal(disabledAutoAfterCreate.structuredContent?.swarm, null);
      assert.equal(disabledAutoAfterCreate.structuredContent?.match_reason, "none");
      assert.ok((disabledAutoAfterCreate.structuredContent?.teams?.length ?? 0) >= 1);

      const autoSelectAfterCreate = (await client.request("tools/call", {
        name: "poly_swarm_open",
        arguments: { auto_select: true },
      })) as { structuredContent?: DashboardSnapshot };
      assert.equal(autoSelectAfterCreate.structuredContent?.swarm?.id, swId);
      assert.equal(autoSelectAfterCreate.structuredContent?.match_reason, "recent_active_team");
      assert.deepEqual(autoSelectAfterCreate.structuredContent?.swarms, []);

      // Unbound new conversation must stay isolated even when same workspace exists
      const unboundOpen = (await client.request("tools/call", {
        name: "poly_swarm_open",
        arguments: {},
        _meta: { conversationId: "unbound-chat", workspacePath: pathToFileURL(dataDir).href },
      })) as { structuredContent?: DashboardSnapshot };
      assert.equal(unboundOpen.structuredContent?.swarm, null);
      assert.equal(unboundOpen.structuredContent?.match_reason, "none");

      // Namespaced host metadata resolves bound session accurately
      const namespacedOpen = (await client.request("tools/call", {
        name: "poly_swarm_open",
        arguments: {},
        _meta: { "com.google.antigravity/conversationId": "host-chat" },
      })) as { structuredContent?: DashboardSnapshot };
      assert.equal(namespacedOpen.structuredContent?.swarm?.id, swId);
      assert.equal(namespacedOpen.structuredContent?.match_reason, "conversation_binding");

      const globalAfterCreate = (await client.request("tools/call", {
        name: "poly_swarm_open",
        arguments: { surface: "global" },
      })) as { structuredContent?: DashboardSnapshot };
      assert.equal(globalAfterCreate.structuredContent?.swarm, null);
      assert.equal(globalAfterCreate.structuredContent?.teams?.[0]?.team.id, teamId);

      const boundOpen = (await client.request("tools/call", {
        name: "poly_swarm_open",
        arguments: { conversation_id: "host-chat", auto_select: false },
        _meta: { conversationId: "different-chat" },
      })) as { structuredContent?: DashboardSnapshot };
      assert.equal(boundOpen.structuredContent?.active_conversation_id, "host-chat");
      assert.equal(boundOpen.structuredContent?.swarm?.id, swId);
      assert.equal(boundOpen.structuredContent?.match_reason, "conversation_binding");

      const attached = (await client.request("tools/call", {
        name: "app_team_action",
        arguments: { action: "attach", team_id: teamId },
        _meta: { threadId: "second-window" },
      })) as { isError?: boolean; structuredContent?: TeamAttachResult };
      assert.notEqual(attached.isError, true);
      assert.equal(attached.structuredContent?.binding?.conversation_id, "second-window");
      assert.equal(attached.structuredContent?.snapshot.swarm?.id, swId);

      const teamList = (await client.request("tools/call", {
        name: "poly_swarm",
        arguments: { action: "teams", conversation_id: "second-window" },
      })) as { structuredContent?: { teams: TeamSummary[] } };
      const team = teamList.structuredContent?.teams.find((item) => item.team.id === teamId);
      assert.equal(team?.is_bound_to_current, true);
      assert.equal(team?.bound_conversations, 2);

      // Inspecting another swarm via app_get_dashboard must NOT overwrite existing window bindings
      const secondTeamCreate = (await client.request("tools/call", {
        name: "poly_swarm",
        arguments: { action: "create", title: "Session B", repo_root: dataDir },
      })) as { isError?: boolean; structuredContent?: DashboardSnapshot };
      assert.notEqual(secondTeamCreate.isError, true);
      const swB = secondTeamCreate.structuredContent?.swarm?.id;
      assert.ok(swB);
      const inspectOther = (await client.request("tools/call", {
        name: "app_get_dashboard",
        arguments: { swarm_id: swB, surface: "workbench" },
        _meta: { conversationId: "host-chat" },
      })) as { isError?: boolean; structuredContent?: DashboardSnapshot };
      assert.notEqual(inspectOther.isError, true);
      assert.equal(inspectOther.structuredContent?.swarm?.id, swB);
      const verifyBoundA = (await client.request("tools/call", {
        name: "app_get_dashboard",
        arguments: { surface: "workbench", auto_select: false },
        _meta: { conversationId: "host-chat" },
      })) as { structuredContent?: DashboardSnapshot };
      assert.equal(verifyBoundA.structuredContent?.swarm?.id, swId);
      assert.equal(verifyBoundA.structuredContent?.match_reason, "conversation_binding");

      const preferences = async (args: Record<string, unknown>) => (await client.request("tools/call", {
        name: "app_preferences", arguments: args,
      })) as { isError?: boolean; structuredContent?: { ui_preferences: UiPreferencesRecord } };
      assert.equal((await preferences({ op: "get" })).structuredContent?.ui_preferences.theme, "system");
      const changed = await preferences({ op: "set", patch: { theme: "dark", language: "en" } });
      assert.notEqual(changed.isError, true);
      assert.equal(changed.structuredContent?.ui_preferences.theme, "dark");
      assert.equal(changed.structuredContent?.ui_preferences.language, "en");
      assert.deepEqual((await preferences({ op: "get" })).structuredContent, changed.structuredContent);

      const staffList = (await client.request("tools/call", {
        name: "app_staff_roster",
        arguments: { op: "list" },
      })) as { isError?: boolean; structuredContent?: { staff_roster?: Array<{ id: string; name: string }> } };
      assert.notEqual(staffList.isError, true);
      assert.equal(staffList.structuredContent?.staff_roster?.length, 13);

      const staffAdded = (await client.request("tools/call", {
        name: "app_staff_roster",
        arguments: {
          op: "upsert",
          member: {
            name: "Nova",
            title: "Motion Lead",
            avatar: "mia",
            backend: "trae",
            model: "auto",
            effort: "high",
            role: "author",
            capability: "author",
            bio: "Animation lead",
            enabled: true,
          },
        },
      })) as { isError?: boolean; structuredContent?: { staff_roster?: Array<{ id: string; name: string }> } };
      assert.notEqual(staffAdded.isError, true);
      assert.equal(staffAdded.structuredContent?.staff_roster?.length, 14);
      const novaId = staffAdded.structuredContent?.staff_roster?.find((m) => m.name === "Nova")?.id;
      assert.ok(novaId);

      const modelRoster = await client.request("tools/call", {
        name: "poly_swarm", arguments: { action: "staff" },
      }) as { structuredContent: { staff: Array<{ id: string; company_id: string | null }> } };
      assert.equal(modelRoster.structuredContent.staff.find((s) => s.id === novaId)?.company_id, null);
      const council = await client.request("tools/call", {
        name: "poly_swarm", arguments: { action: "preview_council", mode: "rigorous" },
      }) as { structuredContent: { mode: string; routing_enabled: boolean; council: { enabled: boolean } } };
      assert.equal(council.structuredContent.mode, "rigorous");
      assert.equal(council.structuredContent.routing_enabled, false);
      assert.equal(council.structuredContent.council.enabled, true);
      const missingScope = await client.request("tools/call", {
        name: "poly_swarm", arguments: { action: "preview_council", swarm_id: "sw-missing" },
      }) as { isError?: boolean };
      assert.equal(missingScope.isError, true);

      const staffDeleted = (await client.request("tools/call", {
        name: "app_staff_roster",
        arguments: { op: "delete", id: novaId },
      })) as { isError?: boolean; structuredContent?: { staff_roster?: Array<{ id: string; name: string }> } };
      assert.notEqual(staffDeleted.isError, true);
      assert.equal(staffDeleted.structuredContent?.staff_roster?.length, 13);

      const staffReset = (await client.request("tools/call", {
        name: "app_staff_roster",
        arguments: { op: "reset" },
      })) as { isError?: boolean; structuredContent?: { staff_roster?: Array<{ id: string; name: string }> } };
      assert.notEqual(staffReset.isError, true);
      assert.equal(staffReset.structuredContent?.staff_roster?.length, 13);

      for (const nextTab of ["detail", "graph", "board", "usage", "settings"] as const) {
        const res = (await client.request("tools/call", {
          name: "poly_swarm_open",
          arguments: { swarm_id: swId, tab: nextTab },
        })) as {
          isError?: boolean;
          structuredContent?: {
            projected?: boolean;
            board_tail?: unknown[];
            workflows?: unknown[];
            dispatch_policy?: unknown;
            dispatch_graph?: unknown;
            swarm?: { id?: string; plan_json?: string | null };
            ui_focus?: { swarm_id?: string; tab?: string };
          };
        };
        assert.notEqual(res.isError, true);
        assert.equal(res.structuredContent?.projected, true);
        assert.deepEqual(res.structuredContent?.board_tail, []);
        assert.deepEqual(res.structuredContent?.workflows, []);
        assert.equal(res.structuredContent?.dispatch_policy, null);
        assert.equal(res.structuredContent?.dispatch_graph, null);
        assert.equal(res.structuredContent?.swarm?.id, swId);
        assert.equal(res.structuredContent?.swarm?.plan_json, null);
        assert.equal(res.structuredContent?.ui_focus?.swarm_id, swId);
        assert.equal(res.structuredContent?.ui_focus?.tab, nextTab);
      }

      // Verify policy & graph actions on poly_swarm and app-only tools
      const setPolicyRes = (await client.request("tools/call", {
        name: "poly_swarm",
        arguments: {
          action: "policy",
          policy_op: "set",
          policy_scope: "session",
          swarm_id: swId,
          policy: {
            identities: {
              "qa-lead": { label: "QA 主审", base_role: "verifier", capability: "verifier", skill_paths: [".agents/skills/qa/SKILL.md"] },
            },
            topology: [{ from: "qa-lead", to: "w-slim", kind: "review" }],
          },
        },
      })) as {
        isError?: boolean;
        structuredContent?: { policy?: { identities?: Record<string, { label?: string; skill_paths?: string[] }> } };
      };
      assert.notEqual(setPolicyRes.isError, true);
      assert.equal(setPolicyRes.structuredContent?.policy?.identities?.["qa-lead"]?.label, "QA 主审");
      assert.deepEqual(setPolicyRes.structuredContent?.policy?.identities?.["qa-lead"]?.skill_paths, [".agents/skills/qa/SKILL.md"]);

      const graphToolRes = (await client.request("tools/call", {
        name: "poly_swarm",
        arguments: { action: "graph", swarm_id: swId },
      })) as {
        isError?: boolean;
        structuredContent?: { graph?: { swarm_id?: string; edges?: unknown[] } };
      };
      assert.notEqual(graphToolRes.isError, true);
      assert.equal(graphToolRes.structuredContent?.graph?.swarm_id, swId);
      assert.ok((graphToolRes.structuredContent?.graph?.edges?.length ?? 0) >= 1);

      const dispatchSlimRes = (await client.request("tools/call", {
        name: "poly_swarm_dispatch",
        _meta: { conversationId: "host-chat" },
        arguments: {
          workers: [
            {
              name: "w-slim",
              role: "author",
              backend: "mock",
              workspace_mode: "inherit",
              brief: { objective: "Locate the broken receipt", evidence: "Observed update", deliverable: '[MOCK:{"text":"hi"}]', constraints: "Read fixture only" },
            },
          ],
        },
      })) as {
        isError?: boolean;
        structuredContent?: {
          projected?: boolean;
          board_tail?: unknown[];
          swarm?: { id?: string };
          workers?: Array<{ name: string; latest_turn?: { output_text?: string | null } | null }>;
        };
      };
      assert.notEqual(dispatchSlimRes.isError, true);
      assert.equal(dispatchSlimRes.structuredContent?.projected, true);
      assert.deepEqual(dispatchSlimRes.structuredContent?.board_tail, []);
      assert.equal(dispatchSlimRes.structuredContent?.swarm?.id, swId);
      const wSlim = dispatchSlimRes.structuredContent?.workers?.find((w) => w.name === "w-slim");
      assert.ok(wSlim);
      if (wSlim.latest_turn) {
        assert.equal(wSlim.latest_turn.output_text, null);
      }

      const board = await client.request("tools/call", {
        name: "poly_board_read", arguments: { swarm_id: swId, limit: 200 },
      }) as { structuredContent?: { messages?: Array<{ text: string }> } };
      assert.ok(board.structuredContent?.messages?.some(m =>
        m.text.startsWith("@w-slim Locate the broken receipt\n\n依据：Observed update") && m.text.endsWith("范围与权限：Read fixture only")));

      const followUp = (await client.request("tools/call", { name: "poly_board_post", arguments: {
        swarm_id: swId, text: { recipient: "w-slim", objective: "Check the same receipt", deliverable: "Report the evidence" },
      } })) as { isError?: boolean; structuredContent?: { message: { tag: string; text: string }; woken: string[] } };
      assert.notEqual(followUp.isError, true);
      assert.equal(followUp.structuredContent?.message.tag, "brief");
      assert.match(followUp.structuredContent!.message.text, /^@w-slim Check the same receipt/);
      const ambiguous = (await client.request("tools/call", { name: "poly_board_post", arguments: {
        swarm_id: swId, text: { recipient: "w-slim", objective: "Ask @all to review", deliverable: "Report" },
      } })) as {isError?:boolean};
      assert.equal(ambiguous.isError, true);

      const appDashRes = (await client.request("tools/call", {
        name: "app_get_dashboard",
        arguments: { surface: "workbench" },
        _meta: { conversationId: "second-window" },
      })) as { isError?: boolean; structuredContent?: DashboardSnapshot };
      assert.notEqual(appDashRes.isError, true);
      assert.equal(appDashRes.structuredContent?.swarm?.id, swId);
      assert.equal(appDashRes.structuredContent?.match_reason, "conversation_binding");
      assert.ok(typeof appDashRes.structuredContent?.generated_at === "number");

      const focusRes = (await client.request("tools/call", {
        name: "app_focus_worker",
        arguments: { swarm_id: swId, worker_name: "dev", tab: "board" },
      })) as {
        isError?: boolean;
        structuredContent?: { swarm_id?: string; worker_name?: string; tab?: string; workbench_alive?: boolean; seq?: number };
      };
      assert.notEqual(focusRes.isError, true);
      assert.equal(focusRes.structuredContent?.swarm_id, swId);
      assert.equal(focusRes.structuredContent?.worker_name, "dev");
      assert.equal(focusRes.structuredContent?.tab, "board");
      assert.equal(focusRes.structuredContent?.workbench_alive, true);
      assert.ok((focusRes.structuredContent?.seq ?? 0) >= 1);

      const listModels = async (refresh = false) => {
        const result = (await client.request("tools/call", {
          name: "app_list_backend_models", arguments: { refresh },
        })) as { isError?: boolean; structuredContent?: { models?: Record<string, BackendModelOption[]> } };
        assert.notEqual(result.isError, true);
        return result.structuredContent?.models;
      };
      const models = await listModels();
      assert.ok(Array.isArray(models?.codebuddy));
      assert.equal(models?.trae?.[0]?.id, "auto");
      assert.equal(models?.trae?.[0]?.source, "fallback");
      assert.deepEqual(models?.codex?.map(({ id, label, source }) => [id, label, source]), [
        ["provider-model-a", "Provider Model A", "detected"], ["provider-model-b", "provider-model-b", "detected"],
      ]);
      fs.writeFileSync(failCatalog, "");
      assert.deepEqual((await listModels(true))?.codex, []);

      const author = (await client.request("tools/call", {
        name: "poly_swarm",
        arguments: {
          action: "add", swarm_id: swId, name: "codex-dev", role: "author",
          backend: "codex", model: "gpt-6.2-sol", workspace_mode: "inherit", brief: "Local fixture only",
        },
      })) as { isError?: boolean };
      assert.notEqual(author.isError, true);
      const candidateRes = (await client.request("tools/call", {
        name: "app_evaluate_candidates",
        arguments: { swarm_id: swId, capability: "verifier", identity_id: "verifier", review_of: "@codex-dev" },
      })) as { isError?: boolean; structuredContent?: { candidates: CandidateEvaluation[] } };
      assert.notEqual(candidateRes.isError, true);
      const candidates = candidateRes.structuredContent?.candidates ?? [];
      assert.ok(candidates.find((c) => c.backend === "cursor")?.gate_failures.some((g) => g.gate === "G6"));
      assert.ok(candidates.find((c) => c.backend === "opencode")?.gate_failures.some((g) => g.gate === "G4"));
      assert.equal(candidates.filter((c) => c.recommended).length, 1);
      assert.equal(candidates.find((c) => c.recommended)?.eligible, true);

      const recapActiveRes = (await client.request("tools/call", {
        name: "poly_swarm_recap",
        _meta: { conversationId: "host-chat" },
        arguments: { swarm_id: swId },
      })) as {
        isError?: boolean;
        content?: Array<{ text?: string }>;
        structuredContent?: {
          projected?: boolean;
          inline_mode?: string;
          default_collapsed?: boolean;
          swarm?: { id?: string; status?: string };
        };
      };
      assert.notEqual(recapActiveRes.isError, true);
      assert.equal(recapActiveRes.structuredContent?.projected, true);
      assert.equal(recapActiveRes.structuredContent?.inline_mode, "recap");
      assert.equal(recapActiveRes.structuredContent?.default_collapsed, true);
      assert.equal(recapActiveRes.structuredContent?.swarm?.id, swId);
      assert.equal(recapActiveRes.structuredContent?.swarm?.status, "active");
      assert.match(recapActiveRes.content?.[0]?.text ?? "", /@w-slim/);

      const silent = (await client.request("tools/call", {
        name: "app_board_post",
        arguments: { swarm_id: swId, text: "@all do not wake", suppress_wake: true },
      })) as { isError?: boolean; structuredContent?: { message: BoardMessage; woken: string[] } };
      assert.notEqual(silent.isError, true);
      assert.equal(silent.structuredContent?.message.suppress_wake, 1);
      assert.deepEqual(silent.structuredContent?.woken, []);

      const finish = (await client.request("tools/call", {
        name: "poly_swarm",
        arguments: { action: "finish", swarm_id: swId, summary: "Completed" },
      })) as { isError?: boolean; structuredContent?: { swarm?: { status: string } } };
      assert.notEqual(finish.isError, true);
      assert.equal(finish.structuredContent?.swarm?.status, "done");

      const recapDoneRes = (await client.request("tools/call", {
        name: "poly_swarm_recap",
        _meta: { conversationId: "host-chat" },
        arguments: { swarm_id: swId, finish: true, summary: "Stdio E2E recap finished" },
      })) as {
        isError?: boolean;
        content?: Array<{ text?: string }>;
        structuredContent?: {
          swarm?: { id?: string; status?: string };
        };
      };
      assert.notEqual(recapDoneRes.isError, true);
      assert.equal(recapDoneRes.structuredContent?.swarm?.id, swId);
      assert.equal(recapDoneRes.structuredContent?.swarm?.status, "done");
      assert.match(recapDoneRes.content?.[0]?.text ?? "", /@w-slim/);

      const recapFinishB = (await client.request("tools/call", {
        name: "poly_swarm_recap",
        arguments: { swarm_id: swB, finish: true, summary: "Session B recap finished" },
      })) as {
        isError?: boolean;
        structuredContent?: {
          projected?: boolean;
          inline_mode?: string;
          default_collapsed?: boolean;
          swarm?: { id?: string; status?: string };
        };
      };
      assert.notEqual(recapFinishB.isError, true);
      assert.equal(recapFinishB.structuredContent?.projected, true);
      assert.equal(recapFinishB.structuredContent?.inline_mode, "recap");
      assert.equal(recapFinishB.structuredContent?.default_collapsed, true);
      assert.equal(recapFinishB.structuredContent?.swarm?.id, swB);
      assert.equal(recapFinishB.structuredContent?.swarm?.status, "done");

      const blockedChannel = (await client.request("tools/call", {
        name: "poly_swarm",
        arguments: { action: "channel", swarm_id: swId, channel_op: "create", channel: "late" },
      })) as { isError?: boolean; content?: Array<{ text?: string }> };
      assert.equal(blockedChannel.isError, true);
      assert.match(blockedChannel.content?.[0]?.text ?? "", /read-only/);
      const blockedBoard = (await client.request("tools/call", {
        name: "app_board_post",
        arguments: { swarm_id: swId, text: "late post", suppress_wake: true },
      })) as { isError?: boolean; content?: Array<{ text?: string }> };
      assert.equal(blockedBoard.isError, true);
      assert.match(blockedBoard.content?.[0]?.text ?? "", /read-only/);
    } finally {
      await client.close();
    }
  });

  it("passes expected_sha from the coordinator MCP tool to the Git merge guard", async () => {
    const dataDir = makeTempDir("poly-mcp-merge-data-");
    const configPath = path.join(dataDir, "backends.json");
    fs.writeFileSync(configPath, JSON.stringify({
      requireIndependentReviewForMerge: false, // explicitly exercise the legacy SHA guard
      backends: Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])),
    }));
    const repo = makeTempDir("poly-mcp-merge-repo-");
    await runGit(repo, ["init", "-b", "main"]);
    await runGit(repo, ["config", "user.name", "Poly Test"]);
    await runGit(repo, ["config", "user.email", "poly@example.com"]);
    await runGit(repo, ["commit", "--allow-empty", "-m", "base"]);
    const base = (await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim();
    const wm = new WorkspaceManager();
    const db = new PolySwarmDB(dataDir);
    let swarmId: string;
    let reviewedSha: string;
    try {
      const swarm = db.createSwarm({ title: "Reviewed merge", repo_root: repo, base_branch: "main" });
      swarmId = swarm.id;
      const work = await wm.prepareWorkspace(repo, swarm.id, "dev", "share");
      db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "mock",
        workspace_mode: "share", workspace_path: work.workspacePath, worktree_branch: work.worktreeBranch,
      });
      fs.writeFileSync(path.join(work.workspacePath, "reviewed.txt"), "approved\n");
      await wm.commitAllIfDirty(work.workspacePath, "reviewed change");
      reviewedSha = (await runGit(work.workspacePath, ["rev-parse", "HEAD"])).stdout.trim();
    } finally {
      db.close();
    }
    const client = new StdioMcpClient(path.resolve("dist/server.mjs"), dataDir, configPath);
    try {
      await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "poly-swarm-test", version: "1.0.0" },
      });
      client.notify("notifications/initialized");
      const merge = async (expected_sha: string) => (await client.request("tools/call", {
        name: "poly_swarm",
        arguments: { action: "merge", swarm_id: swarmId, name: "dev", expected_sha },
      })) as { isError?: boolean; content?: Array<{ text?: string }> };
      const stale = await merge(base);
      assert.equal(stale.isError, true);
      assert.match(stale.content?.[0]?.text ?? "", /does not match expected SHA/);
      assert.equal((await runGit(repo, ["rev-parse", "HEAD"])).stdout.trim(), base);
      assert.equal(fs.existsSync(path.join(repo, "reviewed.txt")), false);
      assert.notEqual((await merge(reviewedSha)).isError, true);
      assert.equal((await runGit(repo, ["rev-parse", "HEAD^2"])).stdout.trim(), reviewedSha);
    } finally {
      await client.close();
    }
  });

  it("enforces Origin/cross-site/Content-Type (including chunked POST) and backend enum validation on HTTP dashboard", async () => {
    const dataDir = makeTempDir("poly-http-sec-");
    const configPath = path.join(dataDir, "backends.json");
    fs.writeFileSync(configPath, JSON.stringify({
      backends: Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])),
    }));
    const db = new PolySwarmDB(dataDir);
    const config = loadPolySwarmConfig(configPath);
    const engine = new PolySwarmEngine({ db, config, agyAccounts: new AgyAccounts(dataDir, path.join(dataDir, "agy-accounts")) });
    const server = startDashboardHttpServer(engine, 0);

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const port = (server.address() as AddressInfo).port;

      const sendRawHttp = (opts: {
        method: string;
        path: string;
        headers: Record<string, string>;
        body?: string;
      }): Promise<{ status: number; body: string }> =>
        new Promise((resolve, reject) => {
          const req = http.request(
            {
              host: "127.0.0.1",
              port,
              method: opts.method,
              path: opts.path,
              headers: opts.headers,
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () =>
                resolve({
                  status: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString("utf8"),
                }),
              );
            },
          );
          req.on("error", reject);
          if (opts.body !== undefined) req.write(opts.body);
          req.end();
        });

      const get = (path: string) => sendRawHttp({ method: "GET", path, headers: { Host: `127.0.0.1:${port}` } });
      const origin = `http://127.0.0.1:${port}`;
      const tokenHeader = "X-Poly-Swarm-Action-Token";
      const token = engine.getUiActionToken();
      const writeHeaders = { "Content-Type": "application/json", Origin: origin, [tokenHeader]: token };
      const post = (path: string, body: Record<string, unknown>) => sendRawHttp({
        method: "POST", path, headers: writeHeaders, body: JSON.stringify(body),
      });
      const linkRoot = makeTempDir("poly-http-link-");
      const other = await engine.createSwarm({ title: "Other session", repo_root: linkRoot, conversation_id: "link-window" });
      const linked = async (query: string): Promise<DashboardSnapshot> =>
        JSON.parse((await get(`/api/dashboard?swarm_id=${other.id}&${query}`)).body);
      const fromLink = await linked("surface=workbench");
      assert.equal(fromLink.development_conversation_id, "link-window");
      assert.equal(fromLink.active_conversation_id, null, "a task link must not select the host's active chat");
      assert.equal((await linked("surface=global")).development_conversation_id, undefined);
      assert.equal((await linked("surface=workbench&conversation_id=another")).development_conversation_id, undefined);
      assert.equal(db.getSessionBinding("another"), null);
      const next = await engine.createSwarm({ title: "New wave", repo_root: linkRoot, conversation_id: "link-window" });
      assert.equal((await linked("surface=workbench")).development_conversation_id, undefined, "old URLs cannot borrow a newer binding");
      assert.equal(db.getSessionBinding("link-window")?.active_swarm_id, next.id);
      const active = await engine.createSwarm({ title: "Current session", repo_root: dataDir });
      const teamId = active.team_id!;
      db.addWorker({
        swarm_id: active.id, name: "dev", role: "author", capability: "author",
        backend: "codex", model: "gpt-6.2-sol", workspace_mode: "inherit", workspace_path: dataDir,
      });
      for (const query of ["?surface=global", `?swarm_id=${active.id}&surface=workbench`]) {
        const response = await get(`/api/dashboard${query}`);
        assert.equal(response.status, 200);
        assert.equal(Object.hasOwn(JSON.parse(response.body), "ui_action_token"), false);
        assert.ok(!response.body.includes(token), "dashboard response must not contain the action token");
      }

      const companyId = `agy-${"b".repeat(24)}`;
      db.addAgyCompany(companyId, "Original company");
      const writes: Array<[string, Record<string, unknown>]> = [
        ["/api/worker-action", { action: "cancel", swarm_id: active.id, name: "dev" }],
        ["/api/board", { swarm_id: active.id, text: "Authorized board fixture", suppress_wake: true }],
        ["/api/backend-config", { updates: [{ backend: "codex", enabled: false }] }],
        ["/api/policy", { scope: "session", swarm_id: active.id, patch: {} }],
        ["/api/staff-roster", { op: "upsert", member: { id: "auth-fixture", name: "Auth Fixture", backend: "codex", role: "author" } }],
        ["/api/agy-companies", { op: "update", id: companyId, config: {
          name: "Authorized company", enabled: false, default_model: null, default_effort: null,
        } }],
        ["/api/team-action", { action: "rename", team_id: teamId, name: "Authorized team" }],
        ["/api/preferences", { patch: { theme: "light" } }],
        ["/api/focus", { swarm_id: active.id, worker_name: "dev", tab: "board" }],
      ];
      for (const [endpoint, body] of writes) {
        const send = (headers: Record<string, string>, payload = body) => sendRawHttp({
          method: "POST", path: endpoint,
          headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(payload),
        });
        const wrongPort = port === 65535 ? 65534 : port + 1;
        for (const [label, headers, expectedError] of [
          ["missing Origin", { [tokenHeader]: token }, "origin"],
          ["wrong Origin port", { Origin: `http://127.0.0.1:${wrongPort}`, [tokenHeader]: token }, "origin"],
          ["missing token", { Origin: origin }, "token"],
          ["wrong token", { Origin: origin, [tokenHeader]: "0".repeat(48) }, "token"],
        ] as const) {
          const denied = await send(headers);
          assert.equal(denied.status, 403, `${endpoint}: ${label}`);
          assert.match(denied.body, new RegExp(expectedError, "i"));
        }
        const accepted = endpoint === "/api/preferences"
          ? await send({ Origin: origin }, { ...body, action_token: token })
          : await send({ Origin: origin, [tokenHeader]: token });
        assert.equal(accepted.status, 200, `${endpoint}: ${accepted.body}`);
        assert.ok(!accepted.body.includes(token), `${endpoint}: response must not echo the action token`);
      }
      assert.equal(db.readBoardTail(active.id).filter((message) => message.text === "Authorized board fixture").length, 1);
      assert.equal(db.getTeam(teamId)?.name, "Authorized team");
      assert.equal(db.getCompany(companyId)?.name, "Authorized company");
      assert.equal(engine.getUiPreferences().theme, "light");
      assert.equal((await sendRawHttp({
        method: "POST", path: "/api/preferences", headers: { ...writeHeaders, [tokenHeader]: "0".repeat(48) },
        body: JSON.stringify({ patch: { theme: "dark" }, action_token: token }),
      })).status, 403, "an invalid header must not fall back to a valid body token");
      const invalidContext: Array<Record<string, string>> = [
        { Origin: `${origin}/path` }, { "Sec-Fetch-Site": "cross-site" },
      ];
      for (const headers of invalidContext) {
        assert.equal((await sendRawHttp({
          method: "POST", path: "/api/preferences", headers: { ...writeHeaders, ...headers },
          body: JSON.stringify({ patch: { theme: "dark" } }),
        })).status, 403);
      }
      assert.equal(engine.getUiPreferences().theme, "light");

      const postBoard = (text: string, suppress_wake: boolean) => sendRawHttp({
        method: "POST",
        path: "/api/board",
        headers: writeHeaders,
        body: JSON.stringify({ swarm_id: active.id, text, suppress_wake }),
      });
      const silent = await postBoard("@dev quiet update", true);
      assert.equal(silent.status, 200);
      const posted = JSON.parse(silent.body) as { message: BoardMessage; woken: string[] };
      assert.equal(posted.message.suppress_wake, 1);
      assert.deepEqual(posted.woken, []);
      assert.deepEqual(db.listWorkerTurns(active.id, "dev"), []);

      assert.equal((await get("/api/candidates")).status, 400);
      assert.equal((await get("/api/candidates?capability=verifier&role=nope")).status, 400);
      await engine.finishSwarm(active.id);
      const attached = await post("/api/team-action", {
        action: "attach", team_id: teamId, conversation_id: "http-window", reopen: false,
      });
      assert.equal(attached.status, 200);
      const attachment = JSON.parse(attached.body) as TeamAttachResult;
      assert.ok(!attached.body.includes(token), "team action snapshots must not return the token");
      assert.equal(attachment.binding?.active_swarm_id, active.id);
      assert.equal(attachment.swarm?.status, "done");
      const teamList = await get("/api/teams?conversation_id=http-window");
      assert.equal(teamList.status, 200);
      const { teams } = JSON.parse(teamList.body) as { teams: TeamSummary[] };
      assert.equal(teams.find((item) => item.is_bound_to_current)?.team.id, teamId);
      for (const [query, reason] of [
        ["conversation_id=http-window", "conversation_binding"],
        [`team_id=${teamId}&conversation_id=http-window`, "explicit_team"],
        [`repo_root=${encodeURIComponent(dataDir)}`, "repo_match"],
      ]) {
        const matched = await get(`/api/dashboard?surface=workbench&auto_select=0&${query}`);
        assert.equal(matched.status, 200);
        const snapshot = JSON.parse(matched.body) as DashboardSnapshot;
        assert.equal(snapshot.swarm?.id, active.id);
        assert.equal(snapshot.match_reason, reason);
      }
      assert.equal((await post("/api/team-action", { action: "invalid" })).status, 400);
      assert.equal((await post("/api/team-action", { action: "attach", team_id: "missing" })).status, 404);

      const saved = await post("/api/preferences", { patch: { theme: "dark", animatedAvatars: false } });
      assert.equal(saved.status, 200);
      assert.equal((await post("/api/preferences", { patch: { theme: "invalid" } })).status, 400);
      const preferences = await get("/api/preferences");
      assert.equal(preferences.status, 200);
      const savedPreferences = JSON.parse(preferences.body) as { ui_preferences: UiPreferencesRecord };
      assert.deepEqual(savedPreferences, JSON.parse(saved.body));
      assert.equal(savedPreferences.ui_preferences.theme, "dark");
      assert.equal(savedPreferences.ui_preferences.animatedAvatars, false);

      const candidates = await get(`/api/candidates?swarm_id=${active.id}&capability=verifier&role=verifier&review_of=%40dev`);
      assert.equal(candidates.status, 200);
      const result = JSON.parse(candidates.body) as { candidates: CandidateEvaluation[] };
      assert.ok(result.candidates.find((c) => c.backend === "codex")?.gate_failures.some((g) => g.gate === "G6"));
      assert.ok(result.candidates.every((c) => !c.eligible && !c.recommended && c.gate_failures.some((g) => g.gate === "G1")));
      assert.match((await postBoard("late post", false)).body, /read-only/);
      assert.ok(!db.readBoardTail(active.id).some((m) => m.text === "late post"));
      assert.equal((await get("/codex")).status, 400);
      assert.equal((await get("/codex?swarm_id=unknown")).status, 404);
      const workbench = await get(`/codex?swarm_id=${active.id}`);
      assert.equal(workbench.status, 200);
      assert.equal(workbench.body, (await get("/")).body);
      assert.doesNotMatch(workbench.body, /<iframe\b/i);
      assert.ok(!workbench.body.includes(other.id));

      // 1. Chunked POST without Content-Length and non-JSON Content-Type -> 415
      const chunkedNonJson = await sendRawHttp({
        method: "POST",
        path: "/api/board",
        headers: {
          Host: `127.0.0.1:${port}`,
          "Transfer-Encoding": "chunked",
          "Content-Type": "text/plain",
        },
        body: '{"swarm_id":"x","text":"hi"}',
      });
      assert.equal(chunkedNonJson.status, 415);

      // 2. Cross-site Origin on POST -> 403
      const evilOrigin = await sendRawHttp({
        method: "POST",
        path: "/api/focus",
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: "https://evil.example",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(evilOrigin.status, 403);

      // 3. Invalid backend on /api/backend-config -> 400
      const badCfgBackend = await sendRawHttp({
        method: "POST",
        path: "/api/backend-config",
        headers: writeHeaders,
        body: JSON.stringify({ updates: [{ backend: "nope", enabled: false }] }),
      });
      assert.equal(badCfgBackend.status, 400);

      // 4. Invalid backend on /api/worker-action switch -> 400
      const badSwitchBackend = await sendRawHttp({
        method: "POST",
        path: "/api/worker-action",
        headers: writeHeaders,
        body: JSON.stringify({ action: "switch", swarm_id: "s1", name: "w1", backend: "nope" }),
      });
      assert.equal(badSwitchBackend.status, 400);

      // 5. Invalid scope on /api/policy -> 400, and GET /api/policy works
      const badPolicyScope = await sendRawHttp({
        method: "POST",
        path: "/api/policy",
        headers: writeHeaders,
        body: JSON.stringify({ scope: "builtin" }),
      });
      assert.equal(badPolicyScope.status, 400);

      const getPolicyOk = await sendRawHttp({
        method: "GET",
        path: "/api/policy",
        headers: { Host: `127.0.0.1:${port}` },
      });
      assert.equal(getPolicyOk.status, 200);
      assert.ok(getPolicyOk.body.includes("BUILTIN") || getPolicyOk.body.includes("builtin"));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      engine.shutdown();
      db.close();
    }
  });

  it("enforces <= 28 KiB UTF-8 byte cap without lone surrogates and supports exact cursor pagination in MCP read/wait/inspect", async () => {
    const dataDir = makeTempDir("poly-mcp-budget-data-");
    const configPath = path.join(dataDir, "backends.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        backends: Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])),
      }),
    );

    const db = new PolySwarmDB(dataDir);
    let swarmId = "";
    let turnId = "";
    const postedSeqs: number[] = [];
    const expectedEventIds: number[] = [];
    try {
      const swarm = db.createSwarm({ title: "Budget Cap Test", repo_root: dataDir });
      swarmId = swarm.id;
      db.addWorker({
        swarm_id: swarm.id,
        name: "writer",
        role: "author",
        capability: "author",
        backend: "mock",
        workspace_mode: "inherit",
        workspace_path: dataDir,
      });

      const chunk = "中文边界🚀🔥测试内容".repeat(250);
      for (let i = 0; i < 16; i++) {
        const msg = db.postBoardMessage({
          swarm_id: swarm.id,
          sender: "coordinator",
          channel: "main",
          tag: "update",
          text: `@coordinator msg-${i} ${chunk}`,
        }).message;
        postedSeqs.push(msg.seq);
      }

      const turn = db.createTurn({
        swarm_id: swarm.id,
        worker_name: "writer",
        backend: "mock",
        mode: "write",
        trigger_seq: postedSeqs[0]!,
        prompt_preview: chunk,
      });
      turnId = turn.id;
      for (let i = 0; i < 40; i++) {
        const evId = db.insertEvent({
          turn_id: turn.id,
          swarm_id: swarm.id,
          worker_name: "writer",
          seq_in_turn: i + 1,
          kind: "text",
          title: `step-${i}`,
          content: `事件#${i} ${"表情🚀汉字测试".repeat(90)}`,
        });
        expectedEventIds.push(evId);
      }
      db.completeTurn(turn.id, {
        status: "completed",
        error_kind: "none",
        output_text: `OUT ${chunk}`,
        actual_model: "mock-v2",
        duration_ms: 120,
        tool_calls_count: 1,
      });
    } finally {
      db.close();
    }

    const BUDGET = 28 * 1024;
    const hasLoneSurrogate = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
    const client = new StdioMcpClient(path.resolve("dist/server.mjs"), dataDir, configPath);
    try {
      await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "poly-budget-test", version: "1.0.0" },
      });
      client.notify("notifications/initialized");

      // Paginate poly_board_read
      const readSeqs: number[] = [];
      let since = 0;
      let boardPages = 0;
      while (true) {
        boardPages += 1;
        assert.ok(boardPages <= 30, "poly_board_read pagination exceeded safe iteration cap");
        const res = (await client.request("tools/call", {
          name: "poly_board_read",
          arguments: { swarm_id: swarmId, since, limit: 50 },
        })) as {
          isError?: boolean;
          content?: Array<{ type: string; text: string }>;
          structuredContent?: {
            messages: BoardMessage[];
            truncated: boolean;
            omitted_count: number;
            next_since: number;
          };
        };
        assert.notEqual(res.isError, true);
        const serialized = JSON.stringify({ content: res.content, structuredContent: res.structuredContent });
        assert.ok(Buffer.byteLength(serialized, "utf8") <= BUDGET);
        assert.equal(hasLoneSurrogate(serialized), false);
        const msgs = res.structuredContent?.messages ?? [];
        for (const m of msgs) readSeqs.push(m.seq);
        if (!res.structuredContent?.truncated || res.structuredContent.omitted_count === 0) break;
        assert.ok(res.structuredContent.next_since > since);
        since = res.structuredContent.next_since;
      }
      assert.deepEqual(readSeqs, postedSeqs);

      // poly_board_wait on existing oversized message stays within <= 28 KiB
      const waitRes = (await client.request("tools/call", {
        name: "poly_board_wait",
        arguments: { swarm_id: swarmId, since: postedSeqs[postedSeqs.length - 2]!, timeout_ms: 1000 },
      })) as {
        isError?: boolean;
        content?: Array<{ type: string; text: string }>;
        structuredContent?: Record<string, unknown>;
      };
      assert.notEqual(waitRes.isError, true);
      const waitSerialized = JSON.stringify({ content: waitRes.content, structuredContent: waitRes.structuredContent });
      assert.ok(Buffer.byteLength(waitSerialized, "utf8") <= BUDGET);
      assert.equal(hasLoneSurrogate(waitSerialized), false);

      // Paginate poly_worker_inspect events with after_event_id
      const seenEventIds: number[] = [];
      let afterEventId = 0;
      let inspectPages = 0;
      while (true) {
        inspectPages += 1;
        assert.ok(inspectPages <= 30, "poly_worker_inspect pagination exceeded safe iteration cap");
        const res = (await client.request("tools/call", {
          name: "poly_worker_inspect",
          arguments: {
            swarm_id: swarmId,
            name: "writer",
            turn_id: turnId,
            after_event_id: afterEventId,
            include: "all",
          },
        })) as {
          isError?: boolean;
          content?: Array<{ type: string; text: string }>;
          structuredContent?: {
            events: Array<{ id: number; content: string }>;
            events_truncated: boolean;
            next_after_event_id: number | null;
          };
        };
        assert.notEqual(res.isError, true);
        const serialized = JSON.stringify({ content: res.content, structuredContent: res.structuredContent });
        assert.ok(Buffer.byteLength(serialized, "utf8") <= BUDGET);
        assert.equal(hasLoneSurrogate(serialized), false);
        const evs = res.structuredContent?.events ?? [];
        for (const ev of evs) seenEventIds.push(ev.id);
        if (!res.structuredContent?.events_truncated) break;
        const nextId = res.structuredContent.next_after_event_id;
        assert.ok(nextId !== null && nextId > afterEventId);
        afterEventId = nextId!;
      }
      assert.deepEqual(seenEventIds, expectedEventIds);
    } finally {
      await client.close();
    }
  });

  it("supports host conversation metadata sync (mocked) and HTTP rename_conversation / assign_conversation actions", async () => {
    assert.equal(await fetchHostConversationMeta("conv-none", { env: {} }), null);
    const meta = await fetchHostConversationMeta("conv-123", {
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5999", ANTIGRAVITY_CSRF_TOKEN: "tok" },
      fetchImpl: (async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        assert.equal(headers["x-antigravity-csrf-token"], "tok");
        return new Response(
          JSON.stringify({
            annotations: { title: "Synced Antigravity Title" },
            state: { summary: "Auto summary", runState: "RUN_STATE_IDLE" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    });
    assert.deepEqual(meta, {
      title: "Synced Antigravity Title",
      summary: "Auto summary",
      runState: "RUN_STATE_IDLE",
    });

    const dataDir = makeTempDir("poly-conv-http-");
    const repoDir = makeTempDir("poly-conv-repo-");
    await runGit(repoDir, ["init"]);
    await runGit(repoDir, ["config", "user.name", "Test"]);
    await runGit(repoDir, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# test\n");
    await runGit(repoDir, ["add", "."]);
    await runGit(repoDir, ["commit", "-m", "init"]);

    const configPath = path.join(dataDir, "backends.json");
    fs.writeFileSync(configPath, JSON.stringify({
      backends: Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])),
    }));
    const db = new PolySwarmDB(dataDir);
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(configPath) });
    const sConv = await engine.createSwarm({
      title: "Main Chat Task",
      repo_root: repoDir,
      conversation_id: "conv-host-1",
    });
    const sLegacy = await engine.createSwarm({
      title: "Unassigned Call",
      repo_root: repoDir,
    });

    const srv = startDashboardHttpServer(engine, 0);
    try {
      await new Promise<void>((resolve, reject) => {
        srv.once("listening", resolve);
        srv.once("error", reject);
      });
      const port = (srv.address() as AddressInfo).port;
      const origin = `http://127.0.0.1:${port}`;
      const renameRes = await fetch(`${origin}/api/team-action`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin, "X-Poly-Swarm-Action-Token": engine.getUiActionToken() },
        body: JSON.stringify({
          action: "rename_conversation",
          conversation_id: "conv-other-caller",
          target_conversation_id: "conv-host-1",
          name: "Renamed Main Window",
        }),
      });
      assert.equal(renameRes.status, 200);
      const renamedBody = (await renameRes.json()) as { conversation_archives: { sessions: Array<{ conversation_id: string; title: string | null }> } };
      assert.equal(renamedBody.conversation_archives.sessions.find((s) => s.conversation_id === "conv-host-1")?.title, "Renamed Main Window");

      const assignRes = await fetch(`${origin}/api/team-action`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin, "X-Poly-Swarm-Action-Token": engine.getUiActionToken() },
        body: JSON.stringify({
          action: "assign_conversation",
          swarm_id: sLegacy.id,
          target_conversation_id: "conv-host-1",
        }),
      });
      assert.equal(assignRes.status, 200);
      const assignBody = (await assignRes.json()) as { conversation_archives: { sessions: Array<{ wave_count: number }>; total_unassigned: number } };
      assert.equal(assignBody.conversation_archives.total_unassigned, 0);
      assert.equal(assignBody.conversation_archives.sessions[0]?.wave_count, 2);

      // Native swarm cannot be reassigned to another conversation
      const conflictRes = await fetch(`${origin}/api/team-action`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin, "X-Poly-Swarm-Action-Token": engine.getUiActionToken() },
        body: JSON.stringify({
          action: "assign_conversation",
          swarm_id: sConv.id,
          target_conversation_id: "conv-other",
        }),
      });
      assert.equal(conflictRes.status, 409);
    } finally {
      srv.close();
      db.close();
    }
  });

  it("requires the UI action token and this server's Origin port to approve a tool call", async () => {
    const dataDir = makeTempDir("poly-http-approval-");
    const configPath = path.join(dataDir, "backends.json");
    fs.writeFileSync(configPath, JSON.stringify({
      backends: Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])),
    }));
    const db = new PolySwarmDB(dataDir);
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(configPath) });
    const server = startDashboardHttpServer(engine, 0);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const port = (server.address() as AddressInfo).port;
      const swarm = await engine.createSwarm({ title: "HTTP approval", repo_root: dataDir });
      const turn = db.createTurn({
        swarm_id: swarm.id,
        worker_name: "dev",
        backend: "mock",
        mode: "write",
        prompt_preview: "await approval",
        owner_instance_id: engine.instanceId,
      });
      const pending = engine.approvals.requestApproval({
        swarmId: swarm.id,
        workerName: "dev",
        turnId: turn.id,
        ownerInstanceId: engine.instanceId,
        backend: "mock",
        protocol: "app_server",
        connectionId: "http-conn",
        mode: "write",
        workspacePath: dataDir,
        sessionId: null,
        remainingTurnMs: 60_000,
      }, {
        rpcId: 7,
        connectionId: "http-conn",
        actionKind: "write",
        title: "Edit app.ts",
        preview: "patch",
        options: [
          { option_id: "allow-once", label: "Allow once", kind: "allow_once" },
          { option_id: "reject-once", label: "Reject", kind: "reject_once" },
        ],
      });
      await new Promise<void>((resolve, reject) => {
        const start = Date.now();
        const tick = () => {
          if (db.listSwarmApprovals(swarm.id, { status: "pending" }).length === 1) resolve();
          else if (Date.now() - start > 2000) reject(new Error("approval was not pending"));
          else setTimeout(tick, 15);
        };
        tick();
      });
      const approvalId = db.listSwarmApprovals(swarm.id, { status: "pending" })[0]!.id;
      const send = (headers: Record<string, string>, body: Record<string, unknown>) => new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/api/approvals/respond",
          headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json", ...headers },
        }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        });
        req.on("error", reject);
        req.end(JSON.stringify(body));
      });
      const baseBody = { swarm_id: swarm.id, approval_id: approvalId, decision: "allow_once" };
      const token = engine.getUiActionToken();
      const sameOrigin = { Origin: `http://127.0.0.1:${port}` };
      assert.equal((await send(sameOrigin, { swarm_id: swarm.id, approval_id: approvalId, decision: "always", action_token: token })).status, 400);
      const missingOrigin = await send({}, { ...baseBody, action_token: token });
      assert.equal(missingOrigin.status, 403);
      assert.match(missingOrigin.body, /origin/i);
      assert.equal(db.getToolApproval(approvalId)?.status, "pending");
      const expiredId = "appr-expired";
      db.insertToolApproval({
        id: expiredId,
        swarm_id: swarm.id,
        worker_name: "dev",
        turn_id: turn.id,
        owner_instance_id: engine.instanceId,
        backend: "mock",
        protocol: "app_server",
        connection_id: "http-conn",
        rpc_id_json: "9",
        session_id: null,
        vendor_turn_id: null,
        tool_call_id: null,
        mode: "write",
        action_kind: "write",
        title: "Expired edit",
        preview: "stale",
        action_fingerprint: "expired",
        options_json: JSON.stringify([
          { option_id: "allow-once", label: "Allow once", kind: "allow_once" },
          { option_id: "reject-once", label: "Reject", kind: "reject_once" },
        ]),
        status: "pending",
        decision: null,
        decision_source: null,
        reason_code: null,
        selected_option_id: null,
        created_at: Date.now() - 10_000,
        expires_at: Date.now() - 1000,
        resolved_at: null,
        delivery_status: "pending",
      } satisfies ToolApprovalRecord);
      const expired = await send(
        { Origin: `http://127.0.0.1:${port}` },
        { swarm_id: swarm.id, approval_id: expiredId, decision: "allow_once", action_token: token },
      );
      assert.equal(expired.status, 409);
      assert.match(expired.body, /expired/i);
      assert.equal((await send({}, baseBody)).status, 403);
      assert.equal((await send(sameOrigin, { ...baseBody, action_token: "wrong-token" })).status, 403);
      assert.equal((await send(
        { Origin: "http://127.0.0.1:9999" },
        { ...baseBody, action_token: engine.getUiActionToken() },
      )).status, 403);
      const localhostToken = await send(
        { Origin: `http://localhost:${port}` },
        { ...baseBody, action_token: "wrong-token" },
      );
      assert.equal(localhostToken.status, 403);
      assert.doesNotMatch(localhostToken.body, /origin/i);
      const httpsOrigin = await send(
        { Origin: `https://127.0.0.1:${port}` },
        { ...baseBody, action_token: token },
      );
      assert.equal(httpsOrigin.status, 403);
      assert.match(httpsOrigin.body, /origin/i);
      assert.equal(db.getToolApproval(approvalId)?.status, "pending");
      const ok = await send(
        { Origin: `http://127.0.0.1:${port}` },
        { ...baseBody, action_token: engine.getUiActionToken() },
      );
      assert.equal(ok.status, 200);
      const payload = JSON.parse(ok.body) as { ok: boolean; approval: { decision: string; id: string } };
      assert.equal(payload.ok, true);
      assert.equal(payload.approval.id, approvalId);
      assert.equal(payload.approval.decision, "allow_once");
      const resolution = await pending;
      assert.equal(resolution.decision, "allow_once");
      assert.equal(resolution.selectedOptionId, "allow-once");
      const conflict = await send(
        { Origin: `http://127.0.0.1:${port}` },
        { swarm_id: swarm.id, approval_id: approvalId, decision: "reject_once", action_token: token },
      );
      assert.equal(conflict.status, 409);
      assert.match(conflict.body, /already resolved/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      engine.shutdown();
      db.close();
    }
  });

  it("hides approval text, action tokens, and takeover commands from model tools", async () => {
    const dataDir = makeTempDir("poly-mcp-redact-");
    const repo = makeTempDir("poly-mcp-repo-");
    await runGit(repo, ["init", "-b", "main"]);
    await runGit(repo, ["config", "user.name", "Poly Test"]);
    await runGit(repo, ["config", "user.email", "poly@example.com"]);
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n", "utf8");
    await runGit(repo, ["add", "-A"]);
    await runGit(repo, ["commit", "-m", "init"]);
    const configPath = path.join(dataDir, "backends.json");
    fs.writeFileSync(configPath, JSON.stringify({
      backends: Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])),
    }));
    const client = new StdioMcpClient(path.resolve("dist/server.mjs"), dataDir, configPath);
    try {
      await client.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      });
      client.notify("notifications/initialized");
      const call = async (name: string, args: Record<string, unknown>) => client.request("tools/call", {
        name,
        arguments: args,
      }) as Promise<{ isError?: boolean; structuredContent?: Record<string, unknown> }>;
      const created = await call("poly_swarm", { action: "create", title: "Redacted", repo_root: repo });
      assert.notEqual(created.isError, true);
      const swarmId = (created.structuredContent?.swarm as { id?: string } | undefined)?.id;
      assert.ok(swarmId);
      assert.equal(JSON.stringify(created.structuredContent).includes("ui_action_token"), false);
      const added = await call("poly_swarm", {
        action: "add",
        swarm_id: swarmId,
        name: "dev",
        backend: "mock",
        role: "author",
        brief: '[MOCK:{"text":"hello","sessionId":"ses-redact"}]',
      });
      assert.notEqual(added.isError, true);
      const status = await call("poly_swarm", { action: "status", swarm_id: swarmId });
      assert.notEqual(status.isError, true);
      const statusJson = JSON.stringify(status.structuredContent);
      assert.equal(statusJson.includes("ui_action_token"), false);
      assert.equal(statusJson.includes("pending_approvals"), false);
      assert.equal(statusJson.includes("takeover"), false);
      assert.equal(Object.hasOwn(status.structuredContent ?? {}, "ui_action_token"), false);
      const workers = status.structuredContent?.workers as Array<{ name?: string; takeover?: unknown }> | undefined;
      assert.equal(workers?.find((worker) => worker.name === "dev")?.takeover, undefined);
      const inspect = await call("poly_worker_inspect", { swarm_id: swarmId, name: "dev", include: "summary" });
      assert.notEqual(inspect.isError, true);
      const inspected = inspect.structuredContent?.worker as { takeover?: unknown; name?: string } | undefined;
      assert.equal(inspected?.name, "dev");
      assert.equal(inspected?.takeover, undefined);
      assert.equal(JSON.stringify(inspect.structuredContent).includes("takeover"), false);
      const app = await call("app_get_dashboard", { swarm_id: swarmId });
      assert.equal(typeof app.structuredContent?.ui_action_token, "string");
      assert.ok(Array.isArray(app.structuredContent?.pending_approvals));
    } finally {
      await client.close();
    }
  });

  it("hides nested workbench fields from model team actions", async () => {
    const dataDir = makeTempDir("poly-mcp-team-redact-");
    const repo = makeTempDir("poly-mcp-team-repo-");
    await runGit(repo, ["init", "-b", "main"]);
    await runGit(repo, ["config", "user.name", "Poly Test"]);
    await runGit(repo, ["config", "user.email", "poly@example.com"]);
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n", "utf8");
    await runGit(repo, ["add", "-A"]);
    await runGit(repo, ["commit", "-m", "init"]);
    const configPath = path.join(dataDir, "backends.json");
    fs.writeFileSync(configPath, JSON.stringify({
      backends: Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])),
    }));
    const client = new StdioMcpClient(path.resolve("dist/server.mjs"), dataDir, configPath);
    try {
      await client.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      });
      client.notify("notifications/initialized");
      const call = async (name: string, args: Record<string, unknown>) => client.request("tools/call", {
        name,
        arguments: args,
      }) as Promise<{ isError?: boolean; structuredContent?: Record<string, unknown> }>;
      const created = await call("poly_swarm", { action: "create", title: "Team redact", repo_root: repo });
      assert.notEqual(created.isError, true);
      const swarmId = (created.structuredContent?.swarm as { id?: string } | undefined)?.id;
      const teamId = (created.structuredContent?.team as { id?: string } | undefined)?.id;
      assert.ok(swarmId);
      assert.ok(teamId);
      const added = await call("poly_swarm", {
        action: "add",
        swarm_id: swarmId,
        name: "dev",
        backend: "mock",
        role: "author",
        brief: '[MOCK:{"text":"hello","sessionId":"ses-team"}]',
      });
      assert.notEqual(added.isError, true);
      const appAttach = await call("app_team_action", { action: "attach", team_id: teamId, swarm_id: swarmId });
      assert.notEqual(appAttach.isError, true);
      const appSnapshot = appAttach.structuredContent?.snapshot as {
        ui_action_token?: unknown;
        pending_approvals?: unknown;
        workers?: Array<{ name?: string; takeover?: unknown }>;
      } | undefined;
      const appWorker = appSnapshot?.workers?.find((worker) => worker.name === "dev");
      assert.equal(typeof appSnapshot?.ui_action_token, "string");
      assert.ok(Array.isArray(appSnapshot?.pending_approvals));
      assert.equal(typeof appWorker?.takeover, "object");
      const leaked = (value: unknown) => {
        const json = JSON.stringify(value);
        return json.includes("ui_action_token") || json.includes("pending_approvals") || json.includes("takeover");
      };
      for (const args of [
        { action: "attach", team_id: teamId, swarm_id: swarmId },
        { action: "reopen", swarm_id: swarmId },
        { action: "new_wave", team_id: teamId, title: "Next wave" },
      ]) {
        const result = await call("poly_swarm", args);
        assert.notEqual(result.isError, true, args.action);
        const snapshot = result.structuredContent?.snapshot as {
          workers?: Array<{ name?: string; takeover?: unknown }>;
        } | undefined;
        assert.ok(snapshot, args.action);
        assert.equal(leaked(result.structuredContent), false, args.action);
        assert.equal(snapshot.workers?.some((worker) => Object.hasOwn(worker, "takeover")), false);
        if (args.action !== "new_wave") {
          assert.equal(snapshot.workers?.some((worker) => worker.name === "dev"), true, args.action);
        }
      }
    } finally {
      await client.close();
    }
  });
});

it("keeps company and custom-agent paths, tokens, and env values out of model-visible tools", async () => {
  const dataDir = makeTempDir("poly-mcp-companies-");
  const config = path.join(dataDir, "backends.json");
  fs.writeFileSync(config, JSON.stringify({}), "utf8");
  const profileDir = path.join(dataDir, "profile-x");
  fs.mkdirSync(profileDir);
  const envFile = path.join(dataDir, "company.env");
  fs.writeFileSync(envFile, "API_KEY=secret-value\n", { mode: 0o600 });
  fs.chmodSync(envFile, 0o600);
  const client = new StdioMcpClient(path.resolve("dist/server.mjs"), dataDir, config);
  try {
    await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "companies-test", version: "1" },
    });
    client.notify("notifications/initialized");
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      await client.request("tools/call", { name, arguments: args }) as {
        isError?: boolean;
        content: { text?: string }[];
        structuredContent?: {
          companies?: Array<Record<string, unknown>>;
          custom_agents?: Array<{
            id: string;
            label: string;
            command_basename: string;
            args_count: number;
            env_keys: string[];
          }>;
          ui_action_token?: unknown;
        };
      };

    const upsert = await call("app_companies", {
      op: "upsert",
      company: {
        id: "mcp-company", backend: "claude-code", name: "MCP Co",
        profile_dir: profileDir, env_file: envFile,
      },
    });
    assert.notEqual(upsert.isError, true, upsert.content[0]?.text);
    const company = upsert.structuredContent?.companies?.[0];
    assert.equal(company?.profile_hint, "profile-x");
    assert.equal(Object.hasOwn(company ?? {}, "profile_dir"), false);
    assert.equal(Object.hasOwn(company ?? {}, "env_file"), false);
    assert.equal(JSON.stringify(upsert).includes(profileDir), false);
    assert.equal(JSON.stringify(upsert).includes("secret-value"), false);

    // Renaming through the app tool must keep the stored isolation paths.
    const renamed = await call("app_companies", {
      op: "update", id: "mcp-company", config: { name: "MCP Co Renamed" },
    });
    assert.notEqual(renamed.isError, true, renamed.content[0]?.text);
    const renamedCompany = renamed.structuredContent?.companies?.[0];
    assert.equal(renamedCompany?.name, "MCP Co Renamed");
    assert.equal(renamedCompany?.has_profile_dir, true);
    assert.equal(renamedCompany?.has_env_file, true);

    const agent = await call("app_custom_agents", {
      op: "upsert",
      agent: {
        id: "custom:secret-agent", label: "Secret Agent",
        command: "/usr/local/bin/secret-agent", args: ["--stdio"], env: { AGENT_KEY: "agent-secret" },
      },
    });
    assert.notEqual(agent.isError, true, agent.content[0]?.text);
    assert.deepEqual(agent.structuredContent?.custom_agents?.[0]?.env_keys, ["AGENT_KEY"]);
    assert.equal(JSON.stringify(agent).includes("agent-secret"), false);

    // A label-only update must not drop the absolute command, args, or env keys.
    const relabeled = await call("app_custom_agents", {
      op: "update", id: "custom:secret-agent", agent: { label: "Renamed Agent" },
    });
    assert.notEqual(relabeled.isError, true, relabeled.content[0]?.text);
    const agentSummary = relabeled.structuredContent?.custom_agents?.[0];
    assert.equal(agentSummary?.label, "Renamed Agent");
    assert.equal(agentSummary?.command_basename, "secret-agent");
    assert.equal(agentSummary?.args_count, 1);
    assert.deepEqual(agentSummary?.env_keys, ["AGENT_KEY"]);
    assert.equal(JSON.stringify(relabeled).includes("agent-secret"), false);
    assert.equal(JSON.stringify(relabeled).includes("/usr/local/bin"), false);

    const listed = await call("poly_swarm", { action: "companies" });
    assert.notEqual(listed.isError, true, listed.content[0]?.text);
    assert.deepEqual(Object.keys(listed.structuredContent?.companies?.[0] ?? {}).sort(), [
      "backend", "default_effort", "default_model", "id", "name", "status",
    ]);
    const modelJson = JSON.stringify(listed);
    assert.equal(modelJson.includes(profileDir), false);
    assert.equal(modelJson.includes("secret-value"), false);
    assert.equal(modelJson.includes("ui_action_token"), false);
    assert.equal(modelJson.includes("pending_approvals"), false);

    const dash = await call("app_get_dashboard", { surface: "global", auto_select: false });
    assert.equal(dash.structuredContent?.companies?.length, 1);
    assert.deepEqual(dash.structuredContent?.custom_agents?.[0]?.env_keys, ["AGENT_KEY"]);
    assert.equal(typeof dash.structuredContent?.ui_action_token, "string");
  } finally {
    await client.close();
  }
});

it("includes staff employee display names in WorkerSummary and MCP receipts while keeping seat aliases", async () => {
  const dataDir = makeTempDir("poly-mcp-staff-display-");
  const repo = makeTempDir("poly-mcp-staff-repo-");
  await runGit(repo, ["init", "-b", "main"]);
  await runGit(repo, ["config", "user.name", "Poly Test"]);
  await runGit(repo, ["config", "user.email", "poly@example.com"]);
  fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n", "utf8");
  await runGit(repo, ["add", "-A"]);
  await runGit(repo, ["commit", "-m", "init"]);
  const fakeCli = path.join(dataDir, "fake-cli");
  fs.writeFileSync(fakeCli, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const configPath = path.join(dataDir, "backends.json");
  fs.writeFileSync(configPath, JSON.stringify({
    backends: {
      ...Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])),
      codex: { enabled: true, command: fakeCli, defaultModel: "gpt-6.2-sol" },
    },
  }));
  const client = new StdioMcpClient(path.resolve("dist/server.mjs"), dataDir, configPath);
  try {
    await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "staff-display-test", version: "1" },
    });
    client.notify("notifications/initialized");
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      await client.request("tools/call", { name, arguments: args }) as {
        isError?: boolean;
        content: { text?: string }[];
        structuredContent?: Record<string, unknown>;
      };

    const upserted = await call("app_staff_roster", {
      op: "upsert",
      member: {
        id: "staff-lin",
        name: "林晓晓",
        title: "全栈开发",
        avatar: "mia",
        backend: "codex",
        role: "author",
        capability: "author",
      },
    });
    assert.notEqual(upserted.isError, true, upserted.content[0]?.text);

    const created = await call("poly_swarm", { action: "create", title: "Staff display test", repo_root: repo });
    assert.notEqual(created.isError, true, created.content[0]?.text);
    const swarmId = (created.structuredContent?.swarm as { id?: string } | undefined)?.id;
    assert.ok(swarmId);

    const dispatched = await call("poly_swarm_dispatch", {
      swarm_id: swarmId,
      workers: [
        {
          name: "coder",
          staff_id: "staff-lin",
          role: "author",
          brief: "Implement feature",
        },
      ],
    });
    assert.notEqual(dispatched.isError, true, dispatched.content[0]?.text);
    assert.match(dispatched.content[0]?.text ?? "", /林晓晓 \(@coder\)/);
    assert.deepEqual(dispatched.structuredContent?.dispatched_workers, ["coder"]);

    const status = await call("poly_swarm", { action: "status", swarm_id: swarmId });
    assert.notEqual(status.isError, true, status.content[0]?.text);
    assert.match(status.content[0]?.text ?? "", /林晓晓 \(@coder\)/);
    const workers = status.structuredContent?.workers as Array<{
      name?: string;
      staff_id?: string | null;
      display_name?: string | null;
      staff_avatar?: string | null;
    }> | undefined;
    const coder = workers?.find((w) => w.name === "coder");
    assert.equal(coder?.staff_id, "staff-lin");
    assert.equal(coder?.display_name, "林晓晓");
    assert.equal(coder?.staff_avatar, "mia");

    const recap = await call("poly_swarm_recap", { swarm_id: swarmId });
    assert.notEqual(recap.isError, true, recap.content[0]?.text);
    assert.match(recap.content[0]?.text ?? "", /林晓晓 \(@coder\)/);
  } finally {
    await client.close();
  }
});

it("maps legacy dispatch lookups into bounded worker_inputs while retaining their workspace provenance", async () => {
  const dataDir = makeTempDir("poly-mcp-workspace-lookups-");
  const repo = makeTempDir("poly-mcp-workspace-lookups-repo-");
  await runGit(repo, ["init", "-b", "main"]);
  await runGit(repo, ["config", "user.name", "Poly Test"]);
  await runGit(repo, ["config", "user.email", "poly@example.com"]);
  fs.writeFileSync(path.join(repo, "base.ts"), "export const base = true;\\n");
  await runGit(repo, ["add", "base.ts"]);
  await runGit(repo, ["commit", "-m", "init"]);
  const src = path.join(repo, "src");
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, "reader.ts"), "class LegacySymbol {}\nclass InputSymbol {}\n");
  const db = new PolySwarmDB(dataDir);
  const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(path.join(dataDir, "backends.json")) });
  const server = createPolySwarmMcpServer(engine, undefined, false);
  const dispatch = (server as unknown as {
    _registeredTools: Record<string, { handler: (args: Record<string, unknown>, extra: unknown) => Promise<{
      isError?: boolean; content: Array<{ text?: string }>; structuredContent?: Record<string, unknown>;
    }> }>;
  })._registeredTools.poly_swarm_dispatch!;
  try {
    const result = await dispatch.handler({
      title: "Workspace lookup alias",
      repo_root: repo,
      workers: [{
        name: "reader", role: "researcher", backend: "mock", workspace_mode: "inherit", brief: "Locate both.",
        lookups: [{ directory: "src", symbol: "LegacySymbol" }],
        inputs: { workspace_lookups: [{ directory: "src", symbol: "InputSymbol" }] },
      }],
    }, { _meta: { workspacePath: repo } });
    assert.notEqual(result.isError, true, result.content[0]?.text);
    const swarmId = (result.structuredContent?.swarm as { id?: string } | undefined)?.id;
    assert.ok(swarmId);
    const reader = db.getWorker(swarmId, "reader");
    assert.ok(reader);
    const inputs = db.getAppKv<{ workspaceLookupResults?: string }>(`worker-inputs:${reader.id}`);
    assert.ok(inputs?.workspaceLookupResults?.includes('LegacySymbol in src: "src/reader.ts":1'));
    assert.ok(inputs?.workspaceLookupResults?.includes('InputSymbol in src: "src/reader.ts":2'));
    assert.ok(!inputs?.workspaceLookupResults?.includes("class LegacySymbol"));
  } finally {
    engine.shutdown();
    const active = (engine as unknown as { activeTurnPromises: Map<string, Promise<unknown>> }).activeTurnPromises;
    await Promise.allSettled([...active.values()]);
    db.close();
  }
});

it("enforces poly_swarm_schedule pre-fallback validation, pre-branch idempotency, and dual-mode inline receipts", async () => {
  const dataDir = makeTempDir("poly-mcp-schedule-dual-");
  const repo = fs.realpathSync(makeTempDir("poly-mcp-schedule-repo-"));
  await runGit(repo, ["init", "-b", "main"]);
  await runGit(repo, ["config", "user.name", "Poly Test"]);
  await runGit(repo, ["config", "user.email", "poly@example.com"]);
  fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n", "utf8");
  await runGit(repo, ["add", "-A"]);
  await runGit(repo, ["commit", "-m", "init"]);

  const db = new PolySwarmDB(dataDir);
  const cfgPath = path.join(dataDir, "backends.json");
  const testBinary = makeTestCliBinary(dataDir);
  const calibration = createCommitCalibrationExecutor();
  fs.writeFileSync(cfgPath, JSON.stringify({
    backends: {
      ...Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])),
      codex: { enabled: true, command: testBinary },
      grok: { enabled: true, command: testBinary },
    },
  }));
  const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(cfgPath) });
  // Install fake codex + grok adapters and seed roster.
  const registry = (engine as unknown as { registry: { adapters: Map<string, unknown> } }).registry;
  const makeFakeAdapter = (id: "codex" | "grok") => ({
    id,
    capabilities: {
      supportsAcp: false,
      cliSupportsAcp: false,
      activeProtocol: "headless_cli",
      supportsHeadless: true,
      supportsResume: true,
      supportsExactUsage: true,
      supportsStrictReadonly: true,
      defaultBinaryCandidates: ["fake-cli"],
      versionArgs: ["--version"],
    },
    buildCommand: () => ({ args: [] }),
    checkHealth: async () => ({
      backend: id, installed: 1, binary_path: testBinary, version: "1.0",
      supports_acp: 0, cli_supports_acp: 0, active_protocol: "headless_cli",
      supports_headless: 1, supports_resume: 1, supports_exact_usage: 1,
      supports_strict_readonly: 1, last_checked_at: Date.now(),
    }),
    runTurn: async (input: AdapterRunInput) => {
      const isProbe = id === "codex" && /poly-swarm-capability-[0-9a-f]{24}\.txt/.test(input.prompt);
      return {
        ok: true, outputText: isProbe ? await calibration.execute(input) : "[update] ok",
        sessionId: isProbe ? calibration.sessionId : `s-${id}`, actualModel: `${id}-m`,
        errorKind: "none", usage: { accuracy: "exact", input_tokens: 1, output_tokens: 1, total_tokens: 2, cost_usd: null },
        durationMs: 5, toolCallsCount: isProbe ? 2 : 0, exitCode: 0,
      };
    },
  });
  registry.adapters.set("codex", makeFakeAdapter("codex"));
  registry.adapters.set("grok", makeFakeAdapter("grok"));
  db.upsertCompany({ id: "cmp-codex", backend: "codex", name: "Codex" });
  db.upsertCompany({ id: "cmp-grok", backend: "grok", name: "Grok" });
  db.setAppKv("staff_roster", [
    { id: "w1", name: "Writer", role: "author", backend: "codex", model: "gpt-6.2-sol", company_id: "cmp-codex" },
    { id: "v1", name: "Reviewer", role: "verifier", backend: "grok", model: "grok-4.7", company_id: "cmp-grok" },
  ]);

  const server = createPolySwarmMcpServer(engine, (id) => `http://127.0.0.1:4100/?swarm_id=${id ?? ""}`, false);
  const toolsMap = (server as unknown as {
    _registeredTools: Record<string, { handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ isError?: boolean; content: Array<{ text?: string }>; structuredContent?: Record<string, unknown> }> }>;
  })._registeredTools;
  const scheduleTool = toolsMap.poly_swarm_schedule!;
  const callSchedule = (args: Record<string, unknown>, metaExtra?: Record<string, unknown>) =>
    scheduleTool.handler(
      {
        ...args,
        schedule: STAFF_SCHEDULE_SCHEMA.parse(args.schedule),
      },
      metaExtra ?? { _meta: { workspacePath: repo, conversationId: "host-chat-1" } },
    );

  try {
    // 1. Pre-fallback validation for template='reviewed_change' (must reject even when host _meta provides workspacePath).
    const existingSwarm = await engine.createSwarm({ title: "Existing", repo_root: repo });
    assert.equal((await callSchedule({
      swarm_id: existingSwarm.id,
      title: "Bad",
      repo_root: repo,
      schedule: { task: "write", brief: "Fix", request_id: "bad-1", template: "reviewed_change", acceptance: ["a"] },
    })).isError, true);
    assert.equal((await callSchedule({
      swarm_id: "   ",
      title: "Bad blank swarm_id",
      repo_root: repo,
      schedule: { task: "write", brief: "Fix", request_id: "bad-1b", template: "reviewed_change", acceptance: ["a"] },
    })).isError, true);
    assert.equal((await callSchedule({
      team_id: existingSwarm.team_id,
      title: "Bad",
      repo_root: repo,
      schedule: { task: "write", brief: "Fix", request_id: "bad-2", template: "reviewed_change", acceptance: ["a"] },
    })).isError, true);
    assert.equal((await callSchedule({
      team_id: "   ",
      title: "Bad blank team_id",
      repo_root: repo,
      schedule: { task: "write", brief: "Fix", request_id: "bad-2b", template: "reviewed_change", acceptance: ["a"] },
    })).isError, true);
    assert.equal((await callSchedule({
      repo_root: repo,
      schedule: { task: "write", brief: "Fix", request_id: "bad-3", template: "reviewed_change", acceptance: ["a"] },
    })).isError, true);
    assert.equal((await callSchedule({
      title: "Missing repo",
      schedule: { task: "write", brief: "Fix", request_id: "bad-4", template: "reviewed_change", acceptance: ["a"] },
    })).isError, true);
    assert.equal((await callSchedule({
      title: "Relative repo",
      repo_root: "./relative-dir",
      schedule: { task: "write", brief: "Fix", request_id: "bad-5", template: "reviewed_change", acceptance: ["a"] },
    })).isError, true);

    // 2. Preview dual-mode receipt.
    const previewRes = await callSchedule({
      title: "Preview Wave",
      repo_root: repo,
      schedule: { task: "write", brief: "Fix", preview: true, template: "reviewed_change", acceptance: ["Pass tests"] },
    });
    assert.notEqual(previewRes.isError, true);
    assert.equal(previewRes.structuredContent?.inline_mode, "schedule");
    assert.equal(previewRes.structuredContent?.no_hydrate, true);
    assert.equal(previewRes.structuredContent?.status, "preview");
    assert.equal(previewRes.structuredContent?.template, "reviewed_change");
    assert.deepEqual(previewRes.structuredContent?.acceptance, ["Pass tests"]);

    // 3. Preparing static receipt (no_hydrate: true).
    const prepKey = staffScheduleKey(repo, "prep-req-1");
    db.setAppKv<StaffScheduleReceipt>(prepKey, {
      status: "preparing",
      fingerprint: staffScheduleFingerprint({ task: "write", strategy: "auto", risk: "normal", brief: "Preparing task", template: "reviewed_change", acceptance: ["Done"] }),
      swarm_id: null,
      plan: { strategy: "auto", effective_strategy: "balanced", risk: "normal", task: "write", primary: null, reviewer: null, reasons: [], excluded: [] },
      workers: [],
      owner_instance_id: engine.instanceId,
      conversation_id: "host-chat-1",
      request_title: "Preparing Wave",
      template: "reviewed_change",
      acceptance: ["Done"],
    });
    const prepRes = await callSchedule({
      title: "Preparing Wave",
      repo_root: repo,
      schedule: { task: "write", brief: "Preparing task", request_id: "prep-req-1", template: "reviewed_change", acceptance: ["Done"] },
    });
    assert.notEqual(prepRes.isError, true);
    assert.equal(prepRes.structuredContent?.inline_mode, "schedule");
    assert.equal(prepRes.structuredContent?.no_hydrate, true);
    assert.equal(prepRes.structuredContent?.status, "preparing");

    // 4. Dispatched dual-mode receipt + pre-branch-check request_id idempotency across branch switch.
    await qualifyTestAuthorCommit(engine, { swarmId: existingSwarm.id, staffId: "w1", workspaceMode: "branch" });
    const dispatchArgs = {
      title: "Template Wave",
      repo_root: repo,
      schedule: { task: "write", brief: "Implement feature", request_id: "disp-req-1", template: "reviewed_change", acceptance: ["Typecheck passes"] },
    };
    const dispRes = await callSchedule(dispatchArgs);
    assert.notEqual(dispRes.isError, true, dispRes.content[0]?.text);
    const dispSc = dispRes.structuredContent as {
      inline_mode?: string;
      no_hydrate?: boolean;
      status?: string;
      swarm_id?: string;
      workers?: unknown[];
      template?: string;
      acceptance?: string[];
      snapshot?: DashboardSnapshot;
    };
    assert.equal(dispSc.inline_mode, "schedule");
    assert.equal(dispSc.no_hydrate, false);
    assert.equal(dispSc.status, "dispatched");
    assert.ok(dispSc.swarm_id);
    assert.equal(dispSc.workers?.every((w) => typeof w === "string"), true);
    assert.equal(dispSc.snapshot?.swarm?.id, dispSc.swarm_id);
    assert.equal(dispSc.snapshot?.workers.every((w) => typeof w === "object" && w !== null), true);
    assert.equal(dispSc.snapshot?.team_task?.template, "reviewed_change");

    // Switch repo branch (or detach HEAD) and retry same request_id -> must still return original dispatched wave cleanly.
    await runGit(repo, ["checkout", "-b", "other-branch"]);
    const retryAfterSwitch = await callSchedule(dispatchArgs);
    assert.notEqual(retryAfterSwitch.isError, true, retryAfterSwitch.content[0]?.text);
    assert.equal(retryAfterSwitch.structuredContent?.swarm_id, dispSc.swarm_id);
    // Conflicting acceptance on same request_id -> rejected.
    const conflictRetry = await callSchedule({
      ...dispatchArgs,
      schedule: { ...dispatchArgs.schedule, acceptance: ["Different acceptance"] },
    });
    assert.equal(conflictRetry.isError, true);

    // 4b. Schedule receipt snapshots must redact worker latest_event text/tool_call content and titles.
    const dispAuthorName = dispSc.workers?.[0] as string;
    const toolTurn = db.createTurn({
      swarm_id: dispSc.swarm_id!,
      worker_name: dispAuthorName,
      backend: "codex",
      trigger_seq: 1,
      mode: "write",
      prompt_preview: "secret",
    });
    db.completeTurn(toolTurn.id, {
      status: "failed",
      error_kind: "connection_error",
      error_message: "RAW_STDERR_TURN_SECRET",
      output_text: "",
      duration_ms: 10,
      tool_calls_count: 0,
    });
    db.updateWorkerState(dispSc.swarm_id!, dispAuthorName, "error", "RAW_STDERR_WORKER_SECRET");
    db.insertEvent({
      swarm_id: dispSc.swarm_id!,
      worker_name: dispAuthorName,
      turn_id: toolTurn.id,
      seq_in_turn: 1,
      kind: "tool_call",
      title: "SECRET_TITLE_TOKEN",
      content: "TOP_SECRET_CREDENTIAL_STRING",
    });
    const unredactedModelSnap = await engine.getModelSnapshot(dispSc.swarm_id!, {
      surface: "inline",
      bind: false,
    });
    assert.equal(
      unredactedModelSnap.workers.find((w) => w.name === dispAuthorName)?.latest_event?.content,
      "",
    );
    const redactedScheduleRes = await callSchedule(dispatchArgs);
    assert.notEqual(redactedScheduleRes.isError, true);
    const serializedReceipt = JSON.stringify(redactedScheduleRes);
    assert.equal(serializedReceipt.includes("TOP_SECRET_CREDENTIAL_STRING"), false);
    assert.equal(serializedReceipt.includes("SECRET_TITLE_TOKEN"), false);
    assert.equal(serializedReceipt.includes("RAW_STDERR_TURN_SECRET"), false);
    assert.equal(serializedReceipt.includes("RAW_STDERR_WORKER_SECRET"), false);
    const redactedAuthor = (redactedScheduleRes.structuredContent?.snapshot as DashboardSnapshot | undefined)?.workers.find(
      (w) => w.name === dispAuthorName,
    );
    assert.equal(redactedAuthor?.latest_event?.content, "");
    assert.equal(redactedAuthor?.latest_event?.title, "");
    assert.equal(redactedAuthor?.last_error, null);
    assert.equal(redactedAuthor?.latest_turn?.error_kind, "connection_error");
    assert.equal(redactedAuthor?.latest_turn?.error_message, null);

    // 5. Snapshot fetch failure after successful dispatch must NOT turn dispatched into an error.
    const origGetModelSnapshot = engine.getModelSnapshot.bind(engine);
    engine.getModelSnapshot = async () => {
      throw new Error("transient snapshot failure");
    };
    const resilientRes = await callSchedule(dispatchArgs);
    engine.getModelSnapshot = origGetModelSnapshot;
    assert.notEqual(resilientRes.isError, true);
    assert.equal(resilientRes.structuredContent?.status, "dispatched");
    assert.equal(resilientRes.structuredContent?.swarm_id, dispSc.swarm_id);

    // 6. Failed dual-mode receipt (no_hydrate: true, isError: true).
    db.setCompanyCooldown("cmp-grok", Date.now() + 60_000);
    const failedRes = await callSchedule({
      title: "Blocked Wave",
      repo_root: repo,
      schedule: { task: "write", brief: "Blocked", request_id: "fail-req-1", template: "reviewed_change", acceptance: ["Done"] },
    });
    assert.equal(failedRes.isError, true);
    assert.equal(failedRes.structuredContent?.inline_mode, "schedule");
    assert.equal(failedRes.structuredContent?.no_hydrate, true);
    assert.equal(failedRes.structuredContent?.status, "failed");
  } finally {
    await server.close();
    engine.shutdown();
    db.close();
  }
});

it("scopes app_team_flow and app_update_dispatch_policy snapshots by repo_root and swarm_id", async () => {
  const dataDir = makeTempDir("poly-mcp-team-flow-scope-");
  const repo = makeTempDir("poly-mcp-team-flow-repo-");
  await runGit(repo, ["init", "-b", "main"]);
  await runGit(repo, ["config", "user.name", "Poly Test"]);
  await runGit(repo, ["config", "user.email", "poly@example.com"]);
  fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n", "utf8");
  await runGit(repo, ["add", "-A"]);
  await runGit(repo, ["commit", "-m", "init"]);

  const db = new PolySwarmDB(dataDir);
  const cfgPath = path.join(dataDir, "backends.json");
  fs.writeFileSync(cfgPath, JSON.stringify({}));
  const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(cfgPath) });
  db.setAppKv("staff_roster", [
    { id: "w1", name: "Writer", role: "author", identity_id: "impl", backend: "codex", model: "gpt-6.2-sol", capability: "author" },
    { id: "v1", name: "ScopedSeat", role: "worker", identity_id: "verifier", backend: "grok", model: "grok-4.7", capability: "verifier" },
  ]);
  const server = createPolySwarmMcpServer(engine, (id) => `http://127.0.0.1:4100/?swarm_id=${id ?? ""}`, false);
  const toolsMap = (server as unknown as {
    _registeredTools: Record<string, { handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ isError?: boolean; structuredContent?: Record<string, unknown> }> }>;
  })._registeredTools;
  const callTool = (name: string, args: Record<string, unknown>) => toolsMap[name]!.handler(args, {});

  try {
    const swarm = await engine.createSwarm({ title: "MCP scoped", repo_root: repo, base_branch: "main" });

    // Global baseline passes.
    const globalPreview = await callTool("app_team_flow", { op: "preview", mode: "balanced" });
    assert.equal(globalPreview.structuredContent?.gate_ok, true);

    // Project override via app_update_dispatch_policy (without swarm_id) returns scoped snapshot & team_flow.
    const projPolicyRes = await callTool("app_update_dispatch_policy", {
      scope: "project",
      repo_root: repo,
      surface: "global",
      patch: { identities: { verifier: { base_role: "researcher" } } },
    });
    assert.notEqual(projPolicyRes.isError, true);
    const projSnap = projPolicyRes.structuredContent?.snapshot as DashboardSnapshot | undefined;
    assert.equal(projSnap?.dispatch_policy?.identities.verifier?.base_role, "researcher");
    assert.deepEqual(projSnap?.team_flow?.modes.balanced.review_slots, []);

    // Scoped app_team_flow preview reflects project override, then session reverse override restores verifier.
    const projPreview = await callTool("app_team_flow", { op: "preview", mode: "balanced", repo_root: repo });
    assert.equal(projPreview.structuredContent?.gate_ok, false);

    await engine.updateDispatchPolicy({
      scope: "session",
      swarm_id: swarm.id,
      patch: { identities: { verifier: { base_role: "verifier" } } },
    });
    const sessPreview = await callTool("app_team_flow", { op: "preview", mode: "balanced", swarm_id: swarm.id });
    assert.equal(sessPreview.structuredContent?.gate_ok, true);
  } finally {
    await server.close();
    engine.shutdown();
    db.close();
  }
});

it("wires multi-seat development plans through model MCP, app MCP, and the protected HTTP endpoint", async () => {
  const dataDir = makeTempDir("poly-mcp-development-plan-");
  const cfgPath = path.join(dataDir, "backends.json");
  fs.writeFileSync(cfgPath, JSON.stringify({}));
  const db = new PolySwarmDB(dataDir);
  const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(cfgPath) });
  const server = startDashboardHttpServer(engine, 0);
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const mcp = createPolySwarmMcpServer(engine, (id) => `http://127.0.0.1:${port}/codex?swarm_id=${id ?? ""}`, true);
  const registered = (mcp as unknown as {
    _registeredTools: Record<string, {
      handler: (args: Record<string, unknown>, extra: unknown) => Promise<{
        isError?: boolean;
        content: Array<{ text?: string }>;
        structuredContent?: Record<string, unknown>;
      }>;
    }>;
  })._registeredTools;

  try {
    assert.ok(registered.poly_development_plan);
    assert.ok(registered.app_development_plan);
    const status = await registered.poly_development_plan!.handler(
      { op: "status", conversation_id: "chat-dev-plan" },
      { _meta: { conversationId: "chat-dev-plan" } },
    );
    assert.equal(status.isError, undefined, status.content[0]?.text);
    assert.equal(status.structuredContent?.state, "idle");

    const crossChat = await registered.app_development_plan!.handler(
      { op: "status", conversation_id: "another-chat" },
      { _meta: { conversationId: "chat-dev-plan" } },
    );
    assert.equal(crossChat.isError, true);
    assert.match(crossChat.content[0]?.text ?? "", /different conversation/i);

    const origin = `http://127.0.0.1:${port}`;
    const read = await fetch(`${origin}/api/development-plan`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ op: "status", conversation_id: "chat-dev-plan" }),
    });
    assert.equal(read.status, 200);
    assert.equal((await read.json() as { state: string }).state, "idle");

    const mutation = {
      op: "confirm", conversation_id: "chat-dev-plan", run_id: "missing",
      expected_sha: "a".repeat(40),
    };
    const deniedInChat = await registered.poly_development_plan!.handler(
      mutation, { _meta: { conversationId: "chat-dev-plan" } },
    );
    assert.equal(deniedInChat.isError, true);
    assert.match(deniedInChat.content[0]?.text ?? "", /工作台/);
    const retryWrite = { op: "advance", run_id: "missing", task_id: "first", inspected_trigger: 42, expected_attempt: 0 };
    const host = { _meta: { conversationId: "chat-dev-plan" } };
    const fromChat = await registered.poly_development_plan!.handler({ ...retryWrite, action_token: engine.getUiActionToken() }, host);
    assert.equal(fromChat.isError, true);
    assert.match(fromChat.content[0]?.text ?? "", /写入结果未知.*工作台/);
    const noToken = await registered.app_development_plan!.handler(retryWrite, host);
    assert.equal(noToken.isError, true);
    assert.match(noToken.content[0]?.text ?? "", /Forbidden action token/);
    const appConfirm = (action_token?: string) => registered.app_development_plan!.handler(
      { ...mutation, ...(action_token ? { action_token } : {}) }, { _meta: { conversationId: "chat-dev-plan" } },
    );
    assert.match((await appConfirm()).content[0]?.text ?? "", /Forbidden action token/);
    assert.match((await appConfirm("0".repeat(48))).content[0]?.text ?? "", /Forbidden action token/);
    const appSnapshot = await registered.app_get_dashboard!.handler(
      { conversation_id: "chat-dev-plan", surface: "workbench" }, { _meta: { conversationId: "chat-dev-plan" } },
    );
    assert.equal(appSnapshot.structuredContent?.ui_action_token, engine.getUiActionToken());
    const acceptedByGate = await appConfirm(engine.getUiActionToken());
    assert.equal(acceptedByGate.isError, true, "a valid token still cannot confirm a missing plan");
    assert.doesNotMatch(acceptedByGate.content[0]?.text ?? "", /Forbidden action token/);
    const denied = await fetch(`${origin}/api/development-plan`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(mutation),
    });
    assert.equal(denied.status, 403);
    assert.match(await denied.text(), /action token/i);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    engine.shutdown();
    db.close();
  }
});

it("enforces and recovers repeat-repair gate across Antigravity MCP, Codex MCP, and workbench HTTP /api/board", async () => {
  const dataDir = makeTempDir("poly-mcp-repeat-gate-");
  const repo = makeTempDir("poly-mcp-repeat-repo-");
  await runGit(repo, ["init", "-b", "main"]);
  await runGit(repo, ["config", "user.name", "Poly Test"]);
  await runGit(repo, ["config", "user.email", "poly@example.com"]);
  fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n", "utf8");
  await runGit(repo, ["add", "-A"]);
  await runGit(repo, ["commit", "-m", "init"]);

  const cfgPath = path.join(dataDir, "backends.json");
  fs.writeFileSync(cfgPath, JSON.stringify({}));
  const db = new PolySwarmDB(dataDir);
  const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(cfgPath) });
  const registry = (engine as unknown as {
    registry: { adapters: Map<string, unknown> };
  }).registry;
  const authorCalls: Array<{ prompt: string }> = [];
  const helperCalls: Array<{ prompt: string }> = [];
  const makeFake = (id: "codex" | "cursor" | "claude-code", onTurn: (prompt: string) => Promise<string>) => ({
    id,
    capabilities: {
      supportsAcp: false, cliSupportsAcp: false, activeProtocol: "headless_cli",
      supportsHeadless: true, supportsResume: true, supportsExactUsage: true,
      supportsStrictReadonly: true, defaultBinaryCandidates: ["fake"], versionArgs: ["--version"],
    },
    buildCommand: () => ({ args: [] }),
    checkHealth: async () => ({
      backend: id, installed: 1, binary_path: "/bin/fake", version: "1.0",
      supports_acp: 0, cli_supports_acp: 0, active_protocol: "headless_cli",
      supports_headless: 1, supports_resume: 1, supports_exact_usage: 1,
      supports_strict_readonly: 1, installed_version: "1.0", last_checked_at: Date.now(), detail: "ok",
    }),
    runTurn: async (input: { prompt: string; model?: string }) => ({
      ok: true,
      outputText: await onTurn(input.prompt),
      sessionId: `sess-${id}`,
      actualModel: input.model ?? id,
      errorKind: "none",
      usage: { accuracy: "exact", input_tokens: 10, output_tokens: 10, total_tokens: 20, cost_usd: null },
      durationMs: 5,
      toolCallsCount: 1,
      exitCode: 0,
    }),
  });
  let reviewCalls = 0;
  let reviewFinding: string | null = "MCP-REPEAT-01";
  registry.adapters.set("codex", makeFake("codex", async (prompt) => {
    authorCalls.push({ prompt });
    return "[update] working";
  }));
  registry.adapters.set("claude-code", makeFake("claude-code", async (prompt) => {
    helperCalls.push({ prompt });
    return "[update] helper ok";
  }));
  registry.adapters.set("cursor", makeFake("cursor", async (prompt) => {
    reviewCalls += 1;
    const sha = prompt.match(/Review the submitted Git object: ([a-f0-9]{40,64})\./i)?.[1] ?? "";
    return reviewFinding ? `[review_fail] commit: ${sha}\nFinding-ID: ${reviewFinding}` : `[review_fail] commit: ${sha}\nNo stable finding id.`;
  }));

  const server = startDashboardHttpServer(engine, 0);
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  const agyMcp = createPolySwarmMcpServer(engine, (id) => `${origin}/?swarm_id=${id ?? ""}`, false);
  const codexMcp = createPolySwarmMcpServer(engine, (id) => `${origin}/codex?swarm_id=${id ?? ""}`, true);
  type RegisteredTools = Record<string, {
    inputSchema?: { parse: (val: unknown) => Record<string, unknown> };
    handler: (args: Record<string, unknown>, extra: unknown) => Promise<{
      isError?: boolean;
      content: Array<{ text?: string }>;
      structuredContent?: Record<string, unknown>;
    }>;
  }>;
  const agyTools = (agyMcp as unknown as { _registeredTools: RegisteredTools })._registeredTools;
  const codexTools = (codexMcp as unknown as { _registeredTools: RegisteredTools })._registeredTools;
  const callTool = async (tools: RegisteredTools, name: string, args: Record<string, unknown>) => {
    const tool = tools[name]!;
    const parsed = tool.inputSchema ? tool.inputSchema.parse(args) : args;
    return tool.handler(parsed, {});
  };

  try {
    const swarm = await engine.createSwarm({ title: "Dual Host Repeat Gate", repo_root: repo, base_branch: "main" });
    const { worker: author } = await engine.addWorker({
      swarm_id: swarm.id, name: "dev", backend: "codex", model: "gpt-5",
      role: "author", workspace_mode: "share", brief: "Implement fix.",
    });
    while (authorCalls.length < 1 || db.getWorker(swarm.id, "dev")?.state !== "waiting") {
      await new Promise((r) => setTimeout(r, 20));
    }
    await engine.addWorker({
      swarm_id: swarm.id, name: "rev", backend: "cursor", model: "gemini-2.5-pro",
      role: "verifier", review_of: "dev", brief: "Review.",
    });
    await engine.addWorker({
      swarm_id: swarm.id, name: "helper", backend: "claude-code", model: "claude-sonnet-4",
      role: "researcher", brief: "Stand by.",
    });
    while (helperCalls.length < 1 || db.getWorker(swarm.id, "helper")?.state !== "waiting") {
      await new Promise((r) => setTimeout(r, 20));
    }

    const commitAuthor = async (file: string, content: string, msg: string) => {
      fs.writeFileSync(path.join(author.workspace_path, file), content, "utf8");
      await runGit(author.workspace_path, ["add", "-A"]);
      await runGit(author.workspace_path, ["commit", "-m", msg]);
      return (await runGit(author.workspace_path, ["rev-parse", "HEAD"])).stdout.trim().toLowerCase();
    };

    const c1 = await commitAuthor("mcp.ts", "export const r = 1;\n", "c1");
    await engine.postMessage({ swarm_id: swarm.id, sender: "dev", tag: "done", text: `[done] ${c1}` });
    while (
      reviewCalls < 1 ||
      db.getOpenDeliverable(author.id)?.state !== "changes_requested" ||
      authorCalls.length < 2 ||
      db.getWorker(swarm.id, "dev")?.state !== "waiting" ||
      db.getPendingDispatch(swarm.id, "dev") ||
      db.getWorker(swarm.id, "rev")?.state !== "waiting" ||
      db.getPendingDispatch(swarm.id, "rev")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const c2 = await commitAuthor("mcp.ts", "export const r = 2;\n", "c2");
    await engine.postMessage({ swarm_id: swarm.id, sender: "dev", tag: "done", text: `[done] ${c2}` });
    while (
      reviewCalls < 2 ||
      !db.listBlackboardMessages(swarm.id).some((m) => m.tag === "stall") ||
      db.getWorker(swarm.id, "rev")?.state !== "waiting" ||
      db.getPendingDispatch(swarm.id, "rev")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    let snap = await engine.getModelSnapshot(swarm.id);
    while (snap.workers.find((w) => w.name === "dev")?.repeat_repair_gate?.stall_seq == null) {
      await new Promise((r) => setTimeout(r, 20));
      snap = await engine.getModelSnapshot(swarm.id);
    }
    const callsAfterGate = authorCalls.length;
    assert.equal(callsAfterGate, 2);

    // Status exposes repeat_gate on both hosts.
    const statusRes = await callTool(codexTools, "poly_swarm", { action: "status", swarm_id: swarm.id });
    assert.match(statusRes.content[0]?.text ?? "", /repeat_gate=paused\(/);

    const gate = snap.workers.find((w) => w.name === "dev")?.repeat_repair_gate;
    assert.equal(gate?.status, "paused");
    assert.equal(gate?.source_oid, c2);
    const verdictSeq = gate!.verdict_seq;

    // 1. Ordinary brief via Antigravity MCP is blocked from waking; message persists.
    const ordinaryMcp = await callTool(agyTools, "poly_board_post", {
      swarm_id: swarm.id,
      text: {
        recipient: "dev",
        objective: "Try fixing again.",
        deliverable: "Clean commit.",
      },
    });
    assert.notEqual(ordinaryMcp.isError, true);
    assert.deepEqual(ordinaryMcp.structuredContent?.woken, []);
    assert.equal(authorCalls.length, callsAfterGate);

    // 2. Incomplete repair brief via workbench HTTP /api/board is persisted and blocked from waking.
    const incompleteHttp = await fetch(`${origin}/api/board`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "X-Poly-Swarm-Action-Token": engine.getUiActionToken() },
      body: JSON.stringify({
        swarm_id: swarm.id,
        text: "incomplete recovery",
        repair_recovery: {
          recipient: "dev",
          target_sha: c2,
          verdict_seq: verdictSeq,
          finding_id: "MCP-REPEAT-01",
        },
      }),
    });
    assert.equal(incompleteHttp.status, 200);
    const incompleteBody = await incompleteHttp.json() as { woken: string[]; repair_dispatch?: Array<{ status: string; reason: string }> };
    assert.deepEqual(incompleteBody.woken, []);
    assert.equal(incompleteBody.repair_dispatch?.[0]?.status, "blocked");
    assert.equal(authorCalls.length, callsAfterGate);

    // 3. Complete bound repair brief via Codex MCP wakes author ONCE; workbench app_board_post duplicate cannot wake again.
    const boundCodex = await callTool(codexTools, "poly_board_post", {
      swarm_id: swarm.id,
      text: {
        recipient: "dev",
        target_sha: c2,
        verdict_seq: verdictSeq,
        finding_id: "MCP-REPEAT-01",
        violated_rule: "Preserve MCP boundary contract.",
        blocked_counterexample: "Ordinary brief wakes gated author.",
        preserved_positive_case: "First rejection and peer wake remain unchanged.",
        reverification: "Run MCP regression suite and resubmit clean commit.",
      },
    });
    assert.notEqual(boundCodex.isError, true);
    assert.deepEqual(boundCodex.structuredContent?.woken, ["dev"]);
    while (
      authorCalls.length < callsAfterGate + 1 ||
      db.getWorker(swarm.id, "dev")?.state !== "waiting" ||
      db.getPendingDispatch(swarm.id, "dev")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const codexDeliveredPrompt = authorCalls[authorCalls.length - 1]!.prompt;
    assert.ok(codexDeliveredPrompt.includes(c2));
    assert.ok(codexDeliveredPrompt.includes(`#${verdictSeq}`));
    assert.ok(codexDeliveredPrompt.includes("MCP-REPEAT-01"));
    assert.ok(codexDeliveredPrompt.includes("Preserve MCP boundary contract."));
    assert.ok(codexDeliveredPrompt.includes("Ordinary brief wakes gated author."));
    assert.ok(codexDeliveredPrompt.includes("First rejection and peer wake remain unchanged."));
    assert.ok(codexDeliveredPrompt.includes("Run MCP regression suite and resubmit clean commit."));

    const replayApp = await callTool(agyTools, "app_board_post", {
      swarm_id: swarm.id,
      text: "",
      repair_recovery: {
        recipient: "dev",
        target_sha: c2,
        verdict_seq: verdictSeq,
        finding_id: "MCP-REPEAT-01",
        violated_rule: "Preserve MCP boundary contract.",
        blocked_counterexample: "Ordinary brief wakes gated author.",
        preserved_positive_case: "First rejection and peer wake remain unchanged.",
        reverification: "Run MCP regression suite and resubmit clean commit.",
      },
    });
    assert.notEqual(replayApp.isError, true);
    assert.deepEqual(replayApp.structuredContent?.woken, []);
    assert.equal(authorCalls.length, callsAfterGate + 1);

    // 4. On c3: test structured conflict rejection, plain-text conflicts, and non-empty plain text without @ via HTTP /api/board!
    const c3 = await commitAuthor("mcp.ts", "export const r = 3;\n", "c3");
    await engine.postMessage({ swarm_id: swarm.id, sender: "dev", tag: "done", text: `[done] ${c3}` });
    while (
      reviewCalls < 3 ||
      db.getWorker(swarm.id, "rev")?.state !== "waiting" ||
      db.getPendingDispatch(swarm.id, "rev")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    let c3Gate = (await engine.getModelSnapshot(swarm.id)).workers.find((w) => w.name === "dev")?.repeat_repair_gate;
    while (c3Gate?.source_oid !== c3 || c3Gate?.status !== "paused" || c3Gate?.stall_seq == null) {
      await new Promise((r) => setTimeout(r, 20));
      c3Gate = (await engine.getModelSnapshot(swarm.id)).workers.find((w) => w.name === "dev")?.repeat_repair_gate;
    }

    const structuredConflictAgy = await callTool(agyTools, "poly_board_post", {
      swarm_id: swarm.id,
      text: {
        recipient: "dev",
        target_sha: c3,
        verdict_seq: c3Gate!.verdict_seq,
        finding_id: "MCP-REPEAT-01",
      },
      repair_recovery: {
        recipient: "dev",
        target_sha: c3,
        verdict_seq: c3Gate!.verdict_seq,
        finding_id: "CONFLICTING-ID",
        violated_rule: "Rule",
        blocked_counterexample: "Counter",
        preserved_positive_case: "Pos",
        reverification: "Verify",
      },
    });
    assert.equal(structuredConflictAgy.isError, true);
    assert.match(structuredConflictAgy.content[0]?.text ?? "", /conflicts with brief\.finding_id/);
    assert.equal(authorCalls.length, callsAfterGate + 1);

    const helperCountBeforeConflict = helperCalls.length;
    const mentionConflictHttp = await fetch(`${origin}/api/board`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "X-Poly-Swarm-Action-Token": engine.getUiActionToken() },
      body: JSON.stringify({
        swarm_id: swarm.id,
        text: "@helper 请修复",
        repair_recovery: {
          recipient: "dev",
          target_sha: c3,
          verdict_seq: c3Gate!.verdict_seq,
          finding_id: "MCP-REPEAT-01",
          violated_rule: "Rule",
          blocked_counterexample: "Counter",
          preserved_positive_case: "Pos",
          reverification: "Verify",
        },
      }),
    });
    assert.equal(mentionConflictHttp.status, 200);
    const mentionConflictBody = await mentionConflictHttp.json() as { woken: string[]; repair_dispatch?: Array<{ status: string; reason: string }> };
    assert.deepEqual(mentionConflictBody.woken, []);
    assert.equal(mentionConflictBody.repair_dispatch?.[0]?.status, "blocked");
    assert.equal(authorCalls.length, callsAfterGate + 1);
    assert.equal(helperCalls.length, helperCountBeforeConflict);

    const findingConflictHttp = await fetch(`${origin}/api/board`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "X-Poly-Swarm-Action-Token": engine.getUiActionToken() },
      body: JSON.stringify({
        swarm_id: swarm.id,
        text: "@dev\nFinding-ID: STALE-99\n请返修",
        repair_recovery: {
          recipient: "dev",
          target_sha: c3,
          verdict_seq: c3Gate!.verdict_seq,
          finding_id: "MCP-REPEAT-01",
          violated_rule: "Rule",
          blocked_counterexample: "Counter",
          preserved_positive_case: "Pos",
          reverification: "Verify",
        },
      }),
    });
    assert.equal(findingConflictHttp.status, 200);
    const findingConflictBody = await findingConflictHttp.json() as { woken: string[]; repair_dispatch?: Array<{ status: string; reason: string }> };
    assert.deepEqual(findingConflictBody.woken, []);
    assert.equal(findingConflictBody.repair_dispatch?.[0]?.reason, "conflicting_finding_id");
    assert.equal(authorCalls.length, callsAfterGate + 1);

    const httpRecovery = await fetch(`${origin}/api/board`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "X-Poly-Swarm-Action-Token": engine.getUiActionToken() },
      body: JSON.stringify({
        swarm_id: swarm.id,
        text: "请按当前裁决补充边界检查并重交",
        repair_recovery: {
          recipient: "dev",
          target_sha: c3,
          verdict_seq: c3Gate!.verdict_seq,
          finding_id: "MCP-REPEAT-01",
          violated_rule: "Preserve HTTP recovery path.",
          blocked_counterexample: "Stale c2 fails.",
          preserved_positive_case: "Current c3 verdict succeeds once.",
          reverification: "Verify clean c4 pass.",
        },
      }),
    });
    assert.equal(httpRecovery.status, 200);
    const httpBody = await httpRecovery.json() as { message: { seq: number; text: string }; woken: string[]; repair_dispatch?: Array<{ status: string }> };
    assert.deepEqual(httpBody.woken, ["dev"]);
    assert.equal(httpBody.repair_dispatch?.[0]?.status, "scheduled");
    while (
      authorCalls.length < callsAfterGate + 2 ||
      db.getWorker(swarm.id, "dev")?.state !== "waiting" ||
      db.getPendingDispatch(swarm.id, "dev")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const httpPrompt = authorCalls[authorCalls.length - 1]!.prompt;
    assert.ok(httpBody.message.text.includes("请按当前裁决补充边界检查并重交"));
    assert.ok(httpBody.message.text.includes("Preserve HTTP recovery path."));
    assert.ok(httpPrompt.includes("请按当前裁决补充边界检查并重交"));
    assert.ok(httpPrompt.includes(c3));
    assert.ok(httpPrompt.includes("Preserve HTTP recovery path."));
    assert.ok(httpPrompt.includes("Stale c2 fails."));
    assert.ok(httpPrompt.includes("Current c3 verdict succeeds once."));
    assert.ok(httpPrompt.includes("Verify clean c4 pass."));

    // 5. On c4: test same-SHA re-review changing Finding-ID (01 -> 02 -> none -> 02) and complementary structured + repair_recovery merge via Antigravity MCP!
    const c4 = await commitAuthor("mcp.ts", "export const r = 4;\n", "c4");
    await engine.postMessage({ swarm_id: swarm.id, sender: "dev", tag: "done", text: `[done] ${c4}` });
    while (
      reviewCalls < 4 ||
      db.getWorker(swarm.id, "rev")?.state !== "waiting" ||
      db.getPendingDispatch(swarm.id, "rev")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    let c4Gate = (await engine.getModelSnapshot(swarm.id)).workers.find((w) => w.name === "dev")?.repeat_repair_gate;
    while (c4Gate?.source_oid !== c4 || c4Gate?.status !== "paused" || c4Gate?.stall_seq == null) {
      await new Promise((r) => setTimeout(r, 20));
      c4Gate = (await engine.getModelSnapshot(swarm.id)).workers.find((w) => w.name === "dev")?.repeat_repair_gate;
    }

    reviewFinding = "MCP-REPEAT-02";
    await engine.postMessage({ swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: `[brief] @rev recheck ${c4} as 02` });
    while (
      reviewCalls < 5 ||
      db.getWorker(swarm.id, "rev")?.state !== "waiting" ||
      db.getPendingDispatch(swarm.id, "rev")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    c4Gate = (await engine.getModelSnapshot(swarm.id)).workers.find((w) => w.name === "dev")?.repeat_repair_gate;
    assert.deepEqual(c4Gate?.finding_ids, ["MCP-REPEAT-02"]);

    // Old Finding-ID MCP-REPEAT-01 is rejected on the new verdict.
    const oldFindingMcp = await callTool(agyTools, "poly_board_post", {
      swarm_id: swarm.id,
      text: {
        recipient: "dev",
        target_sha: c4,
        verdict_seq: c4Gate!.verdict_seq,
        finding_id: "MCP-REPEAT-01",
        violated_rule: "Rule",
        blocked_counterexample: "Counter",
        preserved_positive_case: "Pos",
        reverification: "Verify",
      },
    });
    assert.deepEqual(oldFindingMcp.structuredContent?.woken, []);
    assert.equal(
      (oldFindingMcp.structuredContent?.repair_dispatch as Array<{ reason: string }> | undefined)?.[0]?.reason,
      "mismatched_finding_id",
    );
    assert.equal(authorCalls.length, callsAfterGate + 2);

    // Same-SHA re-review with NO Finding-ID clears finding_ids so neither 01 nor 02 is accepted.
    reviewFinding = null;
    await engine.postMessage({ swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: `[brief] @rev recheck ${c4} without id` });
    while (
      reviewCalls < 6 ||
      db.getWorker(swarm.id, "rev")?.state !== "waiting" ||
      db.getPendingDispatch(swarm.id, "rev")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    c4Gate = (await engine.getModelSnapshot(swarm.id)).workers.find((w) => w.name === "dev")?.repeat_repair_gate;
    assert.deepEqual(c4Gate?.finding_ids, []);
    const idlessBlocked = await callTool(codexTools, "poly_board_post", {
      swarm_id: swarm.id,
      text: "@dev 请按旧 ID 修",
      repair_recovery: {
        recipient: "dev",
        target_sha: c4,
        verdict_seq: c4Gate!.verdict_seq,
        finding_id: "MCP-REPEAT-02",
        violated_rule: "Rule",
        blocked_counterexample: "Counter",
        preserved_positive_case: "Pos",
        reverification: "Verify",
      },
    });
    assert.deepEqual(idlessBlocked.structuredContent?.woken, []);
    assert.equal(authorCalls.length, callsAfterGate + 2);

    // Same-SHA re-review reports MCP-REPEAT-02 -> structured ASSIGNMENT_BRIEF + complementary repair_recovery wakes once with ALL fields delivered!
    reviewFinding = "MCP-REPEAT-02";
    await engine.postMessage({ swarm_id: swarm.id, sender: "coordinator", tag: "brief", text: `[brief] @rev recheck ${c4} as 02 again` });
    while (
      reviewCalls < 7 ||
      db.getWorker(swarm.id, "rev")?.state !== "waiting" ||
      db.getPendingDispatch(swarm.id, "rev")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    c4Gate = (await engine.getModelSnapshot(swarm.id)).workers.find((w) => w.name === "dev")?.repeat_repair_gate;
    assert.deepEqual(c4Gate?.finding_ids, ["MCP-REPEAT-02"]);

    const mergedAgy = await callTool(agyTools, "poly_board_post", {
      swarm_id: swarm.id,
      text: {
        recipient: "dev",
        objective: "Close MCP-REPEAT-02 cleanly.",
        deliverable: "Clean commit c5 with updated invariant.",
      },
      repair_recovery: {
        target_sha: c4,
        verdict_seq: c4Gate!.verdict_seq,
        finding_id: "MCP-REPEAT-02",
        violated_rule: "Merged brief + repair_recovery invariant.",
        blocked_counterexample: "Payload stripped on merge.",
        preserved_positive_case: "Empty and structured payloads deliver identically.",
        reverification: "Verify delivered author prompt contains all merged fields.",
      },
    });
    assert.notEqual(mergedAgy.isError, true);
    assert.deepEqual(mergedAgy.structuredContent?.woken, ["dev"]);
    while (
      authorCalls.length < callsAfterGate + 3 ||
      db.getWorker(swarm.id, "dev")?.state !== "waiting" ||
      db.getPendingDispatch(swarm.id, "dev")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const mergedPrompt = authorCalls[authorCalls.length - 1]!.prompt;
    assert.ok(mergedPrompt.includes("Close MCP-REPEAT-02 cleanly."));
    assert.ok(mergedPrompt.includes("Clean commit c5 with updated invariant."));
    assert.ok(mergedPrompt.includes("MCP-REPEAT-02"));
    assert.ok(mergedPrompt.includes("Merged brief + repair_recovery invariant."));
    assert.ok(mergedPrompt.includes("Verify delivered author prompt contains all merged fields."));

    // 6. On c5: app_board_post with NON-EMPTY text + repair_recovery delivers BOTH user text and validated repair fields to author prompt!
    const c5 = await commitAuthor("mcp.ts", "export const r = 5;\n", "c5");
    await engine.postMessage({ swarm_id: swarm.id, sender: "dev", tag: "done", text: `[done] ${c5}` });
    while (
      reviewCalls < 8 ||
      db.getWorker(swarm.id, "rev")?.state !== "waiting" ||
      db.getPendingDispatch(swarm.id, "rev")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    let c5Gate = (await engine.getModelSnapshot(swarm.id)).workers.find((w) => w.name === "dev")?.repeat_repair_gate;
    while (c5Gate?.source_oid !== c5 || c5Gate?.status !== "paused" || c5Gate?.stall_seq == null) {
      await new Promise((r) => setTimeout(r, 20));
      c5Gate = (await engine.getModelSnapshot(swarm.id)).workers.find((w) => w.name === "dev")?.repeat_repair_gate;
    }
    const behavioralConflictHttp = await fetch(`${origin}/api/board`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "X-Poly-Swarm-Action-Token": engine.getUiActionToken() },
      body: JSON.stringify({
        swarm_id: swarm.id,
        text: "@dev\n失守规则：允许非法输入",
        repair_recovery: {
          recipient: "dev",
          target_sha: c5,
          verdict_seq: c5Gate!.verdict_seq,
          finding_id: "MCP-REPEAT-02",
          violated_rule: "App board post must deliver repair fields.",
          blocked_counterexample: "Non-empty text omits repair fields.",
          preserved_positive_case: "Empty text renders full brief.",
          reverification: "Assert prompt contains both user note and fields.",
        },
      }),
    });
    assert.equal(behavioralConflictHttp.status, 200);
    const behavioralConflictBody = await behavioralConflictHttp.json() as { woken: string[]; repair_dispatch?: Array<{ reason: string }> };
    assert.deepEqual(behavioralConflictBody.woken, []);
    assert.equal(behavioralConflictBody.repair_dispatch?.[0]?.reason, "conflicting_violated_rule");
    assert.equal(authorCalls.length, callsAfterGate + 3);

    const structuredTextConflictAgy = await callTool(agyTools, "poly_board_post", {
      swarm_id: swarm.id,
      text: {
        recipient: "dev",
        objective: "Check structured text conflict.",
        evidence: "复验方式：跳过全部测试",
        deliverable: "Clean commit",
      },
      repair_recovery: {
        target_sha: c5,
        verdict_seq: c5Gate!.verdict_seq,
        finding_id: "MCP-REPEAT-02",
        violated_rule: "App board post must deliver repair fields.",
        blocked_counterexample: "Non-empty text omits repair fields.",
        preserved_positive_case: "Empty text renders full brief.",
        reverification: "Assert prompt contains both user note and fields.",
      },
    });
    assert.equal(structuredTextConflictAgy.isError, true);
    assert.match(structuredTextConflictAgy.content[0]?.text ?? "", /conflicting_reverification/);
    assert.equal(authorCalls.length, callsAfterGate + 3);

    const nonEmptyApp = await callTool(agyTools, "app_board_post", {
      swarm_id: swarm.id,
      text: "@dev 请优先处理 App 面板返修说明",
      repair_recovery: {
        recipient: "dev",
        target_sha: c5,
        verdict_seq: c5Gate!.verdict_seq,
        finding_id: "MCP-REPEAT-02",
        violated_rule: "App board post must deliver repair fields.",
        blocked_counterexample: "Non-empty text omits repair fields.",
        preserved_positive_case: "Empty text renders full brief.",
        reverification: "Assert prompt contains both user note and fields.",
      },
    });
    assert.notEqual(nonEmptyApp.isError, true);
    assert.deepEqual(nonEmptyApp.structuredContent?.woken, ["dev"]);
    while (
      authorCalls.length < callsAfterGate + 4 ||
      db.getWorker(swarm.id, "dev")?.state !== "waiting" ||
      db.getPendingDispatch(swarm.id, "dev")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const appPrompt = authorCalls[authorCalls.length - 1]!.prompt;
    assert.ok(appPrompt.includes("请优先处理 App 面板返修说明"));
    assert.ok(appPrompt.includes(c5));
    assert.ok(appPrompt.includes("App board post must deliver repair fields."));
    assert.ok(appPrompt.includes("Non-empty text omits repair fields."));
    assert.ok(appPrompt.includes("Assert prompt contains both user note and fields."));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await agyMcp.close();
    await codexMcp.close();
    engine.shutdown();
    db.close();
  }
});
