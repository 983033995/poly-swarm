import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { once } from "node:events";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { loadPolySwarmConfig } from "../core/config.js";
import { PolySwarmDB } from "../core/db.js";
import { PolySwarmEngine } from "../core/engine.js";
import { StallWatchdog } from "../core/watchdog.js";
import { startDashboardHttpServer } from "./http.js";
import { createPolySwarmMcpServer } from "./mcp.js";
import { bridgeCodexMcp, listenForCodexMcp } from "./codex_socket.js";

export type McpHost = "antigravity" | "gemini-app" | "codex" | "workbuddy" | "generic";
const VALID_MCP_HOSTS = new Set<McpHost>(["antigravity", "gemini-app", "codex", "workbuddy", "generic"]);

export function resolveMcpHost(explicitHost: McpHost | undefined, mcpSocket?: string): McpHost {
  if (explicitHost) return explicitHost;
  return mcpSocket ? "codex" : "generic";
}

export function buildWorkbenchUrl(port: number, host: McpHost, swarmId?: string): string {
  if (!swarmId) return `http://127.0.0.1:${port}/?surface=global`;
  const pathname = host === "codex" ? "/codex" : "/";
  return `http://127.0.0.1:${port}${pathname}?${new URLSearchParams({ swarm_id: swarmId })}`;
}

export function parseCliFlags(argv: string[]): {
  dataDir: string;
  configPath?: string;
  httpPort?: number;
  mcpSocket?: string;
  mcpConnect?: string;
  shareTalent: boolean;
  host: McpHost;
} {
  let dataDir = path.join(os.homedir(), ".poly-swarm", "data");
  let configPath: string | undefined;
  let httpPort: number | undefined;
  let mcpSocket: string | undefined;
  let mcpConnect: string | undefined;
  let shareTalent = false;
  let explicitHost: McpHost | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i]!;
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--config" && argv[i + 1]) {
      configPath = argv[++i]!;
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
    } else if (arg === "--share-talent") {
      shareTalent = true;
    } else if (arg === "--host") {
      const value = argv[++i];
      if (!value || !VALID_MCP_HOSTS.has(value as McpHost)) {
        throw new Error("--host must be one of: antigravity, gemini-app, codex, workbuddy, generic");
      }
      explicitHost = value as McpHost;
    } else if (arg.startsWith("--host=")) {
      const value = arg.slice("--host=".length);
      if (!VALID_MCP_HOSTS.has(value as McpHost)) {
        throw new Error("--host must be one of: antigravity, gemini-app, codex, workbuddy, generic");
      }
      explicitHost = value as McpHost;
    } else if (arg === "--http-port" && argv[i + 1]) {
      httpPort = Number(argv[++i]!);
    } else if (arg.startsWith("--http-port=")) {
      httpPort = Number(arg.slice("--http-port=".length));
    } else if (arg === "--mcp-socket" || arg === "--mcp-connect") {
      const socketPath = argv[++i];
      if (!socketPath || !path.isAbsolute(socketPath)) throw new Error(`${arg} requires an absolute socket path`);
      if (arg === "--mcp-socket") mcpSocket = socketPath;
      else mcpConnect = socketPath;
    }
  }

  if (httpPort !== undefined && (!Number.isInteger(httpPort) || httpPort < 0 || httpPort > 65535)) {
    throw new Error("--http-port must be an integer from 0 (automatic) to 65535");
  }
  if (mcpSocket && (mcpConnect || httpPort === undefined)) {
    throw new Error("--mcp-socket requires --http-port and cannot be combined with --mcp-connect");
  }
  return {
    dataDir,
    configPath,
    httpPort,
    mcpSocket,
    mcpConnect,
    shareTalent,
    host: resolveMcpHost(explicitHost, mcpSocket),
  };
}

async function main(): Promise<void> {
  const flags = parseCliFlags(process.argv.slice(2));
  if (flags.mcpConnect) {
    bridgeCodexMcp(flags.mcpConnect);
    return;
  }
  if (flags.mcpSocket) process.umask(0o077);
  if (flags.host !== "generic" && !process.env.POLY_SWARM_HOST) {
    process.env.POLY_SWARM_HOST = flags.host;
  }
  const config = loadPolySwarmConfig(flags.configPath);
  const home = os.homedir();
  const codexHome = process.env.CODEX_HOME || path.join(home, ".codex");
  const db = new PolySwarmDB(flags.dataDir, flags.shareTalent ? {
    file: path.join(home, ".poly-swarm", "talent.db"),
    legacyFiles: [
      path.join(codexHome, "poly-swarm", "data", "poly-swarm.db"),
      path.join(home, ".gemini", "antigravity", "plugin_data", "poly-swarm", "poly-swarm.db"),
      // WorkBuddy 与 Gemini App 宿主独立 data-dir 里的花名册也纳入导入，保证多端名册一致。
      // openSharedTalent 内部对路径去重，且 staff_roster 只在初次导入时合并（见 db.ts）。
      path.join(home, ".poly-swarm", "workbuddy", "data", "poly-swarm.db"),
      path.join(home, ".poly-swarm", "gemini-app", "data", "poly-swarm.db"),
    ],
  } : undefined);
  const engine = new PolySwarmEngine({ db, config });
  const watchdog = new StallWatchdog(engine);
  watchdog.start();

  const httpServer =
    flags.httpPort !== undefined
      ? startDashboardHttpServer(engine, flags.httpPort)
      : null;

  const isCodexHost = flags.host === "codex";
  const workbenchUrl = (swarmId?: string | null) => {
    const address = httpServer?.address();
    return typeof address === "object" && address
      ? `${buildWorkbenchUrl(address.port, flags.host, swarmId ?? undefined)}#${new URLSearchParams({ action_token: engine.getUiActionToken() })}`
      : undefined;
  };
  const createMcpServer = () => createPolySwarmMcpServer(engine, workbenchUrl, isCodexHost);
  let socketServer: net.Server | undefined;

  const cleanup = () => {
    watchdog.stop();
    engine.shutdown();
    socketServer?.close();
    httpServer?.close();
    try {
      db.close();
    } catch {
      // ignore close errors during shutdown
    }
  };

  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });

  try {
    if (httpServer) {
      await once(httpServer, "listening");
      const url = workbenchUrl();
      if (url) {
        // The daemon already delivers the full link via MCP. Keep it out of daemon logs.
        console.error(`[poly-swarm] HTTP dashboard listening at ${flags.mcpSocket ? new URL(url).origin : url}`);
      }
    }
    if (flags.mcpSocket) {
      socketServer = await listenForCodexMcp(flags.mcpSocket, createMcpServer);
      const serviceLabel = flags.host === "codex" ? "Codex" : flags.host;
      console.error(`[poly-swarm] ${serviceLabel} service ready (${flags.mcpSocket})`);
    } else {
      await createMcpServer().connect(new StdioServerTransport());
      console.error(`[poly-swarm] MCP server started (dataDir=${flags.dataDir})`);
    }
  } catch (err) {
    cleanup();
    throw err;
  }
}

if (!(globalThis as { __POLY_SWARM_DEFER_SERVER_BOOT__?: boolean }).__POLY_SWARM_DEFER_SERVER_BOOT__) {
  main().catch((err) => {
    console.error("[poly-swarm] fatal error:", err);
    process.exit(1);
  });
}
