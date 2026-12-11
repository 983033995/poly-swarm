/**
 * WorkBuddy 宿主适配的规范化配置逻辑。
 *
 * 从安装脚本抽出的纯函数，便于单测覆盖三端漂移的三个根因：
 *   1. --share-talent 缺失导致 WorkBuddy/Antigravity 实例花名册为 0；
 *   2. 代理 env 缺失导致 agy/grok 无法拉取 known models，任何 --model 被拒；
 *   3. 过时默认模型名（gemini-3.8-flash-low / gemini-pro-orchestrator-* / grok-4.7）被 CLI 拒绝。
 *
 * 本模块只做配置计算，不触碰文件系统与网络。
 */

/** 已知失效的后端模型名；命中即迁移到当前有效模型。 */
export const STALE_AGY_MODELS = new Set([
  "gemini-3.8-flash-low",
  "gemini-3.8-flash-high",
  "gemini-pro-orchestrator",
  "gemini-pro-orchestrator-neon",
]);

export const DEFAULT_AGY_MODEL = "gemini-4-hydrogen-xhigh";
export const DEFAULT_AGY_EFFORT = "high";
export const STALE_GROK_MODEL = "grok-4.7";
export const DEFAULT_GROK_MODEL = "grok-4.6";

/**
 * 由环境变量推导需要透传给 CLI 后端的代理配置。
 * 无代理时返回空对象，避免向直连环境写入无效代理。
 */
export function deriveProxyEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const candidate = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy
    || env.ALL_PROXY || env.all_proxy;
  if (!candidate) return {};
  // 保留用户自己的 NO_PROXY；仅在未提供时回落到本地回环默认值。
  const noProxy = env.NO_PROXY || env.no_proxy || "localhost,127.0.0.1,::1";
  return {
    HTTP_PROXY: candidate,
    HTTPS_PROXY: candidate,
    ALL_PROXY: candidate,
    http_proxy: candidate,
    https_proxy: candidate,
    all_proxy: candidate,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    NODE_USE_ENV_PROXY: "1",
  };
}

export interface BackendsConfig {
  backends?: Record<string, Record<string, unknown>>;
  routes?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * 规范化 backends.json：保留用户既有字段，只补齐代理与有效默认模型。
 * 幂等：对已规范的配置再次调用返回等价结果。
 */
export function canonicalizeBackends(current: BackendsConfig, env?: Record<string, string | undefined>): BackendsConfig {
  const proxy = deriveProxyEnv(env);
  const backends: Record<string, Record<string, unknown>> = { ...(current.backends ?? {}) };
  const routes = { ...(current.routes ?? {}) };

  const agy = { ...(backends.agy ?? {}) };
  if (Object.keys(proxy).length > 0) {
    agy.env = { ...((agy.env as Record<string, unknown>) ?? {}), ...proxy };
  }
  const agyModel = typeof agy.defaultModel === "string" ? agy.defaultModel : "";
  if (!agyModel || STALE_AGY_MODELS.has(agyModel)) {
    agy.defaultModel = DEFAULT_AGY_MODEL;
    // 仅补默认 effort，不覆盖用户显式设置。
    if (agy.defaultEffort === undefined || agy.defaultEffort === null || agy.defaultEffort === "") {
      agy.defaultEffort = DEFAULT_AGY_EFFORT;
    }
  }
  backends.agy = agy;

  const grok = { ...(backends.grok ?? {}) };
  if (Object.keys(proxy).length > 0) {
    grok.env = { ...((grok.env as Record<string, unknown>) ?? {}), ...proxy };
  }
  const grokModel = typeof grok.defaultModel === "string" ? grok.defaultModel : "";
  if (!grokModel || grokModel === STALE_GROK_MODEL) {
    grok.defaultModel = DEFAULT_GROK_MODEL;
  }
  backends.grok = grok;

  return { ...current, backends, routes };
}

/**
 * 构造 WorkBuddy server 的 LaunchAgent 参数。
 * --share-talent 是三端花名册一致的前提，必须始终存在。
 */
export function buildWorkbuddyServerArgs(options: {
  node: string;
  bundle: string;
  socket: string;
  dataDir: string;
  configPath: string;
  httpPort: number;
}): string[] {
  // parseCliFlags（src/server/index.ts:56-57）要求 --mcp-socket 必须配 --http-port。
  // The daemon owns its host identity; the stdio client simply bridges the socket.
  return [
    options.node, options.bundle,
    "--mcp-socket", options.socket,
    "--http-port", String(options.httpPort),
    "--data-dir", options.dataDir,
    "--config", options.configPath,
    "--share-talent", "--host", "workbuddy",
  ];
}
