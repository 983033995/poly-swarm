import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

// 以下纯函数与 src/core/gemini_config.ts 保持等价；
// 安装脚本为独立 .mjs，内联实现以避免运行时依赖 TS 编译，并由 gemini_config.test.ts 校验无漂移。
function buildGeminiServerArgs({ node, bundle, socket, dataDir, configPath, httpPort }) {
  return [node, bundle, "--mcp-socket", socket, "--http-port", String(httpPort),
    "--data-dir", dataDir, "--config", configPath, "--share-talent", "--host", "gemini-app"];
}
function buildGeminiMcpBridgeConfig({ node, bundle, socket }) {
  return {
    mcpServers: {
      "poly-swarm": {
        command: node,
        args: [bundle, "--mcp-connect", socket],
      },
    },
  };
}
const staleAgyModels = new Set(["gemini-3.8-flash-low", "gemini-3.8-flash-high", "gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"]);
function canonicalizeBackends(current) {
  const candidate = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
    || process.env.ALL_PROXY || process.env.all_proxy;
  const proxy = candidate ? {
    HTTP_PROXY: candidate, HTTPS_PROXY: candidate, ALL_PROXY: candidate,
    http_proxy: candidate, https_proxy: candidate, all_proxy: candidate,
    NO_PROXY: process.env.NO_PROXY || process.env.no_proxy || "localhost,127.0.0.1,::1",
    no_proxy: process.env.NO_PROXY || process.env.no_proxy || "localhost,127.0.0.1,::1",
    NODE_USE_ENV_PROXY: "1",
  } : {};
  const backends = { ...(current.backends ?? {}) };
  const routes = { ...(current.routes ?? {}) };
  const agy = { ...(backends.agy ?? {}) };
  if (Object.keys(proxy).length > 0) agy.env = { ...(agy.env ?? {}), ...proxy };
  if (!agy.defaultModel || staleAgyModels.has(agy.defaultModel)) {
    agy.defaultModel = "gemini-4-hydrogen-xhigh";
    if (agy.defaultEffort === undefined || agy.defaultEffort === null || agy.defaultEffort === "") {
      agy.defaultEffort = "high";
    }
  }
  backends.agy = agy;
  const grok = { ...(backends.grok ?? {}) };
  if (Object.keys(proxy).length > 0) grok.env = { ...(grok.env ?? {}), ...proxy };
  if (!grok.defaultModel || grok.defaultModel === "grok-4.7") grok.defaultModel = "grok-4.6";
  backends.grok = grok;
  return { ...current, backends, routes };
}

/**
 * 为 macOS 端 Gemini App 部署 Poly Swarm 常驻 LaunchAgent 服务（com.poly-swarm.gemini）。
 *
 * 设计要点（对齐 install-workbuddy-plugin.mjs 与仓库硬约束）：
 *   1. 独立端口 18803（避开 Codex 的 18799 与 WorkBuddy 的 18801），仅监听 127.0.0.1；
 *   2. 开启 --share-talent 与 --host gemini-app（并在 plist 注入 POLY_SWARM_HOST=gemini-app），
 *      与 Antigravity / Codex / WorkBuddy 共享 ~/.poly-swarm/talent.db 花名册且正确识别 Google 厂商族；
 *   3. 产出独立的 ~/.poly-swarm/gemini-app/mcp.json 桥接配置与 skills/poly-swarm/SKILL.md，
 *      严禁直接改动 ~/.gemini/config/config.json；
 *   4. 幂等且不自动重启已运行的常驻服务（避免中断在跑成员），已运行时输出手动维护重载命令。
 */

const ROOT = path.resolve(import.meta.dirname, "..");
const home = os.homedir();
const base = path.join(home, ".poly-swarm", "gemini-app");
const runtime = path.join(base, "runtime");
const skillDestDir = path.join(base, "skills", "poly-swarm");
const scriptsDestDir = path.join(base, "scripts");
const mcpConfigPath = path.join(base, "mcp.json");
const launchAgents = path.join(home, "Library", "LaunchAgents");
const label = "com.poly-swarm.gemini";
const plist = path.join(launchAgents, `${label}.plist`);
const domain = `gui/${process.getuid?.()}`;
const socket = path.join(base, "mcp.sock");
const bundle = path.join(runtime, "server.mjs");
const port = "18803";

const DIST_FILES = ["server.mjs", "dashboard.html", "inline-nodes.html", "hook.mjs"];

