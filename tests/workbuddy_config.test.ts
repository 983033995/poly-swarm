import assert from "node:assert/strict";
import fs from "node:fs";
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
