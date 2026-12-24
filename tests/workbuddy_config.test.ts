import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { persistentNodePath } from "../scripts/host-install-config.mjs";
import { installWorkbuddyPlugin } from "../scripts/install-workbuddy-plugin.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  buildWorkbuddyServerArgs,
  canonicalizeBackends,
  DEFAULT_AGY_MODEL,
  DEFAULT_GROK_MODEL,
  deriveProxyEnv,
  STALE_AGY_MODELS,
} from "../src/core/workbuddy_config.js";

const PROXY = "http://127.0.0.1:7897";
const withProxy = { HTTPS_PROXY: PROXY, NO_PROXY: "localhost,127.0.0.1,::1" };

describe("WorkBuddy 宿主适配配置", () => {
  it("只持久化指向安装器自身的 Homebrew 稳定路径，版本切换后仍有效", (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "poly-node-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const formula of ["node", "node@22"]) {
      const stable = path.join(dir, formula === "node" ? "bin/node" : `opt/${formula}/bin/node`);
      const [old, next] = ["1", "2"].map(v => path.join(dir, "Cellar", formula, v, "bin/node")) as [string, string];
      for (const item of [old, next, stable]) fs.mkdirSync(path.dirname(item), { recursive: true });
      for (const item of [old, next]) fs.writeFileSync(item, "");
      assert.equal(persistentNodePath(old), old);
      fs.symlinkSync(old, stable);
      const installed = persistentNodePath(old);
      assert.equal(installed, stable);
      fs.unlinkSync(stable);
      fs.symlinkSync(next, stable);
      assert.equal(persistentNodePath(old), old, "must not silently choose another runtime");
      fs.unlinkSync(old);
      assert.equal(fs.realpathSync(installed), next);
      assert.equal(persistentNodePath(next), stable);
    }
  });

  it("安装前完整预检，保留旧包、配置和运行中的服务", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-wb-install-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const root = path.join(dir, "project");
    const home = path.join(dir, "home");
    const base = path.join(home, ".poly-swarm", "workbuddy");
    const runtime = path.join(base, "runtime");
    const market = path.join(base, "workbuddy-marketplace", "poly-swarm");
    const source = path.join(root, "plugin-workbuddy");
    const dist = path.join(root, "dist");
    fs.cpSync(path.resolve(import.meta.dirname, "../plugin-workbuddy"), source, { recursive: true });
    for (const folder of [runtime, dist]) fs.mkdirSync(folder, { recursive: true });
    const manifest = path.join(source, ".codebuddy-plugin", "plugin.json");
    const original = fs.readFileSync(manifest);
    const server = path.join(runtime, "server.mjs");
    const config = path.join(base, "backends.json");
    const commands: string[] = [];
    const install = () => installWorkbuddyPlugin({ root, home, platform: "darwin", log: () => {},
      runCommand: (bin, args) => { commands.push(`${bin} ${args[0]}`); } });
    fs.writeFileSync(server, "old");
    fs.writeFileSync(path.join(dist, "server.mjs"), "new");
    await assert.rejects(install(), /dashboard.html/);
    assert.equal(fs.readFileSync(server, "utf8"), "old");
    assert.equal(fs.existsSync(config), false);
    for (const name of ["dashboard.html", "inline-nodes.html", "hook.mjs"]) fs.writeFileSync(path.join(dist, name), name);
    fs.writeFileSync(manifest, JSON.stringify({ name: "other" }));
    await assert.rejects(install(), /plugin.json/);
    fs.writeFileSync(manifest, original);
    fs.symlinkSync(server, path.join(runtime, "hook.mjs.next"));
    await assert.rejects(install(), /hook.mjs.next/);
    fs.unlinkSync(path.join(runtime, "hook.mjs.next"));
    assert.equal(fs.readFileSync(server, "utf8"), "old");
    assert.equal(fs.existsSync(config), false);
    const existingManifest = path.join(market, ".codebuddy-plugin/plugin.json");
    fs.mkdirSync(path.dirname(existingManifest), { recursive: true });
    await assert.rejects(install(), /目标目录/);
    fs.writeFileSync(existingManifest, '{"name":"foreign"}');
    await assert.rejects(install(), /目标目录/);
    assert.equal(fs.readFileSync(server, "utf8"), "old");
    assert.equal(fs.readFileSync(existingManifest, "utf8"), '{"name":"foreign"}');
    fs.writeFileSync(existingManifest, original);
    fs.writeFileSync(config, '{ "backends": {}, "routes": {} }\n');
    const before = fs.readFileSync(config);
    await install();
    await install();
    assert.deepEqual(fs.readFileSync(config), before);
    assert.equal(fs.readFileSync(server, "utf8"), "new");
    const bridge = JSON.parse(fs.readFileSync(path.join(market, ".mcp.json"), "utf8"));
    assert.deepEqual(bridge.mcpServers["poly-swarm"].args, [server, "--mcp-connect", path.join(base, "mcp.sock")]);
    const plist = fs.readFileSync(path.join(home, "Library/LaunchAgents/com.poly-swarm.workbuddy.plist"), "utf8");
    assert.equal(bridge.mcpServers["poly-swarm"].command, persistentNodePath());
    assert.ok(plist.includes(`<string>${persistentNodePath()}</string><string>${server}</string>`));
    assert.match(plist, /--http-port.*18801.*--share-talent.*--host.*workbuddy/);
    assert.ok(commands.every(cmd => cmd === "launchctl print" || cmd === "plutil -lint"));
    assert.equal(commands.filter(cmd => cmd === "plutil -lint").length, 2);
  });

  it("从环境推导完整代理 env，且无代理时不写入", () => {
    const env = deriveProxyEnv(withProxy);
    assert.equal(env.HTTP_PROXY, PROXY);
    assert.equal(env.HTTPS_PROXY, PROXY);
    assert.equal(env.ALL_PROXY, PROXY);
    assert.equal(env.NODE_USE_ENV_PROXY, "1");
    assert.equal(env.NO_PROXY, "localhost,127.0.0.1,::1");
    assert.deepEqual(deriveProxyEnv({}), {});
  });

  it("纠正失效的 agy 默认模型（gemini-3.8-flash-low / pro-orchestrator）", () => {
    for (const stale of STALE_AGY_MODELS) {
      const result = canonicalizeBackends({ backends: { agy: { defaultModel: stale } } }, withProxy);
      assert.equal(result.backends!.agy!.defaultModel, DEFAULT_AGY_MODEL);
      assert.equal(result.backends!.agy!.defaultEffort, "high");
    }
  });

  it("保留有效的用户自定义模型，不被覆盖", () => {
    const result = canonicalizeBackends({ backends: { agy: { defaultModel: "gemini-4-neon-xhigh" } } }, withProxy);
    assert.equal(result.backends!.agy!.defaultModel, "gemini-4-neon-xhigh");
  });

  it("纠正失效的 grok 默认模型 grok-4.7", () => {
    const result = canonicalizeBackends({ backends: { grok: { defaultModel: "grok-4.7" } } }, withProxy);
    assert.equal(result.backends!.grok!.defaultModel, DEFAULT_GROK_MODEL);
  });

  it("为 agy 与 grok 注入代理，保留既有路由与 codex envFiles 字段", () => {
    const result = canonicalizeBackends({
      backends: { codex: { envFiles: { CLIPROXY_API_KEY: "/x" } } },
      routes: { architect: ["agy", "codex"] },
    }, withProxy);
    assert.equal((result.backends!.agy!.env as Record<string, string>).HTTP_PROXY, PROXY);
    assert.equal((result.backends!.grok!.env as Record<string, string>).HTTPS_PROXY, PROXY);
    assert.deepEqual(result.routes, { architect: ["agy", "codex"] });
    assert.deepEqual(result.backends!.codex!.envFiles, { CLIPROXY_API_KEY: "/x" });
  });

  it("无代理环境下不写入 env，仍纠正模型", () => {
    const result = canonicalizeBackends({ backends: { agy: { defaultModel: "gemini-3.8-flash-low" } } }, {});
    assert.equal(result.backends!.agy!.env, undefined);
    assert.equal(result.backends!.agy!.defaultModel, DEFAULT_AGY_MODEL);
  });

  it("规范化幂等", () => {
    const once = canonicalizeBackends({ backends: { agy: {} } }, withProxy);
    const twice = canonicalizeBackends(once, withProxy);
    assert.deepEqual(twice, once);
  });

  it("仅有 ALL_PROXY 时仍能推导代理，且保留自定义 NO_PROXY", () => {
    const env = deriveProxyEnv({ ALL_PROXY: "http://p:1", NO_PROXY: "example.com" });
    assert.equal(env.HTTPS_PROXY, "http://p:1");
    assert.equal(env.NO_PROXY, "example.com");
  });

  it("模型纠正时不覆盖用户显式 effort", () => {
    const result = canonicalizeBackends(
      { backends: { agy: { defaultModel: "gemini-3.8-flash-low", defaultEffort: "max" } } },
      {},
    );
    assert.equal(result.backends!.agy!.defaultModel, DEFAULT_AGY_MODEL);
    assert.equal(result.backends!.agy!.defaultEffort, "max");
  });

  it("server 参数满足 parseCliFlags：含 --mcp-socket 必配 --http-port，且无死参数 --host", () => {
    const args = buildWorkbuddyServerArgs({
      node: "/usr/bin/node", bundle: "/b/server.mjs",
      socket: "/s/mcp.sock", dataDir: "/d/data", configPath: "/d/backends.json",
      httpPort: 18801,
    });
    assert.ok(args.includes("--share-talent"));
    const portIdx = args.indexOf("--http-port");
    assert.ok(portIdx > 0, "缺少 --http-port，parseCliFlags 会拒绝 --mcp-socket");
    assert.equal(args[portIdx + 1], "18801");
    assert.equal(args[args.indexOf("--host") + 1], "workbuddy");
    assert.ok(args.includes("--mcp-socket"));
    assert.ok(args.includes("--data-dir"));
  });

  it("安装脚本内联 argv 构造与纯函数保持同步（双实现漂移护栏）", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const script = fs.readFileSync(path.join(here, "..", "scripts", "install-workbuddy-plugin.mjs"), "utf8");
    for (const flag of ["--mcp-socket", "--http-port", "--data-dir", "--config", "--share-talent"]) {
      assert.ok(script.includes(`"${flag}"`), `安装脚本缺少必要参数 ${flag}`);
    }
    // 只检查 argv 构造，不误伤注释里的说明文字。
    const argvSource = script.slice(script.indexOf("function buildWorkbuddyServerArgs"), script.indexOf("const staleAgyModels"));
    assert.ok(argvSource.includes('"--host", "workbuddy"'), "常驻服务必须显式选择 WorkBuddy 宿主");
    assert.ok(!/command\("launchctl", \["kickstart"/.test(script), "安装脚本不得自动 kickstart 重启服务");
  });

  it("共享 talent 的 legacy 导入源包含 WorkBuddy 独立库", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const indexSrc = fs.readFileSync(path.join(here, "..", "src", "server", "index.ts"), "utf8");
    assert.ok(indexSrc.includes('"workbuddy", "data", "poly-swarm.db"'),
      "legacyFiles 未纳入 WorkBuddy data-dir，既有花名册不会导入共享库");
  });
});