const json = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
const xml = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const command = (bin, args) => execFileSync(bin, args, { encoding: "utf8", timeout: 25000, stdio: ["ignore", "pipe", "pipe"] });

function isListening(address) {
  return new Promise((resolve) => {
    const client = net.createConnection(address);
    client.once("connect", () => { client.destroy(); resolve(true); });
    client.once("error", () => resolve(false));
    client.setTimeout(500, () => { client.destroy(); resolve(false); });
  });
}

function canonicalBackends(target) {
  let current = {};
  if (fs.existsSync(target)) {
    try { current = JSON.parse(fs.readFileSync(target, "utf8")); } catch { current = {}; }
  }
  return canonicalizeBackends(current);
}

function writePlist(argv) {
  fs.mkdirSync(launchAgents, { recursive: true });
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(label)}</string>
<key>ProgramArguments</key><array>${argv.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
<key>EnvironmentVariables</key><dict>
<key>POLY_SWARM_HOST</key><string>gemini-app</string>
</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>10</integer>
<key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>${xml(path.join(base, "service.out.log"))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(base, "service.log"))}</string>
</dict></plist>\n`;
  fs.writeFileSync(plist, body, { mode: 0o600 });
  command("plutil", ["-lint", plist]);
}

function assemble() {
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  for (const file of DIST_FILES) {
    const from = path.join(ROOT, "dist", file);
    if (!fs.existsSync(from)) throw new Error(`缺少构建产物 ${path.relative(ROOT, from)}，请先执行 pnpm run build`);
    const to = path.join(runtime, file);
    fs.copyFileSync(from, `${to}.next`);
    fs.renameSync(`${to}.next`, to);
  }
  fs.mkdirSync(scriptsDestDir, { recursive: true, mode: 0o700 });
  const workerSource = path.join(ROOT, "scripts", "worker-source.mjs");
  if (fs.existsSync(workerSource)) {
    fs.copyFileSync(workerSource, path.join(scriptsDestDir, "worker-source.mjs"));
  }
  fs.mkdirSync(skillDestDir, { recursive: true, mode: 0o700 });
  const skillSource = path.join(ROOT, "plugin", "skills", "poly-swarm", "SKILL.md");
  if (fs.existsSync(skillSource)) {
    fs.copyFileSync(skillSource, path.join(skillDestDir, "SKILL.md"));
  }
  json(mcpConfigPath, buildGeminiMcpBridgeConfig({
    node: process.execPath,
    bundle,
    socket,
  }));
}

async function main() {
  if (process.platform !== "darwin") throw new Error("Gemini App LaunchAgent installation requires macOS.");
  let running = false;
  try { command("launchctl", ["print", `${domain}/${label}`]); running = true; } catch (err) {
    if (err.status === null) throw err;
  }
  if (!running && await isListening({ host: "127.0.0.1", port: Number(port) })) {
    throw new Error(`The Poly Swarm Gemini App workbench port ${port} is already in use.`);
  }

  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  assemble();
  const configPath = path.join(base, "backends.json");
  json(configPath, canonicalBackends(configPath));

  const argv = buildGeminiServerArgs({
    node: process.execPath,
    bundle,
    socket,
    dataDir: path.join(base, "data"),
    configPath,
    httpPort: Number(port),
  });
  writePlist(argv);

  if (!running) {
    command("launchctl", ["bootstrap", domain, plist]);
    for (let attempt = 0; !(await isListening(socket)); attempt += 1) {
      if (attempt >= 30) throw new Error(`Poly Swarm Gemini service did not start; inspect ${path.join(base, "service.log")}`);
      await delay(200);
    }
  }

  console.error(`[poly-swarm] Gemini App hub: http://127.0.0.1:${port}/?surface=global`);
  console.error(`[poly-swarm] MCP bridge config snippet: ${mcpConfigPath}`);
  console.error(`[poly-swarm] Coordinator SKILL.md: ${path.join(skillDestDir, "SKILL.md")}`);
  console.error("[poly-swarm] shared talent: enabled (--share-talent)");
  if (running) {
    console.error("[poly-swarm] 检测到服务已在运行；新 plist 与运行时产物已写入但未自动重启。");
    console.error("[poly-swarm] 请在空闲维护窗口手动执行以加载新参数（会中断在跑成员）：");
    console.error(`  launchctl bootout ${domain}/${label} && launchctl bootstrap ${domain} ${plist}`);
  }
}

main().catch((err) => { console.error(err.message); process.exitCode = 1; });
