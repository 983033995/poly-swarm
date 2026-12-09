import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

// 以下两个函数与 src/core/workbuddy_config.ts 的纯函数等价；
// 安装脚本为 .mjs，内联实现以避免运行时依赖 TS 编译，纯函数本身有单测覆盖。
function buildWorkbuddyServerArgs({ node, bundle, socket, dataDir, configPath, httpPort }) {
  return [node, bundle, "--mcp-socket", socket, "--http-port", String(httpPort),
    "--data-dir", dataDir, "--config", configPath, "--share-talent", "--host", "workbuddy"];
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
 * 把 Poly Swarm 组装成 WorkBuddy 本地插件市场，并以 LaunchAgent 常驻服务承载 MCP。
 *
 * 与早期 --auto-bridge 方案（见 feat/workbuddy-host-adaptation）不同，当前 WorkBuddy 宿主
 * 通过插件清单里的 --mcp-connect 桥接到本地 socket；server 进程由 LaunchAgent 独立启动。
 * 因此「共享人才库」「代理」「有效默认模型」三项配置必须落在 server 启动侧：
 *   - --share-talent：让 server 打开 ~/.poly-swarm/talent.db，三端花名册一致；
 *   - 代理 env：agy/grok 需要联网拉取 known models，缺代理会得到 invalid model selection；
 *   - 有效默认模型：过时的 gemini-3.8-flash-low / gemini-pro-orchestrator-* 会被 CLI 拒绝。
 *
 * 脚本幂等：重复执行只更新磁盘产物与 plist，不动宿主 known_marketplaces 状态。
 * 若服务已在运行，新代码在下次重启后生效（与 install-codex-plugin.mjs 一致）。
 */

const ROOT = path.resolve(import.meta.dirname, "..");
const WORKSPACE = path.join(ROOT, "plugin-workbuddy");
const home = os.homedir();
const base = path.join(home, ".poly-swarm", "workbuddy");
const runtime = path.join(base, "runtime");
const marketRoot = path.join(base, "workbuddy-marketplace");
const pluginDir = path.join(marketRoot, "poly-swarm");
const launchAgents = path.join(home, "Library", "LaunchAgents");
const label = "com.poly-swarm.workbuddy";
const plist = path.join(launchAgents, `${label}.plist`);
const domain = `gui/${process.getuid?.()}`;
const socket = path.join(base, "mcp.sock");
const bundle = path.join(runtime, "server.mjs");
const port = "18801"; // 独立端口，避开 Codex 的 18799；--mcp-socket 必须配 --http-port。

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

/** 写入规范的 backends.json：复用可测的纯函数，保留用户既有字段。 */
function canonicalBackends(target) {
  let current = {};
  if (fs.existsSync(target)) {
    try { current = JSON.parse(fs.readFileSync(target, "utf8")); } catch { current = {}; }
  }
  return canonicalizeBackends(current);
}

/** 生成 server 的 LaunchAgent plist：关键是 --share-talent。 */
function writePlist(argv) {
  fs.mkdirSync(launchAgents, { recursive: true });
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${argv.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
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
    if (!fs.existsSync(from)) throw new Error(`缺少构建产物 ${path.relative(ROOT, from)}，请先 pnpm run build`);
    const to = path.join(runtime, file);
    fs.copyFileSync(from, `${to}.next`);
    fs.renameSync(`${to}.next`, to);
  }
  fs.mkdirSync(path.dirname(pluginDir), { recursive: true });
  fs.cpSync(WORKSPACE, pluginDir, { recursive: true, force: true });
  json(path.join(pluginDir, ".mcp.json"), {
    mcpServers: { "poly-swarm": { command: process.execPath, args: [bundle, "--mcp-connect", socket] } },
  });
  const catalog = path.join(marketRoot, ".codebuddy-plugin");
  fs.mkdirSync(catalog, { recursive: true });
  json(path.join(catalog, "marketplace.json"), {
    name: "poly-swarm-local",
    interface: { displayName: "Poly Swarm Local" },
    plugins: [{
      name: "poly-swarm", source: { source: "local", path: "./poly-swarm" },
      policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity",
    }],
  });
}

async function main() {
  if (process.platform !== "darwin") throw new Error("WorkBuddy LaunchAgent installation requires macOS.");
  let running = false;
  try { command("launchctl", ["print", `${domain}/${label}`]); running = true; } catch (err) {
    if (err.status === null) throw err;
  }

  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  assemble();
  const configPath = path.join(base, "backends.json");
  json(configPath, canonicalBackends(configPath));

  // parseCliFlags 要求 --mcp-socket 必须配 --http-port；显式传入 --host workbuddy 区分 Codex 宿主。
  // --share-talent 让 server 打开共享 talent.db，三端花名册一致。
  const argv = buildWorkbuddyServerArgs({
    node: process.execPath, bundle,
    socket, dataDir: path.join(base, "data"), configPath, httpPort: Number(port),
  });
  writePlist(argv);

  // 不自动重启正在运行的宿主服务：kickstart 不重载已改 plist，且会中断会话与在跑成员。
  // 与 install-codex-plugin.mjs 一致，仅在新装时 bootstrap；已运行则提示手动重载。
  if (!running) {
    command("launchctl", ["bootstrap", domain, plist]);
    for (let attempt = 0; !(await isListening(socket)); attempt += 1) {
      if (attempt >= 30) throw new Error(`Poly Swarm did not start; inspect ${path.join(base, "service.log")}`);
      await delay(200);
    }
  }

  console.error(`[poly-swarm] WorkBuddy marketplace: ${marketRoot}`);
  console.error("[poly-swarm] shared talent: enabled (--share-talent)");
  if (running) {
    console.error("[poly-swarm] 检测到服务已在运行；新 plist 已写入但未自动重启。");
    console.error(`[poly-swarm] 请在维护窗口手动执行以加载新参数（会中断当前会话）：`);
    console.error(`  launchctl bootout ${domain}/${label} && launchctl bootstrap ${domain} ${plist}`);
  }
  console.error("[poly-swarm] 在 WorkBuddy 插件管理中添加本地市场并启用 poly-swarm。");
}

main().catch((err) => { console.error(err.message); process.exitCode = 1; });
