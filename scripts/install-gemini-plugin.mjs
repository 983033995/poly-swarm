import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { persistentNodePath, readHostBackendsConfig, writeInitialHostBackendsConfig } from "./host-install-config.mjs";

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
function canonicalizeBackends(current, env = process.env) {
  const candidate = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy
    || env.ALL_PROXY || env.all_proxy;
  const proxy = candidate ? {
    HTTP_PROXY: candidate, HTTPS_PROXY: candidate, ALL_PROXY: candidate,
    http_proxy: candidate, https_proxy: candidate, all_proxy: candidate,
    NO_PROXY: env.NO_PROXY || env.no_proxy || "localhost,127.0.0.1,::1",
    no_proxy: env.NO_PROXY || env.no_proxy || "localhost,127.0.0.1,::1",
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

const label = "com.poly-swarm.gemini";
const port = "18803";

const DIST_FILES = ["server.mjs", "dashboard.html", "inline-nodes.html", "hook.mjs"];

const json = (file, value) => {
  const nextFile = `${file}.next`;
  fs.writeFileSync(nextFile, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(nextFile, 0o600);
  fs.renameSync(nextFile, file);
};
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

function writePlist(paths, argv, runCommand) {
  fs.mkdirSync(paths.launchAgents, { recursive: true });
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
<key>StandardOutPath</key><string>${xml(path.join(paths.base, "service.out.log"))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(paths.base, "service.log"))}</string>
</dict></plist>\n`;
  fs.writeFileSync(paths.plist, body, { mode: 0o600 }); fs.chmodSync(paths.plist, 0o600);
  runCommand("plutil", ["-lint", paths.plist]);
}

function assemble(paths, node) {
  const skillSource = path.join(paths.root, "plugin-gemini", "skills", "poly-swarm", "SKILL.md");
  if (!fs.existsSync(skillSource)) throw new Error("缺少 Gemini App 专用协调技能 SKILL.md，未更新运行时。");
  fs.mkdirSync(paths.runtime, { recursive: true, mode: 0o700 });
  for (const file of DIST_FILES) {
    const from = path.join(paths.root, "dist", file);
    if (!fs.existsSync(from)) throw new Error(`缺少构建产物 ${path.relative(paths.root, from)}，请先执行 pnpm run build`);
    const to = path.join(paths.runtime, file);
    fs.copyFileSync(from, `${to}.next`);
    fs.renameSync(`${to}.next`, to);
  }
  fs.mkdirSync(paths.scriptsDestDir, { recursive: true, mode: 0o700 });
  const workerSource = path.join(paths.root, "scripts", "worker-source.mjs");
  if (fs.existsSync(workerSource)) {
    fs.copyFileSync(workerSource, path.join(paths.scriptsDestDir, "worker-source.mjs"));
  }
  fs.mkdirSync(paths.skillDestDir, { recursive: true, mode: 0o700 });
  fs.copyFileSync(skillSource, path.join(paths.skillDestDir, "SKILL.md"));
  json(paths.mcpConfigPath, buildGeminiMcpBridgeConfig({
    node,
    bundle: paths.bundle,
    socket: paths.socket,
  }));
}

export async function installGeminiPlugin(options) {
  if (!options?.home || !path.isAbsolute(options.home)) throw new Error("An explicit absolute installation home is required.");
  const root = path.resolve(options.root ?? path.resolve(import.meta.dirname, ".."));
  const home = options.home;
  const platform = options.platform ?? process.platform;
  const domain = options.domain ?? `gui/${options.userId ?? process.getuid?.()}`;
  const runCommand = options.runCommand ?? command;
  const listening = options.isListening ?? isListening;
  const wait = options.delay ?? delay;
  const log = options.log ?? console.error;
  const paths = {
    root,
    base: path.join(home, ".poly-swarm", "gemini-app"),
    launchAgents: path.join(home, "Library", "LaunchAgents"),
  };
  Object.assign(paths, {
    runtime: path.join(paths.base, "runtime"),
    skillDestDir: path.join(paths.base, "skills", "poly-swarm"),
    scriptsDestDir: path.join(paths.base, "scripts"),
    mcpConfigPath: path.join(paths.base, "mcp.json"),
    socket: path.join(paths.base, "mcp.sock"),
    plist: path.join(paths.launchAgents, `${label}.plist`),
  });
  paths.bundle = path.join(paths.runtime, "server.mjs");
  const configPath = path.join(paths.base, "backends.json");
  const env = options.env ?? process.env;
  const node = persistentNodePath(process.execPath);

  if (platform !== "darwin") throw new Error("Gemini App LaunchAgent installation requires macOS.");
  let running = false;
  try { runCommand("launchctl", ["print", `${domain}/${label}`]); running = true; } catch (err) {
    if (err.status === null) throw err;
  }
  if (!running && await listening({ host: "127.0.0.1", port: Number(port) })) {
    throw new Error(`The Poly Swarm Gemini App workbench port ${port} is already in use.`);
  }

  const backendConfig = readHostBackendsConfig(configPath, (current) => canonicalizeBackends(current, env));

  fs.mkdirSync(paths.base, { recursive: true, mode: 0o700 });
  assemble(paths, node);
  for (const d of [paths.base, path.join(paths.base, "data"), paths.runtime, paths.scriptsDestDir, path.join(paths.base, "skills"), paths.skillDestDir]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 }); fs.chmodSync(d, 0o700);
  }
  for (const f of [...DIST_FILES.map((x) => path.join(paths.runtime, x)), path.join(paths.scriptsDestDir, "worker-source.mjs"), path.join(paths.skillDestDir, "SKILL.md")]) {
    if (fs.existsSync(f)) fs.chmodSync(f, 0o600);
  }
  if (backendConfig.needsWrite) writeInitialHostBackendsConfig(configPath, backendConfig.config);

  const argv = buildGeminiServerArgs({
    node,
    bundle: paths.bundle,
    socket: paths.socket,
    dataDir: path.join(paths.base, "data"),
    configPath,
    httpPort: Number(port),
  });
  writePlist(paths, argv, runCommand);

  if (!running) {
    runCommand("launchctl", ["bootstrap", domain, paths.plist]);
    for (let attempt = 0; !(await listening(paths.socket)); attempt += 1) {
      if (attempt >= 30) throw new Error(`Poly Swarm Gemini service did not start; inspect ${path.join(paths.base, "service.log")}`);
      await wait(200);
    }
  }

  log(`[poly-swarm] Gemini App hub: http://127.0.0.1:${port}/?surface=global`);
  log(`[poly-swarm] MCP bridge config snippet: ${paths.mcpConfigPath}`);
  log(`[poly-swarm] Coordinator SKILL.md: ${path.join(paths.skillDestDir, "SKILL.md")}`);
  log("[poly-swarm] shared talent: enabled (--share-talent)");
  if (running) {
    log("[poly-swarm] 检测到服务已在运行；新 plist 与运行时产物已写入但未自动重启。");
    log("[poly-swarm] 请在空闲维护窗口手动执行以加载新参数（会中断在跑成员）：");
    log(`  launchctl bootout ${domain}/${label} && launchctl bootstrap ${domain} ${paths.plist}`);
  }
}

const directEntry = process.argv[1] && path.basename(process.argv[1]) === "install-gemini-plugin.mjs" &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (directEntry && !process.env.NODE_TEST_CONTEXT) {
  installGeminiPlugin({ home: os.homedir() }).catch((err) => { console.error(err.message); process.exitCode = 1; });
}
