import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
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
    assert.ok(!/\bconsole\.log\s*\(/.test(script), "严禁使用 console.log");

    const indexSrc = fs.readFileSync(path.join(ROOT, "src", "server", "index.ts"), "utf8");
    assert.ok(
      indexSrc.includes('"gemini-app", "data", "poly-swarm.db"'),
      "legacyFiles 需包含 Gemini App 独立 data-dir 以保证共享花名册导入完整",
    );
  });

  it("PolySwarmEngine 在 gemini-app 数据目录下自动识别 Google 宿主厂商族并参与 host_plus_one 联合定案", () => {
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
      assert.ok(
        preview.council.skipped.every((s) => s.vendor_family !== "google" || s.reason === "same_vendor_as_host" || s.reason === "ineligible"),
      );
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("parseCliFlags 接受 --host gemini-app 且构建根工作台 URL", async () => {
    const g = globalThis as { __POLY_SWARM_DEFER_SERVER_BOOT__?: boolean };
    const prevDefer = g.__POLY_SWARM_DEFER_SERVER_BOOT__;
    g.__POLY_SWARM_DEFER_SERVER_BOOT__ = true;
    try {
      const { parseCliFlags, buildWorkbenchUrl } = await import("../src/server/index.js");
      const sampleSocket = path.join(ROOT, "sample.sock");
      const parsed = parseCliFlags(["--mcp-socket", sampleSocket, "--http-port", "18803", "--host", "gemini-app", "--share-talent"]);
      assert.equal(parsed.host, "gemini-app");
      assert.equal(parsed.httpPort, 18803);
      assert.equal(parsed.shareTalent, true);
      assert.equal(parseCliFlags(["--host=gemini-app"]).host, "gemini-app");
      const wb = new URL(buildWorkbenchUrl(18803, "gemini-app", "sw-gem"));
      assert.equal(wb.pathname, "/");
      assert.equal(wb.searchParams.get("swarm_id"), "sw-gem");
    } finally {
      g.__POLY_SWARM_DEFER_SERVER_BOOT__ = prevDefer;
    }
  });
});
