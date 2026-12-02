import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ClaudeCodeAdapter } from "../src/core/adapters/claude_code.js";
import { AgyAdapter } from "../src/core/adapters/agy.js";
import { getStaticFallbackModels } from "../src/core/adapters/models.js";
import { buildCompanyEnv, type AdapterRunInput } from "../src/core/adapters/base.js";
import { buildTerminalTakeover } from "../src/core/terminal_takeover.js";
import type { SwarmRecord, WorkerRecord } from "../src/shared/types.js";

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

function baseInput(dir: string, overrides: Partial<AdapterRunInput> = {}): AdapterRunInput {
  return {
    cwd: dir,
    prompt: "hello",
    mode: "readonly",
    timeoutMs: 5000,
    hookMetricsDir: dir,
    onEvent: () => {},
    ...overrides,
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ClaudeCodeAdapter", () => {
  it("builds readonly and write commands with mode isolation", () => {
    const adapter = new ClaudeCodeAdapter();
    const dir = makeTempDir("poly-claude-cmd-");
    const readonly = adapter.buildCommand(baseInput(dir));
    assert.deepEqual(readonly.args, [
      "-p", "hello", "--output-format", "stream-json", "--verbose",
      "--permission-mode", "dontAsk",
      "--disallowedTools", "Bash,Write,Edit,MultiEdit,NotebookEdit",
      "--strict-mcp-config",
    ]);

    const write = adapter.buildCommand(baseInput(dir, {
      mode: "write",
      sessionId: "sess-9",
      model: "claude-sonnet-4-6",
      effort: "high",
      jsonSchema: { type: "object" },
    }));
    assert.deepEqual(write.args, [
      "-p", "hello", "--output-format", "stream-json", "--verbose",
      "--resume", "sess-9",
      "--model", "claude-sonnet-4-6",
      "--effort", "high",
      "--json-schema", '{"type":"object"}',
      "--permission-mode", "bypassPermissions",
    ]);
    assert.equal(adapter.capabilities.supportsStrictReadonly, false);
    assert.equal(adapter.capabilities.supportsHeadless, true);
    assert.equal(adapter.capabilities.supportsAcp, false);
  });

  it("refuses readonly escalation via extraArgs before spawning", async () => {
    const adapter = new ClaudeCodeAdapter();
    const dir = makeTempDir("poly-claude-escalation-");
    const marker = path.join(dir, "spawned");
    const fake = writeExecutable(path.join(dir, "claude-fixture.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(marker)}, "spawned");
`);
    for (const extraArgs of [
      ["--permission-mode", "bypassPermissions"],
      ["--permission-mode=bypassPermissions"],
      ["--dangerously-skip-permissions"],
    ]) {
      const result = await adapter.runTurn(baseInput(dir, {
        override: { command: fake, extraArgs },
      }));
      assert.equal(result.ok, false);
      assert.equal(result.errorKind, "config_error");
      assert.match(result.errorMessage ?? "", /permission escalation/);
    }
    assert.equal(fs.existsSync(marker), false);
  });

  it("parses NDJSON streams including tool use and exact usage", async () => {
    const dir = makeTempDir("poly-claude-stream-");
    const fake = writeExecutable(path.join(dir, "claude-stream.mjs"), `#!/usr/bin/env node
const args = process.argv.slice(2);
const prompt = args[args.indexOf("-p") + 1] ?? "";
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
emit({ type: "system", subtype: "init", session_id: "sess-1", model: "claude-sonnet-4-6" });
emit({ type: "assistant", message: { model: "claude-sonnet-4-6", content: [
  { type: "text", text: "working" },
  { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "ls" } },
] } });
emit({ type: "user", message: { content: [
  { type: "tool_result", tool_use_id: "tool-1", content: "ok" },
] } });
emit({ type: "result", subtype: "success", is_error: false, result: "done: " + prompt,
  structured_output: { answer: 42 },
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 3 },
  total_cost_usd: 0.01 });
`);
    const adapter = new ClaudeCodeAdapter();
    const result = await adapter.runTurn(baseInput(dir, { prompt: "fixture", override: { command: fake } }));
    assert.equal(result.ok, true);
    assert.equal(result.sessionId, "sess-1");
    assert.equal(result.actualModel, "claude-sonnet-4-6");
    assert.equal(result.outputText, "done: fixture");
    assert.equal(result.structuredJson, '{"answer":42}');
    assert.equal(result.toolCallsCount, 1);
    assert.equal(result.hadFileChange, true);
    assert.equal(result.usage.accuracy, "exact");
    assert.equal(result.usage.input_tokens, 10);
    assert.equal(result.usage.output_tokens, 5);
    assert.equal(result.usage.cache_read_tokens, 20);
    assert.equal(result.usage.cache_write_tokens, 3);
    assert.equal(result.usage.total_tokens, 38);
    assert.equal(result.usage.cost_usd, 0.01);
  });

  it("classifies auth, quota and permission errors from result text and errors[]", async () => {
    const dir = makeTempDir("poly-claude-errors-");
    const fake = writeExecutable(path.join(dir, "claude-errors.mjs"), `#!/usr/bin/env node
const args = process.argv.slice(2);
const prompt = args[args.indexOf("-p") + 1] ?? "";
const base = { type: "result", subtype: "error_during_execution", is_error: true };
let frame;
if (prompt.includes("errors-quota")) {
  frame = { ...base, errors: ["429 rate limit exceeded"] };
} else if (prompt.includes("http403")) {
  frame = { ...base, errors: ["Tool use permission denied (HTTP 403)"] };
} else {
  const text = prompt.includes("quota")
    ? "429 rate limit exceeded"
    : prompt.includes("auth")
      ? "Invalid API key. Please run /login"
      : "Permission to use Bash has been denied";
  frame = { ...base, result: text };
}
process.stdout.write(JSON.stringify(frame) + "\\n");
`);
    const adapter = new ClaudeCodeAdapter();
    const quota = await adapter.runTurn(baseInput(dir, { prompt: "quota", override: { command: fake } }));
    assert.equal(quota.ok, false);
    assert.equal(quota.errorKind, "quota_exhausted");
    const errorsQuota = await adapter.runTurn(baseInput(dir, { prompt: "errors-quota", override: { command: fake } }));
    assert.equal(errorsQuota.ok, false);
    assert.equal(errorsQuota.errorKind, "quota_exhausted");
    const auth = await adapter.runTurn(baseInput(dir, { prompt: "auth", override: { command: fake } }));
    assert.equal(auth.errorKind, "auth_error");
    const http403 = await adapter.runTurn(baseInput(dir, { prompt: "http403", override: { command: fake } }));
    assert.equal(http403.errorKind, "auth_error");
    const denied = await adapter.runTurn(baseInput(dir, { prompt: "deny", override: { command: fake } }));
    assert.equal(denied.errorKind, "permission_denied");
  });

  it("reports health from the local version probe", async () => {
    const dir = makeTempDir("poly-claude-health-");
    const fake = writeExecutable(path.join(dir, "claude-health.mjs"), `#!/usr/bin/env node
if (process.argv[2] === "--version") {
  process.stdout.write("claude-code 9.9.9\\n");
  process.exit(0);
}
process.exit(1);
`);
    const adapter = new ClaudeCodeAdapter();
    const health = await adapter.checkHealth({ command: fake });
    assert.equal(health.backend, "claude-code");
    assert.equal(health.installed, 1);
    assert.match(health.version ?? "", /9\.9\.9/);
  });

  it("injects company profile directory and safe env vars only", async () => {
    const dir = makeTempDir("poly-claude-company-");
    const log = path.join(dir, "env.json");
    const fake = writeExecutable(path.join(dir, "claude-env.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
const keys = [
  "CLAUDE_CONFIG_DIR", "CODEX_HOME", "POLY_SWARM_PROFILE_DIR",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "AGY_CLI_DISABLE_AUTO_UPDATE",
  "CODEBUDDY_TOKEN", "WITH_DASH", "WITH_NUL", "EMPTY_VALUE", "PATH", "HOME",
];
const out = {};
for (const key of keys) out[key] = process.env[key] ?? null;
fs.writeFileSync(process.env.POLY_TEST_ENV_LOG, JSON.stringify(out));
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "ok", usage: { input_tokens: 1, output_tokens: 1 } }) + "\\n");
`);
    const profileDir = path.join(dir, "profile-home");
    fs.mkdirSync(profileDir);
    const adapter = new ClaudeCodeAdapter();
    const result = await adapter.runTurn(baseInput(dir, {
      mode: "write",
      override: { command: fake, env: { POLY_TEST_ENV_LOG: log } },
      companyProfile: {
        companyId: "company-1",
        profileDir,
        envVars: {
          CODEBUDDY_TOKEN: "fixture-token",
          "WITH-DASH": "ignored",
          WITH_NUL: "a\0b",
          EMPTY_VALUE: "",
          PATH: "/evil",
          HOME: "/evil-home",
          CLAUDE_CONFIG_DIR: "/evil-claude",
          CODEX_HOME: "/evil-codex",
          POLY_SWARM_PROFILE_DIR: "/evil-profile",
          AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
          AGY_CLI_DISABLE_AUTO_UPDATE: "false",
        },
      },
    }));
    assert.equal(result.ok, true);
    const env = JSON.parse(fs.readFileSync(log, "utf8")) as Record<string, string | null>;
    assert.equal(env.CLAUDE_CONFIG_DIR, profileDir);
    assert.equal(env.CODEBUDDY_TOKEN, "fixture-token");
    assert.equal(env.WITH_DASH, null);
    assert.equal(env.WITH_NUL, null);
    assert.equal(env.EMPTY_VALUE, null);
    assert.notEqual(env.PATH, "/evil");
    assert.notEqual(env.HOME, "/evil-home");
    assert.equal(env.CODEX_HOME, null);
    assert.equal(env.POLY_SWARM_PROFILE_DIR, null);
    assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, null);
    assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, null);
  });

  it("drops native isolation keys injected through plain company env vars", () => {
    const dir = makeTempDir("poly-company-protected-");
    const input = baseInput(dir, {
      companyProfile: {
        companyId: "c1",
        envVars: {
          CLAUDE_CONFIG_DIR: "/evil-claude",
          CODEX_HOME: "/evil-codex",
          POLY_SWARM_PROFILE_DIR: "/evil-profile",
          AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
          AGY_CLI_DISABLE_AUTO_UPDATE: "false",
          SAFE_TOKEN: "ok",
        },
      },
    });
    const env = buildCompanyEnv("claude-code", input);
    assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
    assert.equal(env.CODEX_HOME, undefined);
    assert.equal(env.POLY_SWARM_PROFILE_DIR, undefined);
    assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
    assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, undefined);
    assert.equal(env.SAFE_TOKEN, "ok");
  });

  it("maps company profile dirs to each backend home variable", () => {
    const dir = makeTempDir("poly-company-env-");
    const profileDir = path.join(dir, "profile");
    const input = baseInput(dir, { companyProfile: { companyId: "c1", profileDir, envVars: { TOKEN: "t" } } });
    assert.equal(buildCompanyEnv("claude-code", input).CLAUDE_CONFIG_DIR, profileDir);
    assert.equal(buildCompanyEnv("codex", input).CODEX_HOME, profileDir);
    assert.equal(buildCompanyEnv("agy", input).POLY_SWARM_PROFILE_DIR, profileDir);
    assert.equal(buildCompanyEnv("custom:my-agent", input).POLY_SWARM_PROFILE_DIR, profileDir);
    assert.equal(buildCompanyEnv("claude-code", input).TOKEN, "t");
  });

  it("exposes Claude models and a configured-only custom fallback", () => {
    const claude = getStaticFallbackModels("claude-code");
    assert.ok(claude.some((m) => m.id === "claude-opus-4-6"));
    assert.ok(claude.some((m) => m.id === "claude-sonnet-4-6"));
    assert.ok(claude.some((m) => m.id === "claude-haiku-4-5"));
    assert.deepEqual(getStaticFallbackModels("custom:my-agent"), []);
    const custom = getStaticFallbackModels("custom:my-agent", { defaultModel: "my-model" });
    assert.deepEqual(custom.map((m) => m.id), ["my-model"]);
  });

  it("rejects company profiles on managed AGY profiles before spawn", async () => {
    const dir = makeTempDir("poly-agy-company-conflict-");
    const marker = path.join(dir, "spawned");
    const fake = writeExecutable(path.join(dir, "agy-fixture.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(marker)}, "spawned");
`);
    const adapter = new AgyAdapter();
    const result = await adapter.runTurn(baseInput(dir, {
      mode: "write",
      override: { command: fake },
      agyProfile: { home: path.join(dir, "agy-home"), sandbox: path.join(dir, "sandbox.sb") },
      companyProfile: { companyId: "company-1", envVars: { COMPANY_TOKEN: "x" } },
    }));
    assert.equal(result.ok, false);
    assert.equal(result.errorKind, "config_error");
    assert.match(result.errorMessage ?? "", /Managed AGY profiles/);
    assert.equal(fs.existsSync(marker), false);

    const mixedCaseProxy = await adapter.runTurn(baseInput(dir, {
      mode: "write",
      override: { command: fake },
      agyProfile: { home: path.join(dir, "agy-home"), sandbox: path.join(dir, "sandbox.sb") },
      companyProfile: { companyId: "agy-1", envVars: { Http_Proxy: "http://127.0.0.1:9999" } },
    }));
    assert.equal(mixedCaseProxy.ok, false);
    assert.equal(mixedCaseProxy.errorKind, "config_error");
    assert.match(mixedCaseProxy.errorMessage ?? "", /Managed AGY profiles/);
    assert.equal(fs.existsSync(marker), false);
  });

  it("supports claude-code terminal takeover and rejects custom backends", () => {
    const dir = makeTempDir("poly-claude-takeover-");
    const worker = {
      role: "author",
      state: "waiting",
      session_protocol: "headless_cli",
      agy_account_id: null,
      session_id: "sess-1",
      workspace_path: dir,
      backend: "claude-code",
    } as unknown as WorkerRecord;
    const info = buildTerminalTakeover(worker, {} as SwarmRecord);
    assert.equal(info.supported, true);
    assert.match(info.command ?? "", /claude --resume 'sess-1'/);

    const custom = buildTerminalTakeover({ ...worker, backend: "custom:my-agent" } as WorkerRecord, {} as SwarmRecord);
    assert.equal(custom.supported, false);
    assert.match(custom.reason ?? "", /ACP/);
  });

  it("requires and applies company isolation for terminal takeover", () => {
    const dir = makeTempDir("poly-takeover-company-");
    const profileDir = path.join(dir, "company-profile");
    fs.mkdirSync(profileDir);
    const worker = {
      role: "author",
      state: "waiting",
      session_protocol: "headless_cli",
      agy_account_id: null,
      session_id: "sess-1",
      workspace_path: dir,
      backend: "claude-code",
      company_id: "company-1",
    } as unknown as WorkerRecord;
    const company = (overrides: Record<string, unknown> = {}) => ({
      id: "company-1",
      backend: "claude-code" as const,
      profile_dir: null,
      env_file: null,
      ...overrides,
    });

    const missing = buildTerminalTakeover(worker, {} as SwarmRecord);
    assert.equal(missing.supported, false);
    assert.match(missing.reason ?? "", /未提供公司配置/);

    const mismatch = buildTerminalTakeover(worker, {} as SwarmRecord, company({ backend: "codex" }));
    assert.equal(mismatch.supported, false);

    const wrongId = buildTerminalTakeover(worker, {} as SwarmRecord, company({ id: "other-company" }));
    assert.equal(wrongId.supported, false);
    assert.match(wrongId.reason ?? "", /不匹配/);

    const secretEnv = buildTerminalTakeover(worker, {} as SwarmRecord, company({ env_file: path.join(dir, "secret.env") }));
    assert.equal(secretEnv.supported, false);
    assert.match(secretEnv.reason ?? "", /私密环境变量文件/);

    const relativeProfile = buildTerminalTakeover(worker, {} as SwarmRecord, company({ profile_dir: "relative/profile" }));
    assert.equal(relativeProfile.supported, false);

    const isolated = buildTerminalTakeover(worker, {} as SwarmRecord, company({ profile_dir: profileDir }));
    assert.equal(isolated.supported, true);
    assert.equal(
      isolated.command,
      `cd '${dir}' && CLAUDE_CONFIG_DIR='${profileDir}' claude --resume 'sess-1'`,
    );

    const codexWorker = { ...worker, backend: "codex" } as unknown as WorkerRecord;
    const codexIsolated = buildTerminalTakeover(
      codexWorker,
      {} as SwarmRecord,
      company({ backend: "codex", profile_dir: profileDir }),
    );
    assert.equal(codexIsolated.supported, true);
    assert.equal(
      codexIsolated.command,
      `cd '${dir}' && CODEX_HOME='${profileDir}' codex resume 'sess-1'`,
    );

    const grok = buildTerminalTakeover(
      { ...worker, backend: "grok" } as unknown as WorkerRecord,
      {} as SwarmRecord,
      company({ backend: "grok", profile_dir: profileDir }),
    );
    assert.equal(grok.supported, false);

    const plain = buildTerminalTakeover(worker, {} as SwarmRecord, company());
    assert.equal(plain.supported, true);
    assert.equal(plain.command, `cd '${dir}' && claude --resume 'sess-1'`);
  });
});
