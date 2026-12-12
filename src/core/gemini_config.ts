/**
 * Gemini App（macOS 桌面主控会话端）宿主适配的规范化配置与 LaunchAgent 组装纯函数。
 *
 * 与 WorkBuddy / Codex 常驻服务架构保持一致：
 *   1. 由用户级 LaunchAgent `com.poly-swarm.gemini` 承载常驻 MCP Socket 与本地 `127.0.0.1:18803` 工作台；
 *   2. 传入 `--share-talent` 共享 `~/.poly-swarm/talent.db` 员工名册与账号公司；
 *   3. 传入 `--host gemini-app` 并固化 `POLY_SWARM_HOST=gemini-app`，使联合定案（`host_plus_one`）
 *      与 HTTP 看板都能准确识别宿主属于 `google` 厂商族；
 *   4. 生成独立的 `mcp.json` 桥接配置片段，不触碰或手改 `~/.gemini/config/config.json`。
 */

export {
  canonicalizeBackends,
  DEFAULT_AGY_EFFORT,
  DEFAULT_AGY_MODEL,
  DEFAULT_GROK_MODEL,
  deriveProxyEnv,
  STALE_AGY_MODELS,
  STALE_GROK_MODEL,
  type BackendsConfig,
} from "./workbuddy_config.js";

export const GEMINI_LAUNCH_AGENT_LABEL = "com.poly-swarm.gemini";
export const GEMINI_DEFAULT_HTTP_PORT = 18803;

const escapePlistXml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * 构造 Gemini App 常驻服务的 LaunchAgent 启动参数。
 * 注意：`--mcp-socket` 必须成对携带 `--http-port`，并显式声明 `--host gemini-app` 与 `--share-talent`。
 */
export function buildGeminiServerArgs(options: {
  node: string;
  bundle: string;
  socket: string;
  dataDir: string;
  configPath: string;
  httpPort: number;
}): string[] {
  return [
    options.node,
    options.bundle,
    "--mcp-socket",
    options.socket,
    "--http-port",
    String(options.httpPort),
    "--data-dir",
    options.dataDir,
    "--config",
    options.configPath,
    "--share-talent",
    "--host",
    "gemini-app",
  ];
}

/**
 * 构造供 Gemini App 本地 MCP 配置挂载的 `--mcp-connect` 轻量桥接条目。
 */
export function buildGeminiMcpBridgeConfig(options: {
  node: string;
  bundle: string;
  socket: string;
}): {
  mcpServers: {
    "poly-swarm": {
      command: string;
      args: [string, "--mcp-connect", string];
    };
  };
} {
  return {
    mcpServers: {
      "poly-swarm": {
        command: options.node,
        args: [options.bundle, "--mcp-connect", options.socket],
      },
    },
  };
}

/**
 * 生成 macOS LaunchAgent plist XML，固化 `POLY_SWARM_HOST=gemini-app` 环境变量。
 */
export function buildGeminiLaunchAgentPlist(options: {
  label?: string;
  argv: readonly string[];
  logOutPath: string;
  logErrPath: string;
}): string {
  const label = options.label ?? GEMINI_LAUNCH_AGENT_LABEL;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${escapePlistXml(label)}</string>
<key>ProgramArguments</key><array>${options.argv.map((arg) => `<string>${escapePlistXml(arg)}</string>`).join("")}</array>
<key>EnvironmentVariables</key><dict>
<key>POLY_SWARM_HOST</key><string>gemini-app</string>
</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>10</integer>
<key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>${escapePlistXml(options.logOutPath)}</string>
<key>StandardErrorPath</key><string>${escapePlistXml(options.logErrPath)}</string>
</dict></plist>
`;
}
