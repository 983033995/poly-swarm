import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { REAL_BACKEND_IDS } from "../src/core/adapters/registry.js";
import type { DashboardSnapshot } from "../src/shared/types.js";
import {
  registerStudioAssets,
  renderEmployeeAvatarSvg,
  renderMiniOfficeSvg,
} from "../src/ui/avatars_3d.js";
import {
  buildWorkbenchSyncUrl,
  canReturnToSessionFromGlobal,
  effectiveSurface,
  resolveLiveWorkbenchSwarm,
  switchStateToGlobal,
  switchStateToWorkbench,
  type SurfaceSwitchState,
} from "../src/ui/swarm_view_model.js";
import {
  renderAgyCompanyImport,
  renderAdvancedRulesModal,
  renderCompanyEditorModal,
  renderCustomAgentEditorModal,
  renderGlobalHistory,
  renderStaffEditorModal,
  renderTeamCards,
} from "../src/ui/views_global.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpDirs: string[] = [];

function makeShortTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join("/tmp", prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

class MiniMcpClient {
  private readonly proc: ChildProcess;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(bundle: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
    this.proc = spawn(process.execPath, [bundle, ...args], { stdio: ["pipe", "pipe", "pipe"], env });
    this.proc.stdout?.setEncoding("utf8");
    this.proc.stdout?.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message: string } };
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message));
          else entry.resolve(msg.result);
        }
      }
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request '${method}' timed out`));
      }, 10_000);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async close(): Promise<void> {
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      this.proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 120));
    }
  }
}

function makeDummySnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  return {
    surface: "global",
    swarm: null,
    swarms: [],
    plan: null,
    channels: [],
    workers: [],
    board_tail: [],
    backends: [],
    workflows: [],
    usage_totals: {
      key: "total",
      turns: 0,
      input_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 0,
      cost_usd: 0,
      duration_ms: 0,
      tool_calls_count: 0,
      exact_turns: 0,
      hook_turns: 0,
      estimated_turns: 0,
    },
    usage_by_backend: [],
    usage_by_worker: [],
    ui_focus: { swarm_id: null, worker_name: null, tab: "overview", seq: 0, updated_at: 0, workbench_alive: false },
    effective_defaults: {},
    backend_configs: {},
    staff_roster: [],
    companies: [],
    custom_agents: [],
    agy_companies: [],
    generated_at: Date.now(),
    ...overrides,
  };
}

const ZERO_USAGE = {
  ...makeDummySnapshot().usage_totals, uncached_input_tokens: 0, total_input_tokens: 0, cache_hit_rate: null,
  known_cost_usd: 0, estimated_cost_usd: 0, priced_turns: 0, unpriced_turns: 0, avg_output_tps: null, by_backend: [],
};
const mkSwarm = (id: string, status: "active" | "done" | "archived", extra: Record<string, unknown> = {}) => ({
  id, title: `Wave ${id}`, repo_root: "/tmp/repo-a", base_branch: "main", status, plan_json: null, wave_index: 1, created_at: 1, updated_at: 1, ...extra,
});
const mkWave = (id: string, status: "active" | "done", teamId = "tm-1") => ({
  swarm: mkSwarm(id, status, { team_id: teamId }), team_id: teamId, team_name: teamId, team_status: "active" as const,
  is_workflow: false, is_manual_assignment: false, worker_count: 1, active_worker_count: status === "active" ? 1 : 0,
  backends: ["codex" as const], known_cost_usd: 0, priced_turns: 0, unpriced_turns: 0, total_tokens: 0,
  latest_signal: null, last_activity_at: 100, usage: ZERO_USAGE,
});
const mkConv = (conversation_id: string, waves: ReturnType<typeof mkWave>[], bound_team_id = "tm-1") => ({
  conversation_id, title: conversation_id, custom_title: null, host_title: conversation_id, title_source: "host" as const,
  is_current: false, bound_team_id, bound_swarm_id: waves[0]?.swarm.id ?? null, repo_roots: ["/tmp/repo-a"],
  primary_repo_root: "/tmp/repo-a", team_ids: [bound_team_id], wave_count: waves.length, real_wave_count: waves.length,
  workflow_wave_count: 0, worker_count: 1, backends: ["codex" as const], known_cost_usd: 0, priced_turns: 0,
  unpriced_turns: 0, total_tokens: 0, latest_signal: null, last_activity_at: 200, updated_at: 200, usage: ZERO_USAGE, waves,
});

describe("Stage 0 Wave 2 host & UI hardening", () => {
  it("parses explicit --host values, keeps --mcp-socket backward-compatible as codex, and builds host-scoped workbench URLs", async () => {
    const g = globalThis as { __POLY_SWARM_DEFER_SERVER_BOOT__?: boolean };
    const prevDefer = g.__POLY_SWARM_DEFER_SERVER_BOOT__;
    g.__POLY_SWARM_DEFER_SERVER_BOOT__ = true;
    try {
      const { parseCliFlags, buildWorkbenchUrl } = await import("../src/server/index.js");

      assert.equal(parseCliFlags([]).host, "generic");
      assert.equal(parseCliFlags(["--http-port", "18799"]).host, "generic");
      assert.equal(parseCliFlags(["--mcp-socket", "/tmp/a.sock", "--http-port", "18799"]).host, "codex");
      assert.equal(parseCliFlags(["--mcp-socket", "/tmp/a.sock", "--http-port", "18801", "--host", "workbuddy"]).host, "workbuddy");
      assert.equal(parseCliFlags(["--host=antigravity"]).host, "antigravity");
      assert.equal(parseCliFlags(["--host", "codex"]).host, "codex");
      assert.equal(parseCliFlags(["--host=generic", "--mcp-socket", "/tmp/b.sock", "--http-port", "0"]).host, "generic");

      assert.throws(() => parseCliFlags(["--host", "unknown"]), /--host must be one of/);
      assert.throws(() => parseCliFlags(["--host"]), /--host must be one of/);
      assert.throws(() => parseCliFlags(["--host="]), /--host must be one of/);

      assert.equal(buildWorkbenchUrl(18799, "codex", "sw-1"), "http://127.0.0.1:18799/codex?swarm_id=sw-1");
      assert.equal(buildWorkbenchUrl(18801, "workbuddy", "sw-1"), "http://127.0.0.1:18801/?swarm_id=sw-1");
      assert.equal(buildWorkbenchUrl(18802, "antigravity", "sw-1"), "http://127.0.0.1:18802/?swarm_id=sw-1");
      assert.equal(buildWorkbenchUrl(18803, "generic", "sw-1"), "http://127.0.0.1:18803/?swarm_id=sw-1");
      assert.equal(buildWorkbenchUrl(18801, "workbuddy"), "http://127.0.0.1:18801/?surface=global");

      const installScript = fs.readFileSync(path.join(ROOT, "scripts", "install-workbuddy-plugin.mjs"), "utf8");
      assert.ok(installScript.includes('"--host", "workbuddy"'), "WorkBuddy installer must pass --host workbuddy");
    } finally {
      g.__POLY_SWARM_DEFER_SERVER_BOOT__ = prevDefer;
    }
  });

  it("serves non-codex inline UI and root workbench URL when server runs with --host workbuddy and --mcp-socket", async () => {
    const bundle = path.join(ROOT, "dist", "server.mjs");
    assert.ok(fs.existsSync(bundle), "dist/server.mjs must exist before running host hardening tests");

    const dir = makeShortTempDir("psw-wb-");
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const config = path.join(dir, "backends.json");
    fs.writeFileSync(config, JSON.stringify({
      backends: Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])),
    }));
    const socket = path.join(dir, "m.sock");

    const daemon = spawn(
      process.execPath,
      [bundle, "--mcp-socket", socket, "--http-port", "0", "--data-dir", dir, "--config", config, "--host", "workbuddy"],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let client: MiniMcpClient | null = null;
    let second: MiniMcpClient | null = null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      let stderr = "";
      try {
        while (!stderr.includes("workbuddy service ready")) {
          const [chunk] = await once(daemon.stderr!, "data", { signal: controller.signal });
          stderr += chunk.toString();
        }
      } finally {
        clearTimeout(timer);
      }

      client = new MiniMcpClient(bundle, ["--mcp-connect", socket]);
      await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "workbuddy-test", version: "1.0.0" },
      });
      client.notify("notifications/initialized");

      const inlineRes = await client.request("resources/read", {
        uri: "ui://poly-swarm/inline-nodes.html",
      }) as { contents: Array<{ text: string }> };
      assert.equal(inlineRes.contents[0]!.text.includes('id="inline-workbench" hidden'), false);

      const dispatchRes = await client.request("tools/call", {
        name: "poly_swarm_dispatch",
        arguments: {
          conversation_id: "wb-chat-1",
          repo_root: repo,
          title: "wb-test",
          workers: [{
            name: "alpha",
            backend: "mock",
            role: "verifier",
            workspace_mode: "inherit",
            auto_fallback: false,
            brief: '[MOCK:{"text":"ok"}]',
          }],
        },
      }) as { structuredContent?: { workbench_url?: string } };
      const wbUrl = new URL(dispatchRes.structuredContent!.workbench_url!);
      assert.equal(wbUrl.pathname, "/");
      assert.ok(wbUrl.searchParams.get("swarm_id"));
      assert.equal(wbUrl.hash, "", "native WorkBuddy tools must not publish HTTP write credentials in chat");
      second = new MiniMcpClient(bundle, ["--mcp-connect", socket]);
      await second.request("initialize", { protocolVersion: "2024-11-05", capabilities: {},
        clientInfo: { name: "workbuddy-second", version: "1.0.0" } });
      second.notify("notifications/initialized");
      await client.close();
      client = null;
      const id = wbUrl.searchParams.get("swarm_id")!;
      const result = await second.request("tools/call", { name: "poly_swarm",
        arguments: { action: "status", swarm_id: id, conversation_id: "wb-chat-1" } }) as { isError?: boolean; structuredContent?: unknown };
      assert.ok(!result.isError && JSON.stringify(result.structuredContent).includes(id), "second bridge retains the same wave");
    } finally {
      await second?.close();
      await client?.close();
      if (daemon.exitCode === null && daemon.signalCode === null) {
        const exited = once(daemon, "exit");
        daemon.kill("SIGTERM");
        await exited;
      }
    }
  });

  it("removes all inline onclick handlers from views_global modals and delegates scrim hits cleanly", async (t) => {
    const viewsGlobalSrc = fs.readFileSync(path.join(ROOT, "src", "ui", "views_global.ts"), "utf8");
    assert.equal(/\bon[a-z]+\s*=/.test(viewsGlobalSrc), false, "views_global.ts must contain zero inline on*= handlers");

    const snap = makeDummySnapshot();
    const renderedAll = [
      renderCompanyEditorModal(snap, {
        mode: "create", id: "", backend: "codex", name: "Co", profile_dir: "", env_file: "",
        default_model: "", default_effort: "", enabled: true, clearProfileDir: false, clearEnvFile: false,
      }),
      renderCustomAgentEditorModal({
        mode: "create", id: "custom:demo", label: "Demo", command: "demo", args: "", env: "",
        default_model: "", default_effort: "", supports_strict_readonly: true, enabled: true,
        clearArgs: false, clearEnv: false,
      }),
      renderAgyCompanyImport({
        open: true, loading: false, failed: false, saving: false, accounts: [], companies: [], picked: new Set(),
      }),
      renderStaffEditorModal({
        draft: {
          mode: "create", id: "", name: "Aria", title: "Dev", avatar: "aria", backend: "codex",
          model: "", effort: "", role: "author", capability: "author", identity_id: "", bio: "", enabled: true,
        },
        catalog: {},
        busy: false,
        loadingModels: false,
      }),
      renderAdvancedRulesModal(snap, {
        policyEditScope: "global_ui",
        historyBrowsingMode: false,
        savingPolicy: false,
        newIdentityOpen: false,
        expandedIdentityId: null,
        savingBackends: new Set(),
        savingAllConfigs: false,
        backendModels: {},
        modelsLoading: false,
        modelsLoaded: true,
        draft: () => ({ enabled: true, defaultModel: "", defaultEffort: "", customMode: false }),
        saved: () => ({ enabled: true, defaultModel: "", defaultEffort: "", customMode: false }),
        isDirty: () => false,
      }, true),
    ].join("\n");
    assert.equal(renderedAll.includes("onclick="), false);
    assert.ok(renderedAll.includes('data-action="close-company-editor"'));
    assert.ok(renderedAll.includes('data-action="close-custom-agent-editor"'));
    assert.ok(renderedAll.includes('data-action="close-agy-company-import"'));
    assert.ok(renderedAll.includes('data-action="close-staff-modal"'));
    assert.ok(renderedAll.includes('data-action="close-advanced-rules"'));

    // Verify shouldHandleDialogScrimClick + listener lifecycle using one shared app.ts module initialization.
    // (app.ts captures narrow/wide/reducedMotionMedia at module load, so media tracking is installed first.)
    const g = globalThis as Record<string, unknown>;
    const saved = {
      window: g.window,
      document: g.document,
      fetch: g.fetch,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    };

    const realSetTimeout = saved.setTimeout;
    const realClearTimeout = saved.clearTimeout;
    const timers = new Map<number, { delay: number; fn: () => void }>();
    let nextTimerId = 1;
    const flushMicrotasks = async () => {
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => realSetTimeout(r, 0));
      }
    };
    const firePollTimer = async () => {
      const entry = [...timers.entries()].find(([, t]) => t.delay >= 500);
      assert.ok(entry, "expected an armed poll timer");
      timers.delete(entry[0]);
      entry[1].fn();
      await flushMicrotasks();
    };

    const docListeners = new Map<string, Array<{ fn: unknown; capture: boolean }>>();
    const windowListeners = new Map<string, Set<unknown>>();
    const mockButtons = new Map<string, () => Promise<void>>();
    const parseButtons = (html: string, sel: string) => {
      const attr = sel === "[data-action]" ? "data-action" : "data-global-tab";
      const key = sel === "[data-action]" ? "action" : "globalTab";
      for (const k of [...mockButtons.keys()]) if (k.startsWith(`${attr}:`)) mockButtons.delete(k);
      return [...html.matchAll(new RegExp(`<button\\b([^>]*)${attr}="([^"]+)"([^>]*)>`, "g"))].map((m) => {
        const attrs = `${m[1]} ${m[3]}`, val = m[2]!, dataset: Record<string, string> = { [key]: val };
        for (const [a, k] of [["data-swarm-id", "swarmId"], ["data-team-id", "teamId"], ["data-conv-id", "convId"], ["data-section", "section"],
          ["data-native-id", "nativeId"], ["data-mode", "mode"], ["data-turn", "turn"]] as const) {
          const hit = attrs.match(new RegExp(`${a}="([^"]+)"`));
          if (hit) dataset[k] = hit[1]!;
        }
        const fns: Array<(ev: unknown) => unknown> = [];
        const btn = { dataset, classList: { contains: () => false }, addEventListener: (t: string, fn: (ev: unknown) => unknown) => { if (t === "click") fns.push(fn); } };
        const click = async () => { for (const fn of fns) await fn({ target: btn }); };
        if (!mockButtons.has(`${attr}:${val}`)) mockButtons.set(`${attr}:${val}`, click);
        if (dataset.section) mockButtons.set(`${attr}:${val}:${dataset.section}`, click);
        if (dataset.mode) mockButtons.set(`${attr}:${val}:${dataset.mode}`, click);
        return btn;
      });
    };
    const clickRendered = async (attr: "data-action" | "data-global-tab", val: string) => {
      const fn = mockButtons.get(`${attr}:${val}`);
      assert.ok(fn, `Expected [${attr}="${val}"]`);
      await fn();
      await flushMicrotasks();
    };
    const mediaListeners = new Map<string, Set<unknown>>();
    const makeMediaList = (query: string) => {
      let set = mediaListeners.get(query);
      if (!set) {
        set = new Set<unknown>();
        mediaListeners.set(query, set);
      }
      return {
        matches: false,
        media: query,
        addEventListener: (type: string, fn: unknown) => {
          if (type === "change") set.add(fn);
        },
        removeEventListener: (type: string, fn: unknown) => {
          if (type === "change") set.delete(fn);
        },
      };
    };

    const mockRoot = {
      innerHTML: "",
      hidden: false,
      dataset: {} as Record<string, string>,
      querySelectorAll: () => [],
    };
    const mockDocument = {
      visibilityState: "visible",
      activeElement: null,
      documentElement: {
        dataset: {} as Record<string, string>,
        lang: "",
        classList: { toggle: () => {}, contains: () => false },
        toggleAttribute: () => {},
      },
      getElementById: (id: string) => (id === "root" ? mockRoot : null),
      querySelector: () => null,
      querySelectorAll: (selector: string) =>
        selector === "[data-action]" || selector === "[data-global-tab], [data-hr-section]"
          ? parseButtons(mockRoot.innerHTML, selector)
          : [],
      addEventListener: (type: string, fn: unknown, opts?: boolean | { capture?: boolean }) => {
        const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
        const list = docListeners.get(type) ?? [];
        list.push({ fn, capture });
        docListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: unknown, opts?: boolean | { capture?: boolean }) => {
        const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
        const list = docListeners.get(type) ?? [];
        docListeners.set(type, list.filter((entry) => !(entry.fn === fn && entry.capture === capture)));
      },
    };

    const mockSetTimeout = ((fn: () => void, ms = 0) => {
      const id = nextTimerId++;
      timers.set(id, { delay: ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    const mockClearTimeout = ((id: unknown) => {
      timers.delete(Number(id));
    }) as typeof clearTimeout;

    const replaceCalls: string[] = [];
    const postHeadersFromApp: Array<{ url: string; headers: Record<string, string> }> = [];
    const makeMockLocation = (search: string, hash = "") => {
      const location = { origin: "http://127.0.0.1:4100", pathname: "/", search, hash };
      Object.defineProperty(location, "href", {
        get: () => `${location.origin}${location.pathname}${location.search}${location.hash}`,
      });
      return location;
    };
    const mockHistory = {
      state: null as unknown,
      replaceState: (s: unknown, _t: string, u: string | URL) => {
        mockHistory.state = s;
        const raw = String(u);
        replaceCalls.push(raw);
        const p = new URL(raw, "http://127.0.0.1:4100");
        Object.assign(mockWindow.location as Record<string, string>, { pathname: p.pathname, search: p.search, hash: p.hash });
      },
    };
    const mockWindow: Record<string, unknown> = {
      location: makeMockLocation("?surface=global"),
      history: mockHistory,
      matchMedia: (q: string) => makeMediaList(q),
      setTimeout: mockSetTimeout,
      clearTimeout: mockClearTimeout,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
      addEventListener: (type: string, fn: unknown) => {
        const listeners = windowListeners.get(type) ?? new Set<unknown>();
        listeners.add(fn);
        windowListeners.set(type, listeners);
      },
      removeEventListener: (type: string, fn: unknown) => {
        windowListeners.get(type)?.delete(fn);
      },
    };
    mockWindow.parent = mockWindow;

    let dashboardFetchCount = 0;
    const dashboardTitles: string[] = [];
    const dashboardRequests: string[] = [];
    let forceDashboardMode: "normal" | "bidirectional_global" = "normal";

    try {
      g.window = mockWindow;
      g.document = mockDocument;
      globalThis.setTimeout = mockSetTimeout;
      globalThis.clearTimeout = mockClearTimeout;
      g.fetch = async (url: unknown, init?: RequestInit) => {
        const u = String(url);
        if (init?.method === "POST") {
          postHeadersFromApp.push({ url: u, headers: (init.headers as Record<string, string>) ?? {} });
        }
        if (u.startsWith("/api/preferences")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ui_preferences: { language: "zh-CN", theme: "dark", animatedAvatars: true, showOfficeBanner: true, autoCollapseBannerNarrow: true } }),
            text: async () => "{}",
          };
        }
        if (u.startsWith("/api/backend-models")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ models: {} }),
            text: async () => "{}",
          };
        }
        if (u.startsWith("/api/dashboard")) {
          dashboardFetchCount += 1;
          dashboardRequests.push(u);
          if (forceDashboardMode === "bidirectional_global") {
            const parsedUrl = new URL(u, "http://127.0.0.1:4100");
            const reqSwarmId = parsedUrl.searchParams.get("swarm_id");
            const isWb = parsedUrl.searchParams.get("surface") === "workbench" || Boolean(reqSwarmId);
            const activeSwarm = mkSwarm("sw-live-1", "active", { team_id: "tm-live-1" });
            return {
              ok: true,
              status: 200,
              json: async () => makeDummySnapshot({
                surface: isWb ? "workbench" : "global",
                swarm: isWb && reqSwarmId === "sw-live-1" ? activeSwarm : null,
                swarms: [activeSwarm],
                team: isWb ? {
                  id: "tm-live-1", name: "Live Team 1", goal: null, repo_root: "/tmp/repo-a",
                  status: "active", active_swarm_id: "sw-live-1", created_at: 1, updated_at: 1,
                } : null,
                conversation_archives: {
                  sessions: [mkConv("conv-live-1", [mkWave("sw-live-1", "active", "tm-live-1")], "tm-live-1")],
                  unassigned_waves: [], total_sessions: 1, total_unassigned: 0,
                },
              }),
              text: async () => "{}",
            };
          }
          const title = dashboardTitles.shift() ?? `Global Fetch #${dashboardFetchCount}`;
          return {
            ok: true,
            status: 200,
            json: async () => makeDummySnapshot({
              surface: "global",
              ui_build_id: `build-dash-${dashboardFetchCount}`,
              swarms: [{ id: `sw-${dashboardFetchCount}`, title, repo_root: "/tmp", base_branch: "main", status: "active", plan_json: null, wave_index: 1, created_at: 1, updated_at: 1 }],
            }),
            text: async () => "{}",
          };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
      };

      const {
        shouldHandleDialogScrimClick,
        startDashboard,
        openEmbeddedWorkbench,
        disposeEmbeddedWorkbench,
        formatBuildMismatchBanner,
      } = await import("../src/ui/app.js");

      const makeEl = (classes: string[], closestMatch: unknown) => ({
        classList: { contains: (c: string) => classes.includes(c) },
        closest: () => closestMatch,
      }) as unknown as Element;

      const scrim = makeEl(["drawer-scrim", "staff-modal-scrim"], null);
      const insideModal = makeEl(["input-sm"], { role: "dialog" });
      const closeBtn = makeEl(["btn", "btn-icon"], { role: "dialog" });
      const textInsideModal = { parentElement: insideModal } as unknown as EventTarget;

      assert.equal(shouldHandleDialogScrimClick(scrim, scrim), true);
      assert.equal(shouldHandleDialogScrimClick(scrim, insideModal), false);
      assert.equal(shouldHandleDialogScrimClick(scrim, textInsideModal), false);
      assert.equal(shouldHandleDialogScrimClick(scrim, closeBtn), false);
      assert.equal(shouldHandleDialogScrimClick(closeBtn, closeBtn), true);

      // Version mismatch checks (!== in both directions)
      assert.equal(formatBuildMismatchBanner("20261209000001", "20261209000001", "zh-CN"), null);
      assert.equal(formatBuildMismatchBanner("20261209000001", "dev", "zh-CN"), null);
      assert.equal(formatBuildMismatchBanner(undefined, "20261209000001", "zh-CN"), null);
      const serverNewer = formatBuildMismatchBanner("20261209000002", "20261209000001", "zh-CN");
      assert.ok(serverNewer && serverNewer.includes("重新打开面板"));
      const panelNewer = formatBuildMismatchBanner("20261209000000", "20261209000001", "zh-CN");
      assert.ok(panelNewer && panelNewer.includes("重启"));
      const panelNewerEn = formatBuildMismatchBanner("20261209000000", "20261209000001", "en");
      assert.ok(panelNewerEn && panelNewerEn.includes("Restart"));

      dashboardTitles.push("Session1-Initial", "Session1-Poll", "Session2-Initial", "Session2-Poll");
      await startDashboard();
      assert.equal(dashboardFetchCount, 1);
      assert.equal(windowListeners.get("hashchange")?.size, 1);
      assert.equal(docListeners.get("visibilitychange")?.length, 1);
      assert.equal(docListeners.get("keydown")?.length, 1);
      assert.equal(docListeners.get("wheel")?.length, 1);
      assert.equal(docListeners.get("touchmove")?.length, 1);
      assert.equal(docListeners.get("scroll")?.length, 1);
      assert.equal(docListeners.get("scroll")?.[0]?.capture, true);
      assert.equal(mediaListeners.get("(max-width: 479px)")?.size, 1);
      assert.equal(mediaListeners.get("(min-width: 960px)")?.size, 1);
      assert.equal(mediaListeners.get("(prefers-color-scheme: light)")?.size, 1);
      assert.equal(mediaListeners.get("(prefers-reduced-motion: reduce)")?.size, 1);

      // A Gemini browser handoff can add the action token after this HTTP page is already running.
      // The hashchange must capture it, scrub the fragment, and authorize the next write.
      const handedOffToken = "c".repeat(48);
      mockWindow.location = makeMockLocation("?surface=global", `#action_token=${handedOffToken}`);
      for (const listener of windowListeners.get("hashchange") ?? []) {
        (listener as (event: Event) => void)({ type: "hashchange" } as Event);
      }
      assert.equal((mockWindow.location as { hash: string }).hash, "");
      assert.equal(replaceCalls.at(-1), "http://127.0.0.1:4100/?surface=global");
      await clickRendered("data-action", "toggle-language");
      assert.equal(postHeadersFromApp.at(-1)?.url, "/api/preferences");
      assert.equal(postHeadersFromApp.at(-1)?.headers["X-Poly-Swarm-Action-Token"], handedOffToken);

      await firePollTimer();
      assert.equal(dashboardFetchCount, 2);

      disposeEmbeddedWorkbench();
      assert.equal(timers.size, 0, "dispose must cancel active poll timers");
      assert.equal(windowListeners.get("hashchange")?.size ?? 0, 0);
      assert.equal(docListeners.get("visibilitychange")?.length ?? 0, 0);
      assert.equal(docListeners.get("keydown")?.length ?? 0, 0);
      assert.equal(docListeners.get("wheel")?.length ?? 0, 0);
      assert.equal(docListeners.get("touchmove")?.length ?? 0, 0);
      assert.equal(docListeners.get("scroll")?.length ?? 0, 0);
      assert.equal(mediaListeners.get("(max-width: 479px)")?.size ?? 0, 0);
      assert.equal(mediaListeners.get("(min-width: 960px)")?.size ?? 0, 0);
      assert.equal(mediaListeners.get("(prefers-color-scheme: light)")?.size ?? 0, 0);
      assert.equal(mediaListeners.get("(prefers-reduced-motion: reduce)")?.size ?? 0, 0);

      // Re-enter startDashboard after dispose: scheduler must rebuild, fetch fresh snapshot,
      // keep periodic polling alive, and register exactly 1 copy of each listener.
      await startDashboard();
      assert.equal(dashboardFetchCount, 3);
      assert.equal(windowListeners.get("hashchange")?.size, 1);
      assert.ok(mockRoot.innerHTML.includes("build-dash-3"), "re-entered startDashboard must render fresh snapshot");
      assert.equal(docListeners.get("keydown")?.length, 1);
      assert.equal(mediaListeners.get("(prefers-color-scheme: light)")?.size, 1);
      await firePollTimer();
      assert.equal(dashboardFetchCount, 4);
      assert.ok(mockRoot.innerHTML.includes("build-dash-4"), "re-entered startDashboard follow-up poll must render updated snapshot");
      disposeEmbeddedWorkbench();
      assert.equal(timers.size, 0);

      // Embedded workbench reentry + swarm switch + stale in-flight isolation:
      // 1) Start embedded open on sw-old with an unresolved in-flight dashboard call.
      // 2) Dispose while sw-old is still in flight.
      // 3) Reopen embedded on sw-new -> must fetch & render sw-new immediately.
      // 4) Resolve stale sw-old response -> must NOT overwrite sw-new!
      // 5) Fire follow-up poll timer -> must continue polling sw-new and update UI.
      let resolveStaleOld!: (res: unknown) => void;
      const staleOldPromise = new Promise((resolve) => { resolveStaleOld = resolve; });
      const embeddedCalls: Array<{ name: string; swarm_id?: string }> = [];
      let swNewPolls = 0;

      const makeMockEmbeddedApp = () => ({
        getHostContext: () => ({ theme: "dark" as const }),
        callServerTool: async ({ name, arguments: args }: { name: string; arguments?: Record<string, unknown> }) => {
          if (name === "app_preferences") {
            return {
              isError: false,
              content: [],
              structuredContent: {
                ui_preferences: {
                  language: "zh-CN", theme: "dark", animatedAvatars: true,
                  showOfficeBanner: true, autoCollapseBannerNarrow: true,
                },
              },
            };
          }
          if (name === "app_get_dashboard") {
            const targetSwarm = typeof args?.swarm_id === "string" ? args.swarm_id : undefined;
            embeddedCalls.push({ name, swarm_id: targetSwarm });
            if (targetSwarm === "sw-old") {
              return await staleOldPromise;
            }
            swNewPolls += 1;
            const title = swNewPolls === 1 ? "Swarm New Initial" : `Swarm New Poll ${swNewPolls}`;
            return {
              isError: false,
              content: [],
              structuredContent: makeDummySnapshot({
                surface: "workbench",
                swarm: {
                  id: "sw-new",
                  title,
                  repo_root: "/tmp",
                  base_branch: "main",
                  status: "active",
                  plan_json: null,
                  wave_index: 1,
                  created_at: 1,
                  updated_at: 1,
                },
              }),
            };
          }
          return { isError: false, content: [], structuredContent: {} };
        },
      });

      const mockApp = makeMockEmbeddedApp() as unknown as Parameters<typeof openEmbeddedWorkbench>[0]["app"];
      const openOldPromise = openEmbeddedWorkbench({ app: mockApp, rootId: "root", swarmId: "sw-old" });
      await flushMicrotasks();
      assert.ok(embeddedCalls.some((c) => c.swarm_id === "sw-old"));

      disposeEmbeddedWorkbench();
      assert.equal(timers.size, 0);

      await openEmbeddedWorkbench({ app: mockApp, rootId: "root", swarmId: "sw-new" });
      assert.equal(swNewPolls, 1);
      assert.ok(mockRoot.innerHTML.includes("Swarm New Initial"), "Re-entered embedded workbench must render sw-new snapshot");
      assert.equal(docListeners.get("keydown")?.length, 1);
      assert.equal(docListeners.get("scroll")?.length, 1);
      assert.equal(mediaListeners.get("(prefers-color-scheme: light)")?.size, 1);

      // Late stale response from sw-old must be dropped cleanly.
      resolveStaleOld({
        isError: false,
        content: [],
        structuredContent: makeDummySnapshot({
          surface: "workbench",
          swarm: {
            id: "sw-old",
            title: "Stale Old Swarm Should Never Render",
            repo_root: "/tmp",
            base_branch: "main",
            status: "active",
            plan_json: null,
            wave_index: 1,
            created_at: 1,
            updated_at: 1,
          },
        }),
      });
      await openOldPromise;
      await flushMicrotasks();
      assert.equal(mockRoot.innerHTML.includes("Stale Old Swarm Should Never Render"), false);
      assert.ok(mockRoot.innerHTML.includes("Swarm New Initial"));

      // Follow-up polling continues for sw-new after reentry.
      await firePollTimer();
      assert.equal(swNewPolls, 2);
      assert.ok(mockRoot.innerHTML.includes("Swarm New Poll 2"));

      disposeEmbeddedWorkbench();
      assert.equal(timers.size, 0);
      assert.equal(docListeners.get("visibilitychange")?.length ?? 0, 0);
      assert.equal(docListeners.get("keydown")?.length ?? 0, 0);
      assert.equal(docListeners.get("wheel")?.length ?? 0, 0);
      assert.equal(docListeners.get("touchmove")?.length ?? 0, 0);
      assert.equal(docListeners.get("scroll")?.length ?? 0, 0);
      assert.equal(mediaListeners.get("(max-width: 479px)")?.size ?? 0, 0);
      assert.equal(mediaListeners.get("(min-width: 960px)")?.size ?? 0, 0);
      assert.equal(mediaListeners.get("(prefers-color-scheme: light)")?.size ?? 0, 0);
      assert.equal(mediaListeners.get("(prefers-reduced-motion: reduce)")?.size ?? 0, 0);

      // Standalone MCP session isolation (WORKBENCH-STALE-MCP-CALLBACK):
      // Start MCP session A with delayed connect(), queue a pre-connect tool result, dispose A,
      // then start MCP session B. Delayed connect(), ontoolinput, ontoolresult, onhostcontextchanged,
      // and onteardown from A must NOT corrupt or tear down B, and B must continue polling.
      type StandaloneMockApp = {
        connect: () => Promise<void>;
        getHostContext: () => Record<string, unknown>;
        getHostCapabilities: () => Record<string, unknown>;
        callServerTool: (req: { name: string; arguments?: Record<string, unknown> }) => Promise<unknown>;
        ontoolinput?: (ev: { arguments?: Record<string, unknown> }) => void;
        ontoolresult?: (res: unknown) => void;
        ontoolcancelled?: () => void;
        onhostcontextchanged?: (ctx: Record<string, unknown>) => void;
        onteardown?: () => Promise<Record<string, unknown>>;
      };

      let resolveConnectA!: () => void;
      const connectAPromise = new Promise<void>((resolve) => { resolveConnectA = resolve; });
      let appADashboardCalls = 0;
      let appBDashboardCalls = 0;
      let appAContextReads = 0;

      const appA: StandaloneMockApp = {
        connect: () => connectAPromise,
        getHostContext: () => {
          appAContextReads += 1;
          return { theme: "dark", conversationId: "conv-stale-A" };
        },
        getHostCapabilities: () => ({ canSendMessage: true }),
        callServerTool: async ({ name }) => {
          if (name === "app_preferences") {
            return { isError: false, content: [], structuredContent: { ui_preferences: { language: "zh-CN", theme: "dark", animatedAvatars: true, showOfficeBanner: true, autoCollapseBannerNarrow: true } } };
          }
          appADashboardCalls += 1;
          return {
            isError: false,
            content: [],
            structuredContent: makeDummySnapshot({
              surface: "workbench",
              swarm: { id: "sw-stale-A", title: "Stale A RPC", repo_root: "/tmp/a", base_branch: "main", status: "active", plan_json: null, wave_index: 1, created_at: 1, updated_at: 1 },
            }),
          };
        },
      };

      const appB: StandaloneMockApp = {
        connect: async () => {},
        getHostContext: () => ({ theme: "light", conversationId: "conv-active-B" }),
        getHostCapabilities: () => ({ canSendMessage: true }),
        callServerTool: async ({ name }) => {
          if (name === "app_preferences") {
            return { isError: false, content: [], structuredContent: { ui_preferences: { language: "zh-CN", theme: "light", animatedAvatars: true, showOfficeBanner: true, autoCollapseBannerNarrow: true } } };
          }
          if (name === "app_get_dashboard") {
            appBDashboardCalls += 1;
            const title = appBDashboardCalls === 1 ? "MCP Session B Initial" : `MCP Session B Poll ${appBDashboardCalls}`;
            return {
              isError: false,
              content: [],
              structuredContent: makeDummySnapshot({
                surface: "workbench",
                active_conversation_id: "conv-active-B",
                swarm: { id: "sw-active-B", title, repo_root: "/tmp/b", base_branch: "main", status: "active", plan_json: null, wave_index: 1, created_at: 1, updated_at: 1 },
              }),
            };
          }
          return { isError: false, content: [], structuredContent: {} };
        },
      };

      type InjectedApp = Parameters<typeof startDashboard>[1];
      const startAPromise = startDashboard(undefined, appA as unknown as InjectedApp);
      await flushMicrotasks();
      // Queue a pre-connect snapshot on A while A.connect() is still pending.
      appA.ontoolresult?.({
        isError: false,
        content: [],
        structuredContent: makeDummySnapshot({
          surface: "workbench",
          swarm: { id: "sw-stale-A", title: "Stale A Pending", repo_root: "/tmp/a", base_branch: "main", status: "active", plan_json: null, wave_index: 1, created_at: 1, updated_at: 1 },
        }),
      });

      disposeEmbeddedWorkbench();

      // Start session B cleanly while A is disposed and A.connect() still hasn't resolved.
      await startDashboard(undefined, appB as unknown as InjectedApp);
      assert.equal(appBDashboardCalls, 1);
      assert.ok(mockRoot.innerHTML.includes("MCP Session B Initial"));
      assert.equal(timers.size, 1, "B must have an armed poll timer");

      // Now trigger delayed A.connect() completion, late callbacks, and late teardown:
      resolveConnectA();
      await startAPromise;
      await flushMicrotasks();
      assert.equal(appAContextReads, 0, "stale connect() continuation must not read A host context");
      assert.equal(appADashboardCalls, 0, "stale connect() continuation must not poll for A");

      appA.ontoolinput?.({ arguments: { swarm_id: "sw-stale-A", surface: "global" } });
      appA.ontoolresult?.({
        isError: false,
        content: [],
        structuredContent: makeDummySnapshot({
          surface: "workbench",
          swarm: { id: "sw-stale-A", title: "Stale A Late Result", repo_root: "/tmp/a", base_branch: "main", status: "active", plan_json: null, wave_index: 1, created_at: 1, updated_at: 1 },
        }),
      });
      appA.onhostcontextchanged?.({ conversationId: "conv-hijack-A", repoRoot: "/tmp/hijack", theme: "dark" });
      await appA.onteardown?.();
      await flushMicrotasks();

      assert.equal(mockRoot.innerHTML.includes("Stale A"), false, "stale A callbacks must never render into B");
      assert.ok(mockRoot.innerHTML.includes("MCP Session B Initial"));
      assert.equal(appBDashboardCalls, 1, "stale A host context change must not trigger extra B fetches");
      assert.equal(timers.size, 1, "stale A onteardown must NOT cancel B's poll timer");
      assert.equal(docListeners.get("keydown")?.length, 1, "stale A onteardown must NOT remove B's listeners");

      // B continues polling normally after all stale A events fired.
      await firePollTimer();
      assert.equal(appBDashboardCalls, 2);
      assert.ok(mockRoot.innerHTML.includes("MCP Session B Poll 2"));

      const resize = async (width: number, height: number) => {
        Object.assign(mockWindow, { innerWidth: width, innerHeight: height });
        for (const fn of windowListeners.get("resize") ?? []) (fn as () => void)();
        await flushMicrotasks();
      };
      await resize(0, 480);
      await resize(320, 0);
      assert.equal(timers.size, 0, "zero-sized MCP panel should not poll even if visible");
      assert.equal(appBDashboardCalls, 2);
      await resize(320, 480);
      await resize(321, 481);
      assert.equal(appBDashboardCalls, 3, "resume once, not on every resize");
      assert.equal(timers.size, 1);

      await t.test("a late plan start cannot override a wave selected before its snapshot arrives", async () => {
        const targets: string[] = [];
        const starts: Array<(id: string) => void> = [];
        const reply = (structuredContent: unknown) => ({ isError: false, content: [], structuredContent });
        const dashboard = (id: string) => reply(makeDummySnapshot({
          surface: "workbench", active_conversation_id: "conv-active-B", swarm: mkSwarm(id, "active"),
        }));
        appB.callServerTool = async ({ name, arguments: args }) => {
          if (name === "app_development_plan") {
            if (args?.op === "start") return new Promise(resolve => {
              starts.push(id => resolve(reply({ state: "running", run_id: id, swarm_id: id, tasks: [] })));
            });
            if (args?.op === "preview") return reply({ state: "ready", preview_id: "a".repeat(64), tasks: [] });
            return reply({ state: "idle" });
          }
          if (name === "poly_deliverable_workflow") return { isError: true, content: [] };
          if (name === "app_get_dashboard" || name === "app_focus_worker") {
            const id = String(args?.swarm_id);
            targets.push(id);
            if (name === "app_get_dashboard") return dashboard(id);
          }
          return reply({});
        };
        const preview = async () => {
          await clickRendered("data-action", "set-flow-section:workflow");
          await clickRendered("data-action", "dev-plan-open");
          await clickRendered("data-action", "dev-plan-preview");
        };
        appB.ontoolinput?.({ arguments: { tab: "graph" } });
        await firePollTimer();
        await preview();
        const pending = clickRendered("data-action", "dev-plan-start");
        await flushMicrotasks();
        assert.equal(starts.length, 1);
        appB.ontoolinput?.({ arguments: { swarm_id: "sw-selected-C", tab: "graph" } });
        starts[0]!("sw-late");
        await pending;
        assert.ok(!targets.includes("sw-late"), "must not focus or poll the stale start's new wave");
        await firePollTimer();
        assert.equal(targets.at(-1), "sw-selected-C");

        // An ordinary refresh of the same wave must not invalidate its own start.
        await preview();
        const current = clickRendered("data-action", "dev-plan-start");
        await flushMicrotasks();
        assert.equal(starts.length, 2);
        appB.ontoolresult?.(dashboard("sw-selected-C"));
        starts[1]!("sw-current");
        await current;
        assert.equal(targets.at(-1), "sw-current");
      });

      await t.test("loads native messages only on demand and discards late pages on close or wave switch", async () => {
        const pending: Array<(text: string) => void> = [];
        const reply = (structuredContent: unknown) => ({ isError: false, content: [], structuredContent });
        let count = 1;
        let wave = "sw-current";
        const dashboard = () => reply(makeDummySnapshot({
          surface: "workbench", active_conversation_id: "conv-active-B", swarm: mkSwarm(wave, "active"),
          native: { host: "codex", observing: true, can_manage: false, truncated: false,
            totals: { executions: 1, known_tokens: null, unknown_exec_count: 1, exact_exec_count: 0, reported_tokens: null },
            executions: [{ id: "native-exec", name: "Native reader", agent_id: "reader", host: "codex", parent_agent_id: null,
              staff_id: null, origin: "delegated", state: "running", source: "self_report", requested_model: null, actual_model: null,
              started_at: 1000, updated_at: 2000, ended_at: null, model_requests: 0, tool_calls: 0, events: [], controls: [],
              usage: { known_tokens: null, reported_tokens: null, inclusive_tokens: null, accuracy: "unknown" }, message_count: count }],
          },
        }));
        appB.callServerTool = async ({ name, arguments: args }) => {
          if (name === "app_get_dashboard") return dashboard();
          if (name === "app_native_messages") {
            assert.deepEqual(args, { swarm_id: wave, execution_id: "native-exec" });
            return new Promise(resolve => pending.push(text => resolve(reply({ next_before: null, messages: [
              { row_id: 1, event_id: "e", turn_id: "t", kind: "reply", source: "self_report", created_at: 1000, text },
            ] }))));
          }
          return reply({});
        };
        const refresh = async () => {
          appB.ontoolinput?.({ arguments: { swarm_id: wave, tab: "overview" } });
          appB.ontoolresult?.(dashboard());
          await flushMicrotasks();
        };
        await refresh();
        assert.equal(pending.length, 0);
        await clickRendered("data-action", "open-native-detail");
        assert.equal(pending.length, 1);
        await clickRendered("data-action", "close-native-detail");
        await clickRendered("data-action", "open-native-detail");
        pending[0]!("stale body");
        pending[1]!("current body");
        await flushMicrotasks();
        assert.match(mockRoot.innerHTML, /current body/);
        assert.doesNotMatch(mockRoot.innerHTML, /stale body/);
        await clickRendered("data-action", "native-tab:trace");
        assert.doesNotMatch(mockRoot.innerHTML, /current body/);
        await clickRendered("data-action", "native-tab:chat");
        assert.match(mockRoot.innerHTML, /current body/);
        assert.equal(pending.length, 2, "tab switching must not fetch the same page twice");
        count++;
        await refresh();
        assert.equal(pending.length, 3, "a new message refreshes the open conversation");
        wave = "sw-after-native";
        await refresh();
        pending[2]!("late prior wave");
        await flushMicrotasks();
        assert.doesNotMatch(mockRoot.innerHTML, /late prior wave|current body|native-detail-scrim/);
        assert.equal(pending.length, 3);
      });

      // B's own teardown cleanly disposes B.
      await appB.onteardown?.();
      assert.equal(windowListeners.get("resize")?.size ?? 0, 0);
      await resize(0, 0);
      await resize(400, 600);
      assert.equal(timers.size, 0);
      assert.equal(docListeners.get("visibilitychange")?.length ?? 0, 0);
      assert.equal(docListeners.get("keydown")?.length ?? 0, 0);
      assert.equal(docListeners.get("wheel")?.length ?? 0, 0);
      assert.equal(docListeners.get("touchmove")?.length ?? 0, 0);
      assert.equal(docListeners.get("scroll")?.length ?? 0, 0);
      assert.equal(mediaListeners.get("(max-width: 479px)")?.size ?? 0, 0);
      assert.equal(mediaListeners.get("(min-width: 960px)")?.size ?? 0, 0);
      assert.equal(mediaListeners.get("(prefers-color-scheme: light)")?.size ?? 0, 0);
      assert.equal(mediaListeners.get("(prefers-reduced-motion: reduce)")?.size ?? 0, 0);

      // Bidirectional ?surface=global <-> live workbench switching in HTTP browser mode:
      const actionTok = "a".repeat(48);
      forceDashboardMode = "bidirectional_global";
      replaceCalls.length = dashboardRequests.length = postHeadersFromApp.length = 0;
      mockWindow.location = { origin: "http://127.0.0.1:4100", pathname: "/", search: "?surface=global", hash: `#action_token=${actionTok}` };
      await startDashboard();
      assert.ok(mockRoot.innerHTML.includes("is-global-surface"));
      assert.ok(mockRoot.innerHTML.includes('data-action="enter-workbench"'));
      assert.ok(mockRoot.innerHTML.includes('data-swarm-id="sw-live-1"'));
      assert.equal(mockRoot.innerHTML.includes('data-action="back-session"'), false);

      await clickRendered("data-action", "enter-workbench");
      assert.equal(replaceCalls.at(-1), `/?swarm_id=sw-live-1#action_token=${actionTok}`);
      assert.equal((mockWindow.location as { search: string }).search, "?swarm_id=sw-live-1");
      assert.equal((mockWindow.location as { hash: string }).hash, `#action_token=${actionTok}`);
      assert.ok(dashboardRequests.at(-1)?.includes("surface=workbench") && dashboardRequests.at(-1)?.includes("swarm_id=sw-live-1"));
      assert.ok(postHeadersFromApp.some((p) => p.url === "/api/focus" && p.headers["X-Poly-Swarm-Action-Token"] === actionTok));
      assert.equal(mockRoot.innerHTML.includes("is-global-surface") || mockRoot.innerHTML.includes("readonly-banner"), false);
      assert.ok(mockRoot.innerHTML.includes('data-action="go-global-hr"'));

      await clickRendered("data-action", "go-global-hr");
      assert.ok(mockRoot.innerHTML.includes("is-global-surface") && mockRoot.innerHTML.includes('data-action="back-session"'));
      await clickRendered("data-action", "back-session");
      assert.equal(mockRoot.innerHTML.includes("is-global-surface") || mockRoot.innerHTML.includes("readonly-banner"), false);

      await clickRendered("data-action", "go-global-hr");
      await clickRendered("data-global-tab", "history");
      await clickRendered("data-action", "open-archive-session");
      assert.ok(mockRoot.innerHTML.includes('data-action="open-history-swarm"') && mockRoot.innerHTML.includes('data-action="enter-workbench"'));
      await clickRendered("data-action", "open-history-swarm");
      assert.ok(mockRoot.innerHTML.includes("readonly-banner") && mockRoot.innerHTML.includes('data-action="enter-workbench"'));
      await clickRendered("data-action", "enter-workbench");
      assert.equal(mockRoot.innerHTML.includes("readonly-banner"), false);
      assert.equal(replaceCalls.at(-1), `/?swarm_id=sw-live-1#action_token=${actionTok}`);
      disposeEmbeddedWorkbench();
      assert.equal(timers.size, 0);
    } finally {
      g.window = saved.window;
      g.document = saved.document;
      g.fetch = saved.fetch;
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  });

  it("embeds only built-in employee portraits in the compact inline card and keeps safe SVG fallbacks", async () => {
    const avatarsSrc = fs.readFileSync(path.join(ROOT, "src", "ui", "avatars_3d.ts"), "utf8");
    assert.equal(
      /from\s+["'][^"']*assets_studio\.generated/.test(avatarsSrc),
      false,
      "avatars_3d.ts must not import assets_studio.generated.ts",
    );

    const inlineHtml = fs.readFileSync(path.join(ROOT, "dist", "inline-nodes.html"), "utf8");
    const dashboardHtml = fs.readFileSync(path.join(ROOT, "dist", "dashboard.html"), "utf8");
    const studioSrc = fs.readFileSync(path.join(ROOT, "src", "ui", "assets_studio.generated.ts"), "utf8");
    const snippetsFor = (key: string) => {
      const start = studioSrc.indexOf(`export const ${key}`);
      assert.notEqual(start, -1, `Expected ${key} in assets_studio.generated.ts`);
      const next = studioSrc.indexOf("\nexport const ", start + 1);
      const block = studioSrc.slice(start, next < 0 ? undefined : next);
      return [...block.matchAll(/data:image\/\w+;base64,([A-Za-z0-9+/=]{24})/g)].map((m) => m[1]!);
    };
    const avatarSnippets = snippetsFor("STUDIO_AVATAR_URIS");
    assert.ok(avatarSnippets.length >= 5, "Expected the built-in employee portrait set");
    for (const snippet of avatarSnippets) {
      assert.equal(inlineHtml.includes(snippet), true, "Compact inline cards must use built-in employee portraits");
      assert.equal(dashboardHtml.includes(snippet), true, "The workbench must retain its built-in employee portraits");
    }
    for (const key of ["STUDIO_BG_URI", "STUDIO_DESK_GIFS", "STUDIO_DESK_STATIC_URIS"]) {
      const [snippet] = snippetsFor(key);
      assert.ok(snippet, `Expected ${key} asset data`);
      assert.equal(inlineHtml.includes(snippet), false, `dist/inline-nodes.html must not embed ${key}`);
      assert.equal(dashboardHtml.includes(snippet), true, `dist/dashboard.html must retain ${key}`);
    }

    const prevStudio = registerStudioAssets(null);
    try {
      const fallbackAvatar = renderEmployeeAvatarSvg({ backend: "codex", name: "backend-dev", role: "author", size: 40 });
      assert.ok(fallbackAvatar.includes("data:image/svg+xml,"), "Classic avatar must fall back to inline SVG data URI");
      assert.equal(fallbackAvatar.includes("undefined"), false);
      assert.equal(fallbackAvatar.includes("http://") || fallbackAvatar.includes("https://"), false);

      const fallbackEmptyOffice = renderMiniOfficeSvg([], { empty: true });
      assert.ok(fallbackEmptyOffice.includes("data:image/svg+xml,"));
      assert.equal(fallbackEmptyOffice.includes("undefined"), false);

      const fallbackWorkersOffice = renderMiniOfficeSvg([
        { name: "alpha", backend: "codex", model: "gpt-6.2-sol", role: "author", state: "working" },
        { name: "beta", backend: "agy", model: "gemini-4-pro", role: "verifier", state: "waiting" },
      ], { animated: false });
      assert.ok(fallbackWorkersOffice.includes("data:image/svg+xml,"));
      assert.equal(fallbackWorkersOffice.includes("undefined"), false);
    } finally {
      registerStudioAssets(prevStudio);
    }
  });

  it("extracts #action_token= preserving other hash params, persists to sessionStorage, and attaches X-Poly-Swarm-Action-Token on HTTP POST", async () => {
    const g = globalThis as Record<string, unknown>;
    const saved = {
      defer: g.__POLY_SWARM_DEFER_INLINE_BOOT__,
      embedWorkbench: g.__POLY_SWARM_EMBED_WORKBENCH__,
      window: g.window,
      document: g.document,
      fetch: g.fetch,
      sessionStorage: g.sessionStorage,
      HTMLButtonElement: g.HTMLButtonElement,
      HTMLInputElement: g.HTMLInputElement,
    };

    const storageMap = new Map<string, string>();
    const mockStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v); },
      removeItem: (k: string) => { storageMap.delete(k); },
      clear: () => { storageMap.clear(); },
      key: (i: number) => [...storageMap.keys()][i] ?? null,
      get length() { return storageMap.size; },
    };

    const rootListeners = new Map<string, Array<(ev: unknown) => void>>();
    class MockEl {
      dataset: Record<string, string> = {};
      id = "";
      hidden = false;
      select(): void {}
      focus(): void {}
      closest(): MockEl | null { return null; }
    }
    class MockBtn extends MockEl {}
    class MockInp extends MockEl {}

    const root = {
      innerHTML: "",
      contains: () => false,
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = rootListeners.get(type) ?? [];
        list.push(fn);
        rootListeners.set(type, list);
      },
    };

    const replaceCalls: string[] = [];
    const postHeaders: Array<Record<string, string>> = [];
    const mockWindow: Record<string, unknown> = {
      location: {
        origin: "http://127.0.0.1:4100",
        pathname: "/inline",
        search: "?swarm_id=sw-inline-tok",
        hash: "#keep=yes&action_token=tok-from-hash&tail=2",
      },
      history: {
        replaceState: (_state: unknown, _title: string, nextUrl: string) => {
          replaceCalls.push(nextUrl);
          const hashIdx = nextUrl.indexOf("#");
          (mockWindow.location as { hash: string }).hash = hashIdx >= 0 ? nextUrl.slice(hashIdx) : "";
        },
      },
      sessionStorage: mockStorage,
      frameElement: null,
      setInterval: () => 1,
      clearInterval: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    };
    mockWindow.parent = mockWindow;

    const mockDocument = {
      visibilityState: "visible",
      activeElement: null,
      documentElement: { dataset: {}, lang: "", classList: { toggle: () => {} }, toggleAttribute: () => {} },
      getElementById: (id: string) => (id === "root" ? root : null),
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    g.__POLY_SWARM_DEFER_INLINE_BOOT__ = true;
    g.__POLY_SWARM_EMBED_WORKBENCH__ = false;
    g.HTMLButtonElement = MockBtn;
    g.HTMLInputElement = MockInp;
    g.window = mockWindow;
    g.document = mockDocument;
    g.sessionStorage = mockStorage;
    g.fetch = async (_url: unknown, init?: RequestInit) => {
      if (init?.method === "POST") {
        postHeaders.push((init.headers as Record<string, string>) ?? {});
        return {
          ok: true,
          status: 200,
          json: async () => ({ ui_preferences: { language: "en", theme: "dark", animatedAvatars: true, showOfficeBanner: true, autoCollapseBannerNarrow: true } }),
          text: async () => "{}",
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => makeDummySnapshot({ swarm: { id: "sw-inline-tok", title: "Inline", repo_root: "/tmp", base_branch: "main", status: "active", plan_json: null, wave_index: 1, created_at: 1, updated_at: 1 } }),
        text: async () => "{}",
      };
    };

    const { bootInlineUiForTest, disposeInlineUiForTest, resolveInlineActionToken } = await import("../src/ui/inline.js");
    try {
      await bootInlineUiForTest();
      assert.equal(replaceCalls.length, 1);
      assert.equal(replaceCalls[0], "/inline?swarm_id=sw-inline-tok#keep=yes&tail=2");
      assert.equal((mockWindow.location as { hash: string }).hash, "#keep=yes&tail=2");
      assert.equal(storageMap.get("poly-swarm:action_token"), "tok-from-hash");
      assert.equal(resolveInlineActionToken(), "tok-from-hash");

      const clickLang = () => {
        const btn = new MockBtn();
        btn.dataset.action = "language";
        for (const fn of rootListeners.get("click") ?? []) {
          fn({ target: { closest: (sel: string) => (sel === "[data-action]" ? btn : null) } });
        }
      };
      clickLang();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(postHeaders.length, 1);
      assert.equal(postHeaders[0]!["X-Poly-Swarm-Action-Token"], "tok-from-hash");

      // Reload without hash token: sessionStorage fallback supplies the header.
      disposeInlineUiForTest();
      rootListeners.clear();
      storageMap.set("poly-swarm:action_token", "tok-from-session");
      (mockWindow.location as { hash: string }).hash = "";
      await bootInlineUiForTest();
      assert.equal(resolveInlineActionToken(), "tok-from-session");
      clickLang();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(postHeaders.length, 2);
      assert.equal(postHeaders[1]!["X-Poly-Swarm-Action-Token"], "tok-from-session");

      // Hash with only action_token clears completely without leaving a trailing '#'.
      disposeInlineUiForTest();
      rootListeners.clear();
      (mockWindow.location as { hash: string }).hash = "#action_token=tok-solo";
      await bootInlineUiForTest();
      assert.equal((mockWindow.location as { hash: string }).hash, "");
      assert.equal(resolveInlineActionToken(), "tok-solo");
    } finally {
      disposeInlineUiForTest();
      g.__POLY_SWARM_DEFER_INLINE_BOOT__ = saved.defer;
      g.__POLY_SWARM_EMBED_WORKBENCH__ = saved.embedWorkbench;
      g.window = saved.window;
      g.document = saved.document;
      g.fetch = saved.fetch;
      g.sessionStorage = saved.sessionStorage;
      g.HTMLButtonElement = saved.HTMLButtonElement;
      g.HTMLInputElement = saved.HTMLInputElement;
    }
  });

  it("resolves live workbench targets, transitions surface state bidirectionally, and distinguishes active waves in project archive", () => {
    const focus = (swarm_id: string) => ({ swarm_id, worker_name: null, tab: "detail" as const, seq: 2, updated_at: 2, workbench_alive: true });
    const pick = (o: Parameters<typeof makeDummySnapshot>[0]) => resolveLiveWorkbenchSwarm(makeDummySnapshot(o))?.swarmId ?? null;
    assert.equal(pick({ swarms: [mkSwarm("sw-wf", "active", { auto_created_by_workflow: 1 }), mkSwarm("sw-real", "active")] }), "sw-real");
    assert.equal(pick({ swarms: [mkSwarm("sw-a", "active"), mkSwarm("sw-b", "active")], ui_focus: focus("sw-b") }), "sw-b");
    assert.equal(pick({ swarms: [mkSwarm("sw-done", "done"), mkSwarm("sw-live", "active")], ui_focus: focus("sw-done") }), "sw-live");
    assert.equal(pick({ swarms: [mkSwarm("sw-done", "done")], ui_focus: focus("sw-done") }), "sw-done");
    assert.equal(pick({ swarms: [mkSwarm("sw-done", "done"), mkSwarm("sw-arch", "archived")] }), null);
    assert.equal(
      resolveLiveWorkbenchSwarm(makeDummySnapshot({ swarms: [], ui_focus: focus("sw-missing") }), { selectedSwarmId: "sw-other", historySwarmId: "sw-archived" }),
      null,
      "stale focus, selection, and history IDs must not produce a live-workbench target",
    );

    assert.equal(buildWorkbenchSyncUrl("sw-42", { pathname: "/", hash: "#action_token=tok123" }), "/?swarm_id=sw-42#action_token=tok123");
    assert.equal(buildWorkbenchSyncUrl("sw-42", { pathname: "/codex", hash: "#action_token=tok123" }), "/codex?swarm_id=sw-42#action_token=tok123");
    assert.equal(buildWorkbenchSyncUrl("sw-42", { pathname: "/", hash: "" }), "/?swarm_id=sw-42");

    const lockedState: SurfaceSwitchState = {
      surfaceMode: "global", globalOverride: true, historyBrowsingMode: true, historyDrawerOpen: true, historyFromGlobal: true,
      historySwarmId: "sw-old", historyTeamId: "tm-old", selectedSwarmId: null, selectedTeamId: null,
      activeTab: "graph", matchReason: "none", teamDockOpen: true, advancedRulesOpen: true,
    };
    const wbState = switchStateToWorkbench(lockedState, { swarmId: "sw-42", teamId: "tm-42" });
    assert.deepEqual(
      [wbState.surfaceMode, wbState.globalOverride, wbState.historyBrowsingMode, wbState.historySwarmId, wbState.historyTeamId, wbState.historyFromGlobal, wbState.selectedSwarmId, wbState.selectedTeamId, wbState.activeTab, effectiveSurface(wbState), canReturnToSessionFromGlobal(wbState)],
      ["workbench", false, false, null, null, false, "sw-42", "tm-42", "detail", "workbench", false],
    );
    const backGlobal = switchStateToGlobal(wbState);
    assert.deepEqual([effectiveSurface(backGlobal), canReturnToSessionFromGlobal(backGlobal)], ["global", true]);

    const archiveSnap = makeDummySnapshot({
      conversation_archives: {
        sessions: [mkConv("conv-active", [mkWave("sw-active", "active"), mkWave("sw-done", "done")])],
        unassigned_waves: [mkWave("sw-unassigned-active", "active"), mkWave("sw-unassigned-done", "done")],
        total_sessions: 1, total_unassigned: 2,
      },
    });
    const archiveState = {
      query: "", repoFilter: "all", sort: "recent" as const, viewMode: "cards" as const, selectedConvId: "conv-active" as string | null,
      unassignedOpen: true, renamingConvId: null, busy: false, canSendMessage: false, canBackToSession: false, currentConversationId: null, currentTeamId: null,
    };
    const detailHtml = renderGlobalHistory(archiveSnap, archiveState);
    assert.match(detailHtml, /data-action="open-history-swarm" data-swarm-id="sw-active"/);
    assert.match(detailHtml, /data-action="enter-workbench" data-swarm-id="sw-active" data-team-id="tm-1"/);
    assert.match(detailHtml, /data-action="open-history-swarm" data-swarm-id="sw-done"/);
    assert.doesNotMatch(detailHtml, /data-action="enter-workbench" data-swarm-id="sw-done"/);

    const overviewHtml = renderGlobalHistory(archiveSnap, { ...archiveState, selectedConvId: null });
    assert.match(overviewHtml, /data-action="enter-workbench" data-swarm-id="sw-unassigned-active"/);
    assert.doesNotMatch(overviewHtml, /data-action="enter-workbench" data-swarm-id="sw-unassigned-done"/);

    const mkTeam = (id: string, wave: ReturnType<typeof mkSwarm>, status: "active" | "paused") => ({
      team: { id, name: id, goal: null, repo_root: `/tmp/${id}`, status, active_swarm_id: wave.id, created_at: 1, updated_at: 1 },
      waves: [wave], wave_count: 1, bound_conversations: 0, is_bound_to_current: false, latest_blackboard: [],
      worker_count: 1, active_worker_count: status === "active" ? 1 : 0, backends: ["codex" as const], known_cost_usd: 0, priced_turns: 0, unpriced_turns: 0, total_tokens: 0,
    });
    const teamCardsHtml = renderTeamCards([mkTeam("tm-1", mkSwarm("sw-active", "active"), "active"), mkTeam("tm-2", mkSwarm("sw-done", "done"), "paused")], { intent: "browse" });
    assert.match(teamCardsHtml, /data-action="enter-workbench" data-swarm-id="sw-active"/);
    assert.doesNotMatch(teamCardsHtml, /data-action="enter-workbench" data-swarm-id="sw-done"/);
  });

  it("enforces <= 2 MiB budget in CI workflow and built UI artifacts", () => {
    const ciYml = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
    assert.ok(ciYml.includes("dist/dashboard.html"), "CI must check dist/dashboard.html size");
    assert.ok(ciYml.includes("dist/codex-inline-nodes.html"), "CI must check dist/codex-inline-nodes.html size");
    assert.ok(ciYml.includes("2097152"), "CI budget must be 2 MiB (2097152 bytes)");

    for (const file of ["dashboard.html", "codex-inline-nodes.html", "inline-nodes.html"]) {
      const bytes = fs.statSync(path.join(ROOT, "dist", file)).size;
      assert.ok(bytes > 0 && bytes <= 2 * 1024 * 1024, `${file} size (${bytes}) must be <= 2 MiB`);
    }
  });
});
