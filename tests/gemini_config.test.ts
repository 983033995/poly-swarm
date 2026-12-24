import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { installGeminiPlugin } from "../scripts/install-gemini-plugin.mjs";
import { persistentNodePath, readHostBackendsConfig, writeInitialHostBackendsConfig } from "../scripts/host-install-config.mjs";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { createPolySwarmMcpServer } from "../src/server/mcp.js";
import {
  buildGeminiLaunchAgentPlist,
  buildGeminiMcpBridgeConfig,
  buildGeminiServerArgs,
  canonicalizeBackends,
  GEMINI_DEFAULT_HTTP_PORT,
  GEMINI_LAUNCH_AGENT_LABEL,
} from "../src/core/gemini_config.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Gemini App 宿主适配配置与联合定案契约", () => {
  it("buildGeminiServerArgs 满足 parseCliFlags 约束且避开 Codex/WorkBuddy 端口", () => {
    assert.equal(GEMINI_DEFAULT_HTTP_PORT, 18803);
    assert.notEqual(GEMINI_DEFAULT_HTTP_PORT, 18799);
    assert.notEqual(GEMINI_DEFAULT_HTTP_PORT, 18801);

    const sampleRoot = path.join(ROOT, "gemini-sample");
    const args = buildGeminiServerArgs({
      node: "node",
      bundle: path.join(sampleRoot, "runtime", "server.mjs"),
      socket: path.join(sampleRoot, "mcp.sock"),
      dataDir: path.join(sampleRoot, "data"),
      configPath: path.join(sampleRoot, "backends.json"),
      httpPort: GEMINI_DEFAULT_HTTP_PORT,
    });
    assert.ok(args.includes("--mcp-socket"));
    assert.ok(args.includes("--share-talent"));
    const portIdx = args.indexOf("--http-port");
    assert.ok(portIdx > 0);
    assert.equal(args[portIdx + 1], "18803");
    const hostIdx = args.indexOf("--host");
    assert.ok(hostIdx > 0);
    assert.equal(args[hostIdx + 1], "gemini-app");
  });

  it("buildGeminiMcpBridgeConfig 与 buildGeminiLaunchAgentPlist 输出有效配置与转义 XML", () => {
    const sampleRoot = path.join(ROOT, "dir-a&b");
    const bundle = path.join(sampleRoot, "server.mjs");
    const socket = path.join(sampleRoot, "mcp.sock");
    const bridge = buildGeminiMcpBridgeConfig({
      node: "node",
      bundle,
      socket,
    });
    assert.deepEqual(bridge, {
      mcpServers: {
        "poly-swarm": {
          command: "node",
          args: [bundle, "--mcp-connect", socket],
        },
      },
    });

    const plist = buildGeminiLaunchAgentPlist({
      argv: ["node", bundle, "--host", "gemini-app"],
      logOutPath: path.join(sampleRoot, "out.log"),
      logErrPath: path.join(sampleRoot, "err.log"),
    });
    assert.ok(plist.includes(`<string>${GEMINI_LAUNCH_AGENT_LABEL}</string>`));
    assert.ok(plist.includes("<key>POLY_SWARM_HOST</key><string>gemini-app</string>"));
    assert.ok(plist.includes("dir-a&amp;b"));
    assert.ok(plist.includes("<key>KeepAlive</key><true/>"));
    const esc = buildGeminiLaunchAgentPlist({ label: "a&<b>", argv: ["c<d>"], logOutPath: "o<1>", logErrPath: "e>2" });
    assert.ok(esc.includes("a&amp;&lt;b&gt;") && esc.includes("c&lt;d&gt;") && esc.includes("o&lt;1&gt;") && esc.includes("e&gt;2") && !esc.includes("<b>"));

    const normalized = canonicalizeBackends(
      { backends: { agy: { defaultModel: "gemini-3.8-flash-low" } } },
      { HTTPS_PROXY: "http://127.0.0.1:7897" },
    );
    assert.equal(normalized.backends!.agy!.defaultModel, "gemini-4-hydrogen-xhigh");
    assert.equal((normalized.backends!.agy!.env as Record<string, string>).HTTPS_PROXY, "http://127.0.0.1:7897");
  });

  it("install-gemini-plugin.mjs 与纯函数及仓库安全红线保持同步", () => {
    const script = fs.readFileSync(path.join(ROOT, "scripts", "install-gemini-plugin.mjs"), "utf8");
    for (const flag of ["--mcp-socket", "--http-port", "--data-dir", "--config", "--share-talent", "--host", "gemini-app"]) {
      assert.ok(script.includes(`"${flag}"`), `install-gemini-plugin.mjs 缺少必要参数 ${flag}`);
    }
    assert.ok(script.includes("com.poly-swarm.gemini"));
    assert.ok(script.includes("POLY_SWARM_HOST"));
    assert.ok(!script.includes('"kickstart"'), "不得自动 kickstart 重启在跑服务");
    assert.ok(script.includes('path.basename(process.argv[1]) === "install-gemini-plugin.mjs"'), "导入或测试打包后的模块不得执行安装");
    assert.ok(!/\bconsole\.log\s*\(/.test(script), "严禁使用 console.log");
    assert.ok(script.includes("chmodSync") && script.includes("0o700") && script.includes("0o600"));

    const indexSrc = fs.readFileSync(path.join(ROOT, "src", "server", "index.ts"), "utf8");
    assert.ok(
      indexSrc.includes('"gemini-app", "data", "poly-swarm.db"'),
      "legacyFiles 需包含 Gemini App 独立 data-dir 以保证共享花名册导入完整",
    );
    assert.equal(indexSrc.includes("process.env.POLY_SWARM_HOST ="), false, "server/index.ts 不得覆写全局 POLY_SWARM_HOST");
  });

  it("安装器保留有效后端配置，并在现有配置损坏时不覆盖", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-gem-config-"));
    tmpDirs.push(dir);
    const configPath = path.join(dir, "backends.json");
    const malformed = "{\"backends\": {\n";
    fs.writeFileSync(configPath, malformed, { mode: 0o600 });

    assert.throws(() => readHostBackendsConfig(configPath, canonicalizeBackends), /left unchanged/);
    assert.equal(fs.readFileSync(configPath, "utf8"), malformed);

    const existing = {
      backends: { agy: { command: "/custom/agy", defaultModel: "gemini-4-pro", enabled: false }, custom: { enabled: true } },
      routes: { author: ["custom:agent"] },
      futureOption: { keep: true },
    };
    fs.writeFileSync(configPath, `${JSON.stringify(existing, null, 2)}\n`, { mode: 0o600 });
    const before = fs.readFileSync(configPath, "utf8");
    const existingResult = readHostBackendsConfig(configPath, canonicalizeBackends);
    assert.equal(existingResult.needsWrite, false);
    assert.equal(fs.readFileSync(configPath, "utf8"), before);
    const result = existingResult.config as typeof existing & { backends: Record<string, Record<string, unknown>> };
    assert.equal(result.backends.agy!.command, "/custom/agy");
    assert.equal(result.backends.agy!.defaultModel, "gemini-4-pro");
    assert.equal(result.backends.agy!.enabled, false);
    assert.deepEqual(result.backends.custom, existing.backends.custom);
    assert.deepEqual(result.routes, existing.routes);
    assert.deepEqual(result.futureOption, existing.futureOption);
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    assert.equal(fs.readdirSync(dir).some((name) => name.endsWith(".next")), false);

    const freshConfigPath = path.join(dir, "new-backends.json");
    const fresh = readHostBackendsConfig(freshConfigPath, canonicalizeBackends);
    assert.equal(fresh.needsWrite, true);
    assert.ok(fresh.config.backends);
    writeInitialHostBackendsConfig(freshConfigPath, fresh.config);
    assert.deepEqual(JSON.parse(fs.readFileSync(freshConfigPath, "utf8")), fresh.config);
  });

  it("完整安装流程只写 fixture，并按首次安装初始化默认项", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-gem-installer-fixture-"));
    tmpDirs.push(dir);
    const root = path.join(dir, "project");
    const home = path.join(dir, "home");
    for (const folder of ["dist", "scripts", "plugin-gemini/skills/poly-swarm"]) fs.mkdirSync(path.join(root, folder), { recursive: true });
    for (const file of ["server.mjs", "dashboard.html", "inline-nodes.html", "hook.mjs"]) {
      fs.writeFileSync(path.join(root, "dist", file), `fixture:${file}`);
    }
    fs.writeFileSync(path.join(root, "scripts", "worker-source.mjs"), "fixture worker source");
    fs.writeFileSync(path.join(root, "plugin-gemini/skills/poly-swarm/SKILL.md"), "fixture skill");

    const runFixtureInstall = async (fixtureHome: string, env: NodeJS.ProcessEnv = {}, agentRunning = false) => {
      const commands: Array<[string, readonly string[]]> = [];
      const logs: string[] = [];
      let listenCalls = 0;
      await installGeminiPlugin({
        root, home: fixtureHome, platform: "darwin", userId: 501, env,
        runCommand: (command, args) => {
          commands.push([command, args]);
          if (command === "launchctl" && args[0] === "print") {
            if (agentRunning) return;
            const error = Object.assign(new Error("fixture agent is not loaded"), { status: 1 });
            throw error;
          }
        },
        isListening: async () => ++listenCalls > 1,
        delay: async () => undefined,
        log: (line) => logs.push(line),
      });
      return { commands, logs };
    };

    const existingHome = path.join(home, "existing");
    const existingConfig = path.join(existingHome, ".poly-swarm", "gemini-app", "backends.json");
    fs.mkdirSync(path.dirname(existingConfig), { recursive: true });
    const originalConfig = ` {\n  "backends": {\n    "agy": { "defaultModel": "my-custom-model", "env": { "HTTPS_PROXY": "http://user-proxy.invalid" } }\n  },\n  "routes": { "author": ["agy"] }\n}\n`;
    fs.writeFileSync(existingConfig, originalConfig, { mode: 0o640 });
    fs.chmodSync(existingConfig, 0o640); // Establish the fixture even under a restrictive umask.
    const geminiConfigPath = path.join(existingHome, ".gemini", "config", "config.json");
    const originalGeminiConfig = `{"mcpServers":{"existing":{"command":"/custom/mcp"}}}\n`;
    fs.mkdirSync(path.dirname(geminiConfigPath), { recursive: true });
    fs.writeFileSync(geminiConfigPath, originalGeminiConfig);
    const existingResult = await runFixtureInstall(existingHome);
    assert.equal(fs.readFileSync(existingConfig, "utf8"), originalConfig);
    assert.equal(fs.readFileSync(geminiConfigPath, "utf8"), originalGeminiConfig);
    assert.equal(fs.statSync(existingConfig).mode & 0o777, 0o640);
    assert.ok(existingResult.commands.some(([command, args]) => command === "launchctl" && args[0] === "bootstrap"));
    assert.ok(!existingResult.commands.some(([command, args]) => command === "launchctl" && args[0] === "bootout"));
    const existingBase = path.join(existingHome, ".poly-swarm", "gemini-app");
    assert.equal(fs.readFileSync(path.join(existingBase, "runtime", "server.mjs"), "utf8"), "fixture:server.mjs");
    assert.equal(fs.readFileSync(path.join(existingBase, "scripts", "worker-source.mjs"), "utf8"), "fixture worker source");
    assert.equal(fs.readFileSync(path.join(existingBase, "skills", "poly-swarm", "SKILL.md"), "utf8"), "fixture skill");
    const bridge = JSON.parse(fs.readFileSync(path.join(existingBase, "mcp.json"), "utf8"));
    assert.equal(bridge.mcpServers["poly-swarm"].args[1], "--mcp-connect");
    const plistPath = path.join(existingHome, "Library", "LaunchAgents", `${GEMINI_LAUNCH_AGENT_LABEL}.plist`);
    const plist = fs.readFileSync(plistPath, "utf8");
    const programArguments = /<key>ProgramArguments<\/key><array>(.*?)<\/array>/.exec(plist)?.[1];
    assert.ok(programArguments, "LaunchAgent plist must contain ProgramArguments");
    const plistArgs = [...programArguments.matchAll(/<string>(.*?)<\/string>/g)].map(([, value]) =>
      value!.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
    const stableNode = persistentNodePath(process.execPath);
    assert.equal(bridge.mcpServers["poly-swarm"].command, stableNode);
    assert.equal(plistArgs[0], stableNode);
    assert.equal(plistArgs[1], path.join(existingBase, "runtime", "server.mjs"));
    assert.equal(fs.statSync(path.join(existingBase, "runtime", "server.mjs")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(existingBase).mode & 0o777, 0o700);

    const reinstallResult = await runFixtureInstall(existingHome, {}, true);
    assert.ok(!reinstallResult.commands.some(([command, args]) => command === "launchctl" && args[0] === "bootstrap"));
    assert.ok(!reinstallResult.commands.some(([command, args]) => command === "launchctl" && args[0] === "bootout"));
    assert.ok(reinstallResult.logs.some((line) => line.includes("未自动重启")));
    assert.equal(fs.readFileSync(existingConfig, "utf8"), originalConfig);
    assert.equal(fs.readFileSync(geminiConfigPath, "utf8"), originalGeminiConfig);

    const freshHome = path.join(home, "fresh");
    const freshConfigPath = path.join(freshHome, ".poly-swarm", "gemini-app", "backends.json");
    const firstInstallConfig = readHostBackendsConfig(freshConfigPath, (current) => canonicalizeBackends(current, { HTTPS_PROXY: "http://first-install-proxy.invalid" }));
    assert.equal(firstInstallConfig.needsWrite, true);
    const racedConfig = JSON.stringify({ backends: { agy: { defaultModel: "concurrently-created-model" } } });
    fs.mkdirSync(path.dirname(freshConfigPath), { recursive: true });
    fs.writeFileSync(freshConfigPath, racedConfig);
    assert.throws(() => writeInitialHostBackendsConfig(freshConfigPath, firstInstallConfig.config), /created after install preflight; left unchanged/);
    assert.equal(fs.readFileSync(freshConfigPath, "utf8"), racedConfig);
    assert.equal(fs.readdirSync(path.dirname(freshConfigPath)).some((name) => name.endsWith(".next")), false);
    fs.unlinkSync(freshConfigPath);
    await runFixtureInstall(freshHome, { HTTPS_PROXY: "http://first-install-proxy.invalid" });
    const freshConfig = JSON.parse(fs.readFileSync(freshConfigPath, "utf8"));
    assert.equal(freshConfig.backends.agy.defaultModel, "gemini-4-hydrogen-xhigh");
    assert.equal(freshConfig.backends.agy.env.HTTPS_PROXY, "http://first-install-proxy.invalid");
    assert.equal(fs.statSync(path.join(freshHome, ".poly-swarm", "gemini-app", "backends.json")).mode & 0o777, 0o600);

    const invalidHome = path.join(home, "invalid");
    const invalidConfig = path.join(invalidHome, ".poly-swarm", "gemini-app", "backends.json");
    fs.mkdirSync(path.dirname(invalidConfig), { recursive: true });
    const invalidBytes = "{broken config\n";
    fs.writeFileSync(invalidConfig, invalidBytes);
    await assert.rejects(runFixtureInstall(invalidHome), /left unchanged/);
    assert.equal(fs.readFileSync(invalidConfig, "utf8"), invalidBytes);
    assert.equal(fs.existsSync(path.join(invalidHome, "Library", "LaunchAgents")), false);
  });

  it("PolySwarmEngine 在 gemini-app 数据目录下自动识别 Google 宿主厂商族并参与 host_plus_one 联合定案", () => {
    const [pHost, pCodex] = [process.env.POLY_SWARM_HOST, process.env.CODEX_THREAD_ID];
    delete process.env.POLY_SWARM_HOST; delete process.env.CODEX_THREAD_ID;
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "poly-gem-"));
    tmpDirs.push(parent);
    const dataDir = path.join(parent, "gemini-app", "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new PolySwarmDB(dataDir);
    const config = loadPolySwarmConfig(path.join(parent, "backends.json"));
    const engine = new PolySwarmEngine({ db, config });
    try {
      const preview = engine.previewTeamFlow("rigorous", { transport: "http" });
      assert.equal(preview.council.host_context.host, "gemini-app");
      assert.equal(preview.council.host_context.vendor_family, "google");
      assert.equal(preview.council.host_participates, true);
      assert.ok(preview.council.skipped.some((s) => s.vendor_family === "google" && s.reason === "same_vendor_as_host"));
      assert.ok(preview.council.primary_external && preview.council.primary_external.vendor_family !== "google");
    } finally {
      engine.shutdown(); db.close();
      pHost === undefined ? delete process.env.POLY_SWARM_HOST : (process.env.POLY_SWARM_HOST = pHost);
      pCodex === undefined ? delete process.env.CODEX_THREAD_ID : (process.env.CODEX_THREAD_ID = pCodex);
    }
  });

  it("parseCliFlags 接受 --host gemini-app 且构建根工作台 URL", async () => {
    const g = globalThis as { __POLY_SWARM_DEFER_SERVER_BOOT__?: boolean };
    const prevDefer = g.__POLY_SWARM_DEFER_SERVER_BOOT__;
    g.__POLY_SWARM_DEFER_SERVER_BOOT__ = true;
    try {
      const { parseCliFlags, buildWorkbenchUrl, parseSafeLocalWorkbenchUrl, openLocalWorkbenchUrl } = await import("../src/server/index.js");
      const sampleSocket = path.join(ROOT, "sample.sock");
      const parsed = parseCliFlags(["--mcp-socket", sampleSocket, "--http-port", "18803", "--host", "gemini-app", "--share-talent"]);
      assert.equal(parsed.host, "gemini-app");
      assert.equal(parsed.httpPort, 18803);
      assert.equal(parsed.shareTalent, true);
      assert.equal(parseCliFlags(["--host=gemini-app"]).host, "gemini-app");
      const wb = new URL(buildWorkbenchUrl(18803, "gemini-app", "sw-gem"));
      assert.equal(wb.pathname, "/");
      assert.equal(wb.searchParams.get("swarm_id"), "sw-gem");
      const def = parseCliFlags(["--mcp-socket", sampleSocket, "--http-port", "18799"]);
      assert.deepEqual([def.host, def.explicitHost, parsed.explicitHost], ["codex", undefined, "gemini-app"]);
      for (const bad of ["https://example.com/", "http://192.168.1.2:18803/", "file:///etc/passwd", "http://127.0.0.1/", "http://127.0.0.1:18803/\n", "http://user:secret@127.0.0.1:18803/", "http://127.0.0.1:18803/admin"]) assert.equal(parseSafeLocalWorkbenchUrl(bad), null);
      assert.ok(parseSafeLocalWorkbenchUrl("http://127.0.0.1:18803/?surface=global#action_token=a"));
      const calls: Array<{ f: string; a: readonly string[] }> = [], fb: string[] = [];
      assert.deepEqual(await openLocalWorkbenchUrl("http://127.0.0.1:18803/?swarm_id=sw-1#action_token=t", { platform: "darwin", existsSync: (x) => x.endsWith("Google Chrome.app"), execFile: async (f, a) => { calls.push({ f, a }); return { stdout: "focused\n", stderr: "" }; }, env: {} }), { status: "focused", browser: "Google Chrome" });
      assert.ok(calls.length === 1 && calls[0]!.f === "osascript" && calls[0]!.a.includes("--"));
      const focusScript = calls[0]!.a[1]!;
      assert.ok(focusScript.includes("if c is not u then set URL of t to u"), "an already-open tokenless public link must be upgraded to the authorized URL, while an already-authorized same URL stays focused");
      assert.ok(focusScript.includes("if cNoHash is n then set targetMatches to true"));
      assert.equal(focusScript.includes("starts with"), false, "same-origin pages for another task or path must never capture focus");
      assert.deepEqual(calls[0]!.a.slice(3), ["http://127.0.0.1:18803/?swarm_id=sw-1", "http://127.0.0.1:18803/?swarm_id=sw-1#action_token=t"]);
      const egoCalls: Array<{ f: string; a: readonly string[] }> = [];
      assert.deepEqual(await openLocalWorkbenchUrl("http://127.0.0.1:18803/?swarm_id=sw-1#action_token=t", { platform: "darwin", existsSync: (x) => x.endsWith("ego lite.app"), execFile: async (f, a) => { egoCalls.push({ f, a }); return { stdout: "focused\n", stderr: "" }; }, env: {} }), { status: "focused", browser: "ego lite" });
      assert.equal(egoCalls.length, 1);
      assert.ok(egoCalls[0]!.a[1]!.includes('tell application "ego lite"'));
      assert.ok(egoCalls[0]!.a[1]!.includes("set active tab index of w to i"));
      assert.ok(egoCalls[0]!.a[1]!.includes("considering case"));
      assert.deepEqual(egoCalls[0]!.a.slice(3), ["http://127.0.0.1:18803/?swarm_id=sw-1", "http://127.0.0.1:18803/?swarm_id=sw-1#action_token=t"]);
      assert.deepEqual(await openLocalWorkbenchUrl("http://127.0.0.1:18803/?surface=global", { platform: "darwin", existsSync: (x) => x.endsWith("Safari.app"), execFile: async (f) => { fb.push(f); return { stdout: f === "osascript" ? "not_found\n" : "", stderr: "" }; }, env: {} }), { status: "opened" });
      assert.deepEqual(fb, ["osascript", "open"]);
      assert.deepEqual(await openLocalWorkbenchUrl("http://127.0.0.1:18803/", { platform: "linux", env: {} }), { status: "skipped", reason: "unsupported_platform" });
      assert.deepEqual(await openLocalWorkbenchUrl("http://127.0.0.1:18803/", { platform: "darwin", env: { POLY_SWARM_DISABLE_BROWSER_OPEN: "1" } }), { status: "skipped", reason: "disabled_by_env" });
    } finally {
      g.__POLY_SWARM_DEFER_SERVER_BOOT__ = prevDefer;
    }
  });

  it("explicitHost 识别 gemini-app 且 MCP hub/open 返回 workbench_url 并容错唤起工作台", async () => {
    const [pHost, pCodex] = [process.env.POLY_SWARM_HOST, process.env.CODEX_THREAD_ID];
    process.env.POLY_SWARM_HOST = "codex"; process.env.CODEX_THREAD_ID = "t-codex-1";
    const p = fs.mkdtempSync(path.join(os.tmpdir(), "poly-gem-mcp-")); tmpDirs.push(p);
    const repo = path.join(p, "repo"); fs.mkdirSync(repo, { recursive: true });
    const db = new PolySwarmDB(path.join(p, "n"));
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(path.join(p, "b.json")), explicitHost: "gemini-app" });
    const opened: string[] = []; let failOpen = false;
    try {
      const pv = engine.previewTeamFlow("rigorous", { transport: "mcp" });
      assert.deepEqual([pv.council.host_context.host, pv.council.host_context.vendor_family, process.env.POLY_SWARM_HOST], ["gemini-app", "google", "codex"]);
      const urlFor = (id?: string) => `http://127.0.0.1:18803/?${id ? `swarm_id=${id}` : "surface=global"}#action_token=t1`;
      const publicUrlFor = (id?: string) => urlFor(id).replace(/#action_token=.*$/, "");
      const server = createPolySwarmMcpServer(engine, urlFor, false, { host: "gemini-app", openWorkbenchUrl: async (u) => { opened.push(u); if (failOpen) throw new Error("boom"); return { status: "focused", browser: "Google Chrome" }; } });
      type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
      const tools = (server as unknown as { _registeredTools: Record<string, { handler: (a: Record<string, unknown>, e: unknown) => Promise<Res> }> })._registeredTools;
      const swarm = await engine.createSwarm({ title: "Gem Wave", repo_root: repo, conversation_id: "gem-chat-1" });
      const waits: Array<number | undefined> = [];
      engine.waitForBoard = async params => { waits.push(params.timeout_ms); return []; };
      for (const timeout_ms of [undefined, 2500, 20000]) {
        await tools.poly_board_wait!.handler({ swarm_id: swarm.id, since: 0, timeout_ms }, {});
      }
      assert.deepEqual(waits, [10000, 2500, 12000]);
      const workflow = { swarm_id: swarm.id, conversation_id: "gem-chat-1", description: "short mock", phases: [
        { mode: "pipeline", name: "test", steps: [{ id: "test", backend: "mock", prompt: "test" }] },
      ] };
      const background = await tools.poly_workflow!.handler(workflow, {});
      assert.match(background.content[0]!.text, /Started background workflow/);
      assert.equal(background.structuredContent?.swarm_id, swarm.id);
      assert.equal(background.structuredContent?.status, "running");
      assert.equal(background.structuredContent?.background, true);
      assert.equal(background.structuredContent?.workbench_url, publicUrlFor(swarm.id));
      const bgId = String(background.structuredContent?.workflow_id ?? "");
      assert.ok(bgId.startsWith("wf-"));
      const bgFetched = await tools.poly_workflow!.handler({ workflow_id: bgId, conversation_id: "gem-chat-1" }, {});
      assert.equal(bgFetched.structuredContent?.status, "completed");
      assert.match(bgFetched.content[0]!.text, /completed/);
      const sync = await tools.poly_workflow!.handler({ ...workflow, background: false }, {});
      assert.match(sync.content[0]!.text, /completed/);
      const hub = await tools.poly_swarm_hub!.handler({}, {});
      assert.equal(hub.structuredContent?.workbench_url, publicUrlFor());
      assert.deepEqual(hub.structuredContent?.workbench_open, { status: "focused", browser: "Google Chrome" });
      assert.ok(hub.content[0]!.text.includes(publicUrlFor()));
      assert.ok(hub.content[0]!.text.includes(`Gemini App build ${hub.structuredContent?.ui_build_id}; host conversation metadata: absent`));
      const boundHub = await tools.poly_swarm_hub!.handler({}, { _meta: { conversationId: "gem-chat-1" } });
      assert.match(boundHub.content[0]!.text, /host conversation metadata: present/);
      assert.doesNotMatch(boundHub.content[0]!.text, /gem-chat-1/);
      const globalOpen = await tools.poly_swarm_open!.handler({ surface: "global", swarm_id: swarm.id }, {});
      assert.equal(globalOpen.structuredContent?.workbench_url, publicUrlFor());
      assert.deepEqual(globalOpen.structuredContent?.workbench_open, { status: "skipped", reason: "already_opened_recently" });
      const swarmOpen = await tools.poly_swarm_open!.handler({ swarm_id: swarm.id }, {});
      assert.equal(swarmOpen.structuredContent?.workbench_url, publicUrlFor(swarm.id));
      assert.deepEqual(swarmOpen.structuredContent?.workbench_open, { status: "focused", browser: "Google Chrome" });
      const secondSwarm = await engine.createSwarm({ title: "Gem Wave 2", repo_root: repo, conversation_id: "gem-chat-2" });
      failOpen = true;
      const swOpen = await tools.poly_swarm_open!.handler({ swarm_id: secondSwarm.id }, {});
      assert.deepEqual([swOpen.isError, swOpen.structuredContent?.workbench_url], [undefined, publicUrlFor(secondSwarm.id)]);
      assert.deepEqual(swOpen.structuredContent?.workbench_open, { status: "failed", reason: "browser_open_failed" });
      assert.equal(opened.length, 3);
      assert.deepEqual(opened, [urlFor(), urlFor(swarm.id), urlFor(secondSwarm.id)]);
      for (const result of [background, bgFetched, sync, hub, globalOpen, swarmOpen, swOpen]) {
        assert.doesNotMatch(JSON.stringify(result), /action_token|t1/);
        assert.doesNotMatch(result.content.map((item) => item.text).join("\n"), /action_token|t1/);
      }
    } finally {
      engine.shutdown(); db.close();
      pHost === undefined ? delete process.env.POLY_SWARM_HOST : (process.env.POLY_SWARM_HOST = pHost);
      pCodex === undefined ? delete process.env.CODEX_THREAD_ID : (process.env.CODEX_THREAD_ID = pCodex);
    }
  });

  it("poly_workflow checks the wave owner before starting or retrieving a workflow without its own conversation ID", async () => {
    const p = fs.mkdtempSync(path.join(os.tmpdir(), "poly-gem-owner-"));
    tmpDirs.push(p);
    const db = new PolySwarmDB(path.join(p, "n"));
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(path.join(p, "b.json")), explicitHost: "gemini-app" });
    const server = createPolySwarmMcpServer(engine, undefined, false, { host: "gemini-app" });
    type Res = { isError?: boolean; structuredContent?: { workflow_id?: string; status?: string } };
    const { handler } = (server as unknown as { _registeredTools: { poly_workflow: { handler: (a: Record<string, unknown>, e: unknown) => Promise<Res> } } })._registeredTools.poly_workflow;
    try {
      const bound = await engine.createSwarm({ title: "Bound", repo_root: p, conversation_id: "owner" });
      const definition = { description: "short mock", phases: [
        { name: "test", mode: "pipeline" as const, steps: [{ id: "test", backend: "mock" as const, prompt: "test" }] },
      ] };
      const legacy = db.createWorkflow({ swarm_id: bound.id, description: definition.description, definition });
      db.completeWorkflow(legacy.id, { status: "completed", results: { test: "bound-result" } });
      for (const extra of [{}, { _meta: { conversationId: "other" } }]) {
        const response = await handler({ workflow_id: legacy.id }, extra);
        assert.equal(response.isError, true);
        assert.doesNotMatch(JSON.stringify(response), /bound-result/);
        assert.equal((await handler({ ...definition, swarm_id: bound.id }, extra)).isError, true);
      }
      assert.equal(db.listWorkflows(bound.id).length, 1, "rejected calls do not start work");
      assert.equal((await handler({ workflow_id: legacy.id, conversation_id: "owner" }, {})).structuredContent?.status, "completed");
      const unbound = await engine.createSwarm({ title: "Unbound", repo_root: p });
      const started = await handler({ ...definition, swarm_id: unbound.id }, {});
      assert.ok(started.structuredContent?.workflow_id);
      assert.equal((await handler({ workflow_id: started.structuredContent.workflow_id }, {})).structuredContent?.status, "completed");

      const wait = engine.waitForWorkflow.bind(engine);
      engine.waitForWorkflow = async (params) => {
        const result = await wait(params);
        db.db.prepare("UPDATE swarms SET conversation_id=? WHERE id=?").run("changed", bound.id);
        return result;
      };
      const changed = await handler({ workflow_id: legacy.id, conversation_id: "owner" }, {});
      assert.equal(changed.isError, true);
      assert.doesNotMatch(JSON.stringify(changed), /bound-result/);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("poly_workflow 支持后台 workflow_id 有界等待、同步超时转后台及会话/公司隔离校验", async () => {
    const p = fs.mkdtempSync(path.join(os.tmpdir(), "poly-gem-wf-"));
    tmpDirs.push(p);
    const repo = path.join(p, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const db = new PolySwarmDB(path.join(p, "n"));
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(path.join(p, "b.json")), explicitHost: "gemini-app" });
    const urlFor = (id?: string) => `http://127.0.0.1:18803/?${id ? `swarm_id=${id}` : "surface=global"}#action_token=t1`;
    const publicUrlFor = (id?: string) => urlFor(id).replace(/#action_token=.*$/, "");
    const server = createPolySwarmMcpServer(engine, urlFor, false, { host: "gemini-app" });
    type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
    const tools = (server as unknown as { _registeredTools: Record<string, { handler: (a: Record<string, unknown>, e: unknown) => Promise<Res> }> })._registeredTools;

    try {
      const swarm = await engine.createSwarm({ title: "Gem Workflow", repo_root: repo, conversation_id: "gem-chat-wf" });
      const origWaitForWorkflow = engine.waitForWorkflow.bind(engine);
      const wfWaits: Array<number | undefined> = [];
      const runningWf = db.createWorkflow({
        swarm_id: swarm.id,
        description: "wait bounds probe",
        definition: { description: "wait bounds probe", conversation_id: "gem-chat-wf", phases: [] },
      });
      engine.waitForWorkflow = async (params) => {
        wfWaits.push(params.timeout_ms);
        return db.getWorkflow(params.workflow_id);
      };
      for (const wait_ms of [undefined, 2500, 30000]) {
        await tools.poly_workflow!.handler({ workflow_id: runningWf.id, ...(wait_ms !== undefined ? { wait_ms } : {}) }, { _meta: { conversationId: "gem-chat-wf" } });
      }
      assert.deepEqual(wfWaits, [10000, 2500, 12000]);
      engine.waitForWorkflow = origWaitForWorkflow;

      const slowStart = await tools.poly_workflow!.handler({
        swarm_id: swarm.id,
        description: "slow mock workflow",
        background: false,
        wait_ms: 40,
        phases: [{
          mode: "pipeline",
          name: "slow-phase",
          steps: [{ id: "slow", backend: "mock", prompt: '[MOCK:{"sleepMs":250,"text":"slow-ok"}]' }],
        }],
      }, { _meta: { conversationId: "gem-chat-wf" } });
      assert.equal(slowStart.isError, undefined);
      assert.equal(slowStart.structuredContent?.status, "running");
      assert.equal(slowStart.structuredContent?.timed_out, true);
      assert.equal(slowStart.structuredContent?.swarm_id, swarm.id);
      assert.equal(slowStart.structuredContent?.workbench_url, publicUrlFor(swarm.id));
      assert.doesNotMatch(JSON.stringify(slowStart), /action_token|t1/);
      const slowWfId = String(slowStart.structuredContent?.workflow_id ?? "");
      assert.ok(slowWfId.startsWith("wf-"));

      const slowDone = await tools.poly_workflow!.handler(
        { workflow_id: slowWfId },
        { _meta: { conversationId: "gem-chat-wf" } },
      );
      assert.equal(slowDone.isError, undefined);
      assert.equal(slowDone.structuredContent?.status, "completed");
      assert.match(slowDone.content[0]!.text, /slow-ok/);

      const crossConv = await tools.poly_workflow!.handler(
        { workflow_id: slowWfId },
        { _meta: { conversationId: "other-chat" } },
      );
      assert.equal(crossConv.isError, true);
      assert.match(crossConv.content[0]!.text, /different conversation/);

      const missingConv = await tools.poly_workflow!.handler({ workflow_id: slowWfId }, {});
      assert.equal(missingConv.isError, true);
      assert.doesNotMatch(JSON.stringify(missingConv), /slow-ok/);
      const explicitConv = await tools.poly_workflow!.handler(
        { workflow_id: slowWfId, conversation_id: "gem-chat-wf" }, {},
      );
      assert.equal(explicitConv.structuredContent?.status, "completed");
      for (const invalid of ["{", "null", '{"phases":[{}]}']) {
        db.db.prepare("UPDATE workflows SET definition_json=? WHERE id=?").run(invalid, slowWfId);
        const unreadable = await tools.poly_workflow!.handler({ workflow_id: slowWfId }, {});
        assert.equal(unreadable.isError, true);
        assert.doesNotMatch(JSON.stringify(unreadable), /slow-ok/);
      }

      const privateWf = db.createWorkflow({
        swarm_id: swarm.id,
        description: "private deliverable workflow",
        definition: {
          description: "private deliverable workflow",
          phases: [{ name: "p", mode: "pipeline", steps: [{ id: "s1", prompt: "secret", expected_company_id: "co-1" }] }],
        },
      });
      const privateLookup = await tools.poly_workflow!.handler(
        { workflow_id: privateWf.id },
        { _meta: { conversationId: "gem-chat-wf" } },
      );
      assert.equal(privateLookup.isError, true);
      assert.match(privateLookup.content[0]!.text, /deliverable workflows/);
    } finally {
      engine.shutdown();
      db.close();
    }
  });
});
