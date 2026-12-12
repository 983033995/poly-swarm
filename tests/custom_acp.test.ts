import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { AdapterRunInput, AdapterTurnApprovalBridge } from "../src/core/adapters/base.js";
import { ClaudeCodeAdapter } from "../src/core/adapters/claude_code.js";
import { CodeBuddyAdapter } from "../src/core/adapters/codebuddy.js";
import { CustomAcpAdapter } from "../src/core/adapters/custom_acp.js";
import { AdapterRegistry, REAL_BACKEND_IDS } from "../src/core/adapters/registry.js";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import type { CustomAgentSpec } from "../src/shared/types.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeExecutable(file: string, body: string): string {
  fs.writeFileSync(file, body, { mode: 0o700 });
  return file;
}

function makeSpec(command: string, overrides: Partial<CustomAgentSpec> = {}): CustomAgentSpec {
  return {
    id: "custom:my-agent",
    label: "My Agent",
    protocol: "acp_stdio",
    command,
    args: ["--flag"],
    env: { AGENT_TOKEN: "agent-token" },
    default_model: "my-model",
    default_effort: null,
    vendor_family: null,
    supports_strict_readonly: true,
    enabled: true,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

const ACP_AGENT = `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const argv = process.argv.slice(2);
const logPath = process.env.CUSTOM_ACP_LOG;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let sessionId = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new") {
    sessionId = "acp-sess";
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    if (logPath) {
      fs.writeFileSync(logPath, JSON.stringify({
        argv,
        env: {
          HOST_CONTEXT_VISIBLE: Object.keys(process.env).some(k => /^(POLY_SWARM_HOST|CODEX_THREAD_ID|ANTIGRAVITY_SESSION)$/i.test(k)),
          AGENT_TOKEN: process.env.AGENT_TOKEN ?? null,
          COMPANY_TOKEN: process.env.COMPANY_TOKEN ?? null,
          POLY_SWARM_PROFILE_DIR: process.env.POLY_SWARM_PROFILE_DIR ?? null,
        },
      }));
    }
    send({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello from custom" } },
    } });
    send({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId,
      update: { sessionUpdate: "usage", usage: { input_tokens: 7, output_tokens: 3 } },
    } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
});
`;

const PERMISSION_AGENT = `#!/usr/bin/env node
import readline from "node:readline";

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let sessionId = null;
let promptId = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    sessionId = "acp-perm";
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: {
      sessionId,
      toolCall: { toolName: "Read", title: "Read file", rawInput: { path: "a.txt" } },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
      ],
    } });
    return;
  }
  if (msg.id === 99) {
    send({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "approved:" + msg.result.outcome.optionId } },
    } });
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  }
});
`;

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});
describe("CustomAcpAdapter", () => {
  it("describes capabilities from the custom agent spec", () => {
    const adapter = new CustomAcpAdapter(makeSpec("/bin/true"));
    assert.equal(adapter.id, "custom:my-agent");
    assert.equal(adapter.capabilities.supportsAcp, true);
    assert.equal(adapter.capabilities.cliSupportsAcp, true);
    assert.equal(adapter.capabilities.activeProtocol, "acp");
    assert.equal(adapter.capabilities.supportsHeadless, false);
    assert.equal(adapter.capabilities.supportsResume, true);
    assert.equal(adapter.capabilities.supportsExactUsage, true);
    assert.equal(adapter.capabilities.supportsStrictReadonly, true);
    assert.deepEqual(adapter.capabilities.defaultBinaryCandidates, ["/bin/true"]);
  });

  it("runs a local ACP fixture with spec, company env and usage", async () => {
    const dir = makeTempDir("poly-custom-acp-");
    const fake = writeExecutable(path.join(dir, "custom-agent.mjs"), ACP_AGENT);
    const log = path.join(dir, "run.json");
    const profileDir = path.join(dir, "profile");
    fs.mkdirSync(profileDir);
    const adapter = new CustomAcpAdapter(makeSpec(fake));
    const input: AdapterRunInput = {
      cwd: dir,
      prompt: "hello agent",
      mode: "write",
      timeoutMs: 5000,
      hookMetricsDir: dir,
      override: { env: { CUSTOM_ACP_LOG: log, POLY_SWARM_HOST: "host-only", ANTIGRAVITY_SESSION: "host-only" } },
      companyProfile: { companyId: "company-1", profileDir, envVars: { COMPANY_TOKEN: "company-token" } },
      onEvent: () => {},
    };
    const result = await adapter.runTurn(input);
    assert.equal(result.ok, true);
    assert.equal(result.sessionId, "acp-sess");
    assert.equal(result.actualModel, "my-model");
    assert.equal(result.outputText, "hello from custom");
    assert.equal(result.usage.accuracy, "exact");
    assert.equal(result.usage.input_tokens, 7);
    assert.equal(result.usage.output_tokens, 3);
    assert.equal(result.usage.total_tokens, 10);

    const logged = JSON.parse(fs.readFileSync(log, "utf8")) as {
      argv: string[];
      env: Record<string, string | null>;
    };
    assert.deepEqual(logged.argv, ["--flag"]);
    assert.equal(logged.env.HOST_CONTEXT_VISIBLE, false);
    assert.equal(logged.env.AGENT_TOKEN, "agent-token");
    assert.equal(logged.env.COMPANY_TOKEN, "company-token");
    assert.equal(logged.env.POLY_SWARM_PROFILE_DIR, profileDir);
  });

  it("applies company env on the CodeBuddy ACP dispatch path", async () => {
    const dir = makeTempDir("poly-codebuddy-acp-company-");
    const fake = writeExecutable(path.join(dir, "codebuddy-agent.mjs"), ACP_AGENT);
    const log = path.join(dir, "run.json");
    const profileDir = path.join(dir, "profile");
    fs.mkdirSync(profileDir);
    const adapter = new CodeBuddyAdapter();
    const result = await adapter.runTurn({
      cwd: dir,
      prompt: "hello",
      mode: "readonly",
      timeoutMs: 5000,
      hookMetricsDir: dir,
      override: { command: fake, protocol: "acp", env: { CUSTOM_ACP_LOG: log } },
      companyProfile: { companyId: "company-1", profileDir, envVars: { COMPANY_TOKEN: "company-token" } },
      onEvent: () => {},
    });
    assert.equal(result.ok, true);
    assert.equal(result.outputText, "hello from custom");
    const logged = JSON.parse(fs.readFileSync(log, "utf8")) as {
      env: Record<string, string | null>;
    };
    assert.equal(logged.env.COMPANY_TOKEN, "company-token");
    assert.equal(logged.env.POLY_SWARM_PROFILE_DIR, profileDir);
  });

  it("forwards the approval bridge into the ACP session", async () => {
    const dir = makeTempDir("poly-custom-approval-");
    const fake = writeExecutable(path.join(dir, "permission-agent.mjs"), PERMISSION_AGENT);
    const adapter = new CustomAcpAdapter(makeSpec(fake, { default_model: null }));
    const requested: string[] = [];
    const deliveries: string[] = [];
    const approvalBridge: AdapterTurnApprovalBridge = {
      requestApproval: async (req) => {
        requested.push(`${req.toolName}:${req.title}`);
        return {
          approvalId: "appr-1",
          decision: "allow_once",
          selectedOptionId: "allow-once",
          reasonCode: "user_approved",
        };
      },
      markDelivery: (id, status) => {
        deliveries.push(`${id}:${status}`);
      },
    };
    const result = await adapter.runTurn({
      cwd: dir,
      prompt: "read it",
      mode: "readonly",
      timeoutMs: 5000,
      hookMetricsDir: dir,
      approvalBridge,
      onEvent: () => {},
    });
    assert.equal(result.ok, true);
    assert.equal(result.sessionId, "acp-perm");
    assert.equal(result.outputText, "approved:allow-once");
    assert.deepEqual(requested, ["Read:Read file"]);
    assert.deepEqual(deliveries, ["appr-1:sent"]);
  });

  it("probes health through the spec command and reports a missing binary", async () => {
    const dir = makeTempDir("poly-custom-health-");
    const fake = writeExecutable(path.join(dir, "custom-health.mjs"), `#!/usr/bin/env node
if (process.argv[2] === "--version") {
  process.stdout.write("custom-agent 1.2.3\\n");
  process.exit(0);
}
process.exit(1);
`);
    const adapter = new CustomAcpAdapter(makeSpec(fake));
    const health = await adapter.checkHealth();
    assert.equal(health.backend, "custom:my-agent");
    assert.equal(health.installed, 1);
    assert.match(health.version ?? "", /1\.2\.3/);
    assert.equal(health.active_protocol, "acp");
    assert.equal(health.supports_strict_readonly, 1);

    const missingAdapter = new CustomAcpAdapter(makeSpec("/nonexistent/custom-agent-xyz"));
    const missing = await missingAdapter.runTurn({
      cwd: dir,
      prompt: "x",
      mode: "write",
      timeoutMs: 1000,
      hookMetricsDir: dir,
      onEvent: () => {},
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.errorKind, "binary_missing");
  });
});

describe("AdapterRegistry custom sync and detection", () => {
  it("registers enabled custom agents and removes disabled ones without touching built-ins", () => {
    const registry = new AdapterRegistry();
    assert.ok(REAL_BACKEND_IDS.includes("claude-code"));
    assert.ok(registry.listIds().includes("claude-code"));
    assert.ok(registry.get("claude-code") instanceof ClaudeCodeAdapter);

    const enabled = makeSpec("/bin/true");
    const disabled = makeSpec("/bin/true", { id: "custom:off", enabled: false });
    registry.syncCustomAdapters([enabled, disabled]);
    const ids = registry.listIds(false, true);
    assert.ok(ids.includes("custom:my-agent"));
    assert.equal(ids.includes("custom:off"), false);
    assert.ok(registry.get("custom:my-agent") instanceof CustomAcpAdapter);
    assert.throws(() => registry.get("custom:off"), /Unknown backend adapter/);

    registry.syncCustomAdapters([disabled]);
    assert.equal(registry.listIds(false, true).includes("custom:my-agent"), false);
    assert.ok(registry.listIds().includes("agy"));
  });

  it("detects built-in claude-code and enabled custom agents", async () => {
    const dir = makeTempDir("poly-registry-detect-");
    const fake = writeExecutable(path.join(dir, "all-backends.mjs"), `#!/usr/bin/env node
if (process.argv[2] === "--version") {
  process.stdout.write("fixture 1.0.0\\n");
  process.exit(0);
}
process.exit(1);
`);
    const config = loadPolySwarmConfig(path.join(dir, "backends.json"));
    config.backends = Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { command: fake }]));
    const spec = makeSpec(fake);
    config.customAgents = { [spec.id]: spec };
    const db = new PolySwarmDB(":memory:");
    const registry = new AdapterRegistry();
    const health = await registry.detectAllBackends(db, config);
    const byId = new Map(health.map((row) => [row.backend, row]));
    assert.equal(byId.get("claude-code")?.installed, 1);
    assert.equal(byId.get("custom:my-agent")?.installed, 1);
    assert.equal(byId.get("custom:my-agent")?.active_protocol, "acp");

    config.customAgents = { [spec.id]: { ...spec, enabled: false } };
    const db2 = new PolySwarmDB(":memory:");
    const health2 = await registry.detectAllBackends(db2, config);
    assert.equal(health2.some((row) => row.backend === "custom:my-agent"), false);
  });
});
