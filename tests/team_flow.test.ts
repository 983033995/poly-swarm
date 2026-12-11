import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB, TeamFlowRevisionConflictError } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { selectScheduledStaff, type ScheduledStaffProfile } from "../src/core/staff_scheduler.js";
import { runGit } from "../src/core/worktree.js";
import { startDashboardHttpServer } from "../src/server/http.js";
import {
  buildDefaultTeamFlowProfile,
  detectHostContext,
  diffTeamFlowPatch,
  resolveCouncilParticipants,
} from "../src/shared/team_flow.js";
import type { CouncilSeatCandidate, StaffRosterMember, TeamFlowProfile } from "../src/shared/types.js";
import { inferVendorFamily } from "../src/shared/vendor_family.js";

const tmpDirs: string[] = [];

function makeDir(prefix = "poly-team-flow-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeSeat(overrides: Partial<ScheduledStaffProfile> & { staff_id: string; backend: ScheduledStaffProfile["backend"] }): ScheduledStaffProfile {
  return {
    name: overrides.staff_id,
    company_id: null,
    role: "author",
    identity: "author",
    capability: "author",
    model: null,
    effort: null,
    workspace_mode: "share",
    running_turns: 0,
    route_priority: 0,
    reference_usd: 0.05,
    ...overrides,
  };
}

const strictVendorIndependent = (rev: ScheduledStaffProfile, auth: ScheduledStaffProfile): boolean => {
  if (rev.role !== "verifier") return false;
  if (rev.backend === "opencode") return false;
  return inferVendorFamily(rev.backend, rev.model) !== inferVendorFamily(auth.backend, auth.model);
};

describe("Team Flow persistence, scheduling, and host-aware Council deduplication", () => {
  it("persists TeamFlowProfile in shared talent.db across hosts and enforces optimistic revision checks", () => {
    const root = makeDir();
    const sharedFile = path.join(root, "talent.db");
    const agyDb = new PolySwarmDB(path.join(root, "agy"), { file: sharedFile, legacyFiles: [] });
    const codexDb = new PolySwarmDB(path.join(root, "codex"), { file: sharedFile, legacyFiles: [] });
    try {
      assert.equal(agyDb.getTeamFlowProfile(), null);
      assert.equal(codexDb.getTeamFlowProfile(), null);

      const saved1 = agyDb.saveTeamFlowProfile({
        version: 1,
        enabled: true,
        active_mode: "economy",
        modes: {
          economy: {
            council_enabled: true,
            council_mode: "host_plus_one",
            council_pool: [{ staff_id: "st-codex", backend: "codex", company_id: null, model: "gpt-6.2-sol", effort: "high" }],
            execute_slots: [{ staff_id: "st-cb", backend: "codebuddy", company_id: null, model: "hy4flash-free", effort: null }],
            review_slots: [{ staff_id: "st-agy-1", backend: "agy", company_id: "agy-" + "1".repeat(24), model: "gemini-4-pro", effort: null }],
          },
          balanced: { council_enabled: false, council_mode: "host_plus_one", council_pool: [], execute_slots: [], review_slots: [] },
          rigorous: { council_enabled: true, council_mode: "dual_external", council_pool: [], execute_slots: [], review_slots: [] },
        },
      }, 0);
      assert.equal(saved1.revision, 1);

      const readFromCodex = codexDb.getTeamFlowProfile();
      assert.ok(readFromCodex);
      assert.equal(readFromCodex.revision, 1);
      assert.equal(readFromCodex.enabled, true);
      assert.equal(readFromCodex.active_mode, "economy");
      assert.equal(readFromCodex.modes.economy.execute_slots[0]?.model, "hy4flash-free");
      assert.equal(readFromCodex.modes.economy.review_slots[0]?.company_id, "agy-" + "1".repeat(24));

      assert.throws(
        () => codexDb.saveTeamFlowProfile({ ...readFromCodex, active_mode: "rigorous" }, 0),
        (err) => err instanceof TeamFlowRevisionConflictError && err.expectedRevision === 0 && err.actualRevision === 1,
      );

      const saved2 = codexDb.saveTeamFlowProfile({ ...readFromCodex, active_mode: "rigorous" }, 1);
      assert.equal(saved2.revision, 2);
      assert.equal(agyDb.getTeamFlowProfile()?.active_mode, "rigorous");
    } finally {
      agyDb.close();
      codexDb.close();
    }
  });

  it("matches legacy selectScheduledStaff 100% when disabled and respects multi-AGY + non-bypassable review gate when enabled", () => {
    const agyCompanyA = "agy-" + "a".repeat(24);
    const agyCompanyB = "agy-" + "b".repeat(24);
    const profiles: ScheduledStaffProfile[] = [
      makeSeat({ staff_id: "w-cheap", backend: "codebuddy", model: "hy4flash-free", role: "author", capability: "author", reference_usd: 0.001, running_turns: 0 }),
      makeSeat({ staff_id: "w-codex", backend: "codex", model: "gpt-6.2-sol", role: "author", capability: "author", reference_usd: 0.25, running_turns: 2 }),
      makeSeat({ staff_id: "r-agy-a", backend: "agy", company_id: agyCompanyA, model: "gemini-4-pro", role: "verifier", capability: "verifier", reference_usd: 0.04, running_turns: 0 }),
      makeSeat({ staff_id: "r-agy-b", backend: "agy", company_id: agyCompanyB, model: "gemini-4-pro", role: "verifier", capability: "verifier", reference_usd: 0.08, running_turns: 0 }),
      makeSeat({ staff_id: "r-openai", backend: "codex", model: "gpt-6.2-sol", role: "verifier", capability: "verifier", reference_usd: 0.01, running_turns: 0 }),
    ];

    const request = {
      brief: "Implement isolated endpoint safely",
      task: "write" as const,
      strategy: "economy" as const,
      risk: "normal" as const,
      preview: true,
    };

    const legacyPlan = selectScheduledStaff(request, profiles, strictVendorIndependent, []);
    assert.equal(legacyPlan.primary?.staff_id, "w-cheap");
    assert.equal(legacyPlan.reviewer?.staff_id, "r-openai"); // cheapest eligible cross-vendor for codebuddy

    const disabledFlow: TeamFlowProfile = {
      ...buildDefaultTeamFlowProfile([]),
      enabled: false,
      modes: {
        economy: {
          council_enabled: false,
          council_mode: "host_plus_one",
          council_pool: [],
          execute_slots: [{ backend: "codex", model: "gpt-6.2-sol" }],
          review_slots: [{ backend: "agy", company_id: agyCompanyB }],
        },
        balanced: { council_enabled: false, council_mode: "host_plus_one", council_pool: [], execute_slots: [], review_slots: [] },
        rigorous: { council_enabled: false, council_mode: "host_plus_one", council_pool: [], execute_slots: [], review_slots: [] },
      },
    };
    const disabledPlan = selectScheduledStaff(request, profiles, strictVendorIndependent, [], disabledFlow);
    assert.deepEqual(disabledPlan, legacyPlan);

    // Enable Team Flow: even though w-codex + r-agy-b are more expensive and busy, slots take priority!
    // Put same-vendor r-openai in review_slots[0] FIRST to prove cross-vendor gate CANNOT be bypassed!
    const enabledFlow: TeamFlowProfile = {
      ...disabledFlow,
      enabled: true,
      modes: {
        ...disabledFlow.modes,
        economy: {
          council_enabled: false,
          council_mode: "host_plus_one",
          council_pool: [],
          execute_slots: [{ backend: "codex", model: "gpt-6.2-sol" }],
          review_slots: [
            { backend: "codex", model: "gpt-6.2-sol" }, // same openai vendor -> MUST be rejected for w-codex!
            { backend: "agy", company_id: agyCompanyB, model: "gemini-4-pro" },
          ],
        },
      },
    };
    const flowPlan = selectScheduledStaff(request, profiles, strictVendorIndependent, [], enabledFlow);
    assert.equal(flowPlan.primary?.staff_id, "w-codex");
    assert.equal(flowPlan.reviewer?.staff_id, "r-agy-b");
    assert.equal(flowPlan.reviewer?.company_id, agyCompanyB);
  });

  it("deduplicates Council seats by host vendor in host_plus_one and picks 2 distinct vendors in dual_external", () => {
    const pool: CouncilSeatCandidate[] = [
      { staff_id: "st-agy", name: "ArchAGY", backend: "agy", company_id: null, role: "verifier", capability: "architect", model: "gemini-4-pro", effort: null, vendor_family: "google" },
      { staff_id: "st-codex", name: "SolCodex", backend: "codex", company_id: null, role: "verifier", capability: "architect", model: "gpt-6.2-sol", effort: "high", vendor_family: "openai" },
      { staff_id: "st-codex-2", name: "AstraCodex", backend: "codex", company_id: null, role: "author", capability: "author", model: "gpt-6.2-astra", effort: "high", vendor_family: "openai" },
      { staff_id: "st-claude", name: "RevClaude", backend: "claude-code", company_id: null, role: "verifier", capability: "verifier", model: "claude-opus-4-6", effort: null, vendor_family: "anthropic" },
    ];
    const modeBase = {
      council_enabled: true,
      council_mode: "host_plus_one" as const,
      council_pool: pool.map((p) => ({ staff_id: p.staff_id, backend: p.backend, company_id: p.company_id, model: p.model, effort: p.effort })),
      execute_slots: [],
      review_slots: [],
    };

    const agyHost = detectHostContext({ clientName: "Antigravity IDE", env: {} });
    assert.equal(agyHost.host, "antigravity");
    assert.equal(agyHost.vendor_family, "google");
    const agyCouncil = resolveCouncilParticipants(modeBase, pool, agyHost);
    assert.equal(agyCouncil.host_participates, true);
    assert.equal(agyCouncil.primary_external?.staff_id, "st-codex");
    assert.equal(agyCouncil.secondary_external, null);
    assert.deepEqual(agyCouncil.skipped, [{ staff_id: "st-agy", name: "ArchAGY", vendor_family: "google", reason: "same_vendor_as_host" }]);

    // Gemini App host detection (via clientName, POLY_SWARM_HOST, and dataDir) maps to google vendor_family
    // without shadowing ~/.gemini/antigravity paths.
    const geminiClientHost = detectHostContext({ clientName: "Gemini Desktop App", env: {} });
    assert.equal(geminiClientHost.host, "gemini-app");
    assert.equal(geminiClientHost.vendor_family, "google");
    const geminiEnvHost = detectHostContext({ env: { POLY_SWARM_HOST: "gemini-app" } });
    assert.equal(geminiEnvHost.host, "gemini-app");
    assert.equal(geminiEnvHost.vendor_family, "google");
    const geminiDirHost = detectHostContext({ dataDir: "/Users/dev/.poly-swarm/gemini-app/data", env: {}, transport: "http" });
    assert.equal(geminiDirHost.host, "gemini-app");
    assert.equal(geminiDirHost.vendor_family, "google");
    const agyUnderDotGemini = detectHostContext({ dataDir: "/Users/dev/.gemini/antigravity/plugin_data/poly-swarm", env: {} });
    assert.equal(agyUnderDotGemini.host, "antigravity");
    assert.equal(detectHostContext({ dataDir: "/Users/dev/.poly-swarm/gemini-app", env: {} }).host, "gemini-app");
    assert.equal(detectHostContext({ dataDir: "/Users/dev/.poly-swarm/gemini/data", env: {} }).host, "gemini-app");
    assert.equal(detectHostContext({ explicitHost: "generic", env: { POLY_SWARM_HOST: "codex", CODEX_THREAD_ID: "t-1" } }).host, "unknown");
    assert.equal(detectHostContext({ dataDir: "/Users/dev/gemini-app-backup/repo", env: {} }).host, "unknown");
    for (const d of ["/Users/dev/gemini-apple/data", "/Users/dev/gemini-app-backup/data", "/Users/dev/my-gemini-app/data", "/Users/dev/.poly-swarm/gemini-legacy/data"]) {
      assert.deepEqual(detectHostContext({ dataDir: d, env: {} }), { host: "unknown", vendor_family: null, client_name: null });
    }
    assert.equal(detectHostContext({ explicitHost: "gemini-app", env: { POLY_SWARM_HOST: "codex", CODEX_THREAD_ID: "t-1" } }).vendor_family, "google");
    const geminiCouncil = resolveCouncilParticipants(modeBase, pool, geminiClientHost);
    assert.equal(geminiCouncil.host_participates, true);
    assert.equal(geminiCouncil.primary_external?.staff_id, "st-codex");
    assert.deepEqual(geminiCouncil.skipped, [{ staff_id: "st-agy", name: "ArchAGY", vendor_family: "google", reason: "same_vendor_as_host" }]);

    const codexHost = detectHostContext({ clientName: "codex-mcp", env: { CODEX_THREAD_ID: "t-1" } });
    assert.equal(codexHost.host, "codex");
    assert.equal(codexHost.vendor_family, "openai");
    const codexCouncil = resolveCouncilParticipants(modeBase, pool, codexHost);
    assert.equal(codexCouncil.primary_external?.staff_id, "st-agy");

    const dualCouncil = resolveCouncilParticipants({ ...modeBase, council_mode: "dual_external" }, pool, agyHost);
    assert.equal(dualCouncil.host_participates, false);
    assert.equal(dualCouncil.primary_external?.staff_id, "st-agy");
    assert.equal(dualCouncil.secondary_external?.staff_id, "st-codex");

    // Verify duplicate external vendor family skipped cleanly in dual_external when two openai seats are adjacent.
    const dualDupCouncil = resolveCouncilParticipants({ ...modeBase, council_mode: "dual_external" }, pool, agyHost);
    assert.equal(dualDupCouncil.secondary_external?.vendor_family, "openai");
    const codexFirstPool = [pool[1]!, pool[2]!, pool[3]!];
    const dualSkip = resolveCouncilParticipants(
      { ...modeBase, council_mode: "dual_external", council_pool: codexFirstPool.map((p) => ({ staff_id: p.staff_id, backend: p.backend, company_id: p.company_id, model: p.model, effort: p.effort })) },
      codexFirstPool,
      { host: "http", vendor_family: null },
    );
    assert.equal(dualSkip.primary_external?.staff_id, "st-codex");
    assert.equal(dualSkip.secondary_external?.staff_id, "st-claude");
    assert.equal(dualSkip.skipped[0]?.reason, "duplicate_vendor_family");
  });

  it("executes previewTeamFlow with 0 DB writes / 0 spawns and enforces HTTP /api/team-flow guards", async () => {
    const dataDir = makeDir("poly-flow-http-");
    const db = new PolySwarmDB(dataDir);
    const config = loadPolySwarmConfig(path.join(dataDir, "backends.json"));
    const engine = new PolySwarmEngine({ db, config });
    const server = startDashboardHttpServer(engine, 0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const beforeKv = db.getTeamFlowProfile();
      assert.equal(beforeKv, null);
      const preview = engine.previewTeamFlow("rigorous", { host: "codex", vendor_family: "openai", client_name: "codex" });
      assert.equal(preview.mode, "rigorous");
      assert.equal(preview.council.host_participates, true);
      assert.equal(db.getTeamFlowProfile(), null, "previewTeamFlow must perform 0 DB writes");

      const getResp = await fetch(`${baseUrl}/api/team-flow?mode=economy`);
      assert.equal(getResp.status, 200);
      const getData = (await getResp.json()) as { mode: string; team_flow: TeamFlowProfile };
      assert.equal(getData.mode, "economy");
      assert.equal(getData.team_flow.revision, 0);

      // Missing action_token / bad Origin must fail 403
      const badOriginResp = await fetch(`${baseUrl}/api/team-flow`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:9999" },
        body: JSON.stringify({ op: "save", enabled: true }),
      });
      assert.equal(badOriginResp.status, 403);

      const badTokenResp = await fetch(`${baseUrl}/api/team-flow`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: baseUrl },
        body: JSON.stringify({ op: "save", enabled: true, action_token: "wrong" }),
      });
      assert.equal(badTokenResp.status, 403);

      const roster: StaffRosterMember[] = engine.getStaffRoster();
      const savePayload = {
        op: "save",
        enabled: true,
        active_mode: "balanced",
        modes: buildDefaultTeamFlowProfile(roster).modes,
        expected_revision: 0,
        action_token: engine.getUiActionToken(),
      };
      const okResp = await fetch(`${baseUrl}/api/team-flow`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: baseUrl },
        body: JSON.stringify(savePayload),
      });
      assert.equal(okResp.status, 200);
      const okData = (await okResp.json()) as { team_flow: TeamFlowProfile };
      assert.equal(okData.team_flow.revision, 1);
      assert.equal(okData.team_flow.enabled, true);

      // Stale revision must fail 409 Conflict
      const conflictResp = await fetch(`${baseUrl}/api/team-flow`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: baseUrl },
        body: JSON.stringify({ ...savePayload, expected_revision: 0 }),
      });
      assert.equal(conflictResp.status, 409);
    } finally {
      server.close();
      engine.shutdown();
      db.close();
    }
  });

  it("excludes researcher from default review_slots and previewTeamFlow gate while keeping verifier and ordinary research", () => {
    const dataDir = makeDir("poly-flow-roles-");
    const db = new PolySwarmDB(dataDir);
    const config = loadPolySwarmConfig(path.join(dataDir, "backends.json"));
    const engine = new PolySwarmEngine({ db, config });

    try {
      // 1) Built-in default roster must never put researcher seats (even high-effort grok/architect) into review_slots.
      const defaultFlow = engine.getTeamFlowProfile();
      const defaultRoster = new Map(engine.getStaffRoster().map((m) => [m.id, m]));
      for (const mode of ["economy", "balanced", "rigorous"] as const) {
        const slots = defaultFlow.modes[mode].review_slots;
        assert.ok(slots.length > 0, `expected default verifier slots for ${mode}`);
        for (const slot of slots) {
          const member = defaultRoster.get(slot.staff_id ?? "");
          assert.equal(member?.role, "verifier", `${mode}.review_slots must only contain verifier, got ${member?.id}:${member?.role}`);
        }
        assert.equal(
          defaultFlow.modes[mode].council_pool.some((slot) => defaultRoster.get(slot.staff_id ?? "")?.role === "researcher"),
          true,
          `${mode}.council_pool should still include researcher/architect seats`,
        );
      }

      // 2) Custom roster: high-effort researcher + lower-effort verifier + author.
      const now = Date.now();
      const customRoster: StaffRosterMember[] = [
        {
          id: "st-author",
          name: "AuthorCodex",
          title: "实现",
          avatar: "leo",
          backend: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          role: "author",
          capability: "author",
          enabled: true,
          created_at: now,
          updated_at: now,
        },
        {
          id: "st-researcher",
          name: "DeepResearcher",
          title: "调研",
          avatar: "theo",
          backend: "grok",
          model: "grok-4.7",
          effort: "xhigh",
          role: "researcher",
          capability: "research",
          enabled: true,
          created_at: now,
          updated_at: now,
        },
        {
          id: "st-verifier",
          name: "FormalVerifier",
          title: "审校",
          avatar: "aria",
          backend: "agy",
          model: "gemini-4-pro",
          effort: null,
          role: "verifier",
          capability: "verifier",
          enabled: true,
          created_at: now,
          updated_at: now,
        },
      ];
      db.setAppKv("staff_roster", customRoster);

      const built = buildDefaultTeamFlowProfile(customRoster);
      assert.deepEqual(
        built.modes.rigorous.review_slots.map((s) => s.staff_id),
        ["st-verifier"],
      );

      // 3) Explicitly placing researcher into review_slots[0] (even with strict readonly backend & cross-vendor) must fail previewTeamFlow gate.
      engine.saveTeamFlowProfile({
        enabled: true,
        active_mode: "balanced",
        modes: {
          ...built.modes,
          balanced: {
            ...built.modes.balanced,
            execute_slots: [{ staff_id: "st-author", backend: "codex", company_id: null, model: "gpt-6.2-sol", effort: "high" }],
            review_slots: [
              { staff_id: "st-researcher", backend: "grok", company_id: null, model: "grok-4.7", effort: "xhigh" },
              { staff_id: "st-verifier", backend: "agy", company_id: null, model: "gemini-4-pro", effort: null },
            ],
          },
        },
        expected_revision: 0,
      });

      const blockedPreview = engine.previewTeamFlow("balanced");
      assert.equal(blockedPreview.gate_ok, false);
      assert.match(blockedPreview.gate_reason, /verifier/i);

      // 4) Switching review_slots[0] to legitimate verifier passes previewTeamFlow gate.
      engine.saveTeamFlowProfile({
        modes: {
          ...built.modes,
          balanced: {
            ...built.modes.balanced,
            execute_slots: [{ staff_id: "st-author", backend: "codex", company_id: null, model: "gpt-6.2-sol", effort: "high" }],
            review_slots: [{ staff_id: "st-verifier", backend: "agy", company_id: null, model: "gemini-4-pro", effort: null }],
          },
        },
        expected_revision: 1,
      });
      const validPreview = engine.previewTeamFlow("balanced");
      assert.equal(validPreview.gate_ok, true);

      // 5) selectScheduledStaff: write tasks reject researcher even if listed in review_slots; read tasks still allow researcher.
      const profiles: ScheduledStaffProfile[] = [
        makeSeat({ staff_id: "st-author", backend: "codex", model: "gpt-6.2-sol", role: "author", capability: "author" }),
        makeSeat({ staff_id: "st-researcher", backend: "grok", model: "grok-4.7", role: "researcher", capability: "research" }),
      ];
      const flowWithResearcherReview: TeamFlowProfile = {
        ...built,
        enabled: true,
        modes: {
          ...built.modes,
          balanced: {
            ...built.modes.balanced,
            execute_slots: [{ staff_id: "st-author", backend: "codex", company_id: null, model: "gpt-6.2-sol", effort: null }],
            review_slots: [{ staff_id: "st-researcher", backend: "grok", company_id: null, model: "grok-4.7", effort: null }],
          },
        },
      };

      const writeWithoutVerifier = selectScheduledStaff(
        { brief: "Modify code", task: "write", strategy: "auto", risk: "normal", preview: true },
        profiles,
        strictVendorIndependent,
        [],
        flowWithResearcherReview,
      );
      assert.equal(writeWithoutVerifier.effective_strategy, "balanced");
      assert.equal(writeWithoutVerifier.primary, null);
      assert.equal(writeWithoutVerifier.reviewer, null);

      const readResearch = selectScheduledStaff(
        { brief: "Explore module boundaries", task: "read", strategy: "auto", risk: "normal", preview: true },
        profiles,
        strictVendorIndependent,
        [],
        flowWithResearcherReview,
      );
      assert.equal(readResearch.effective_strategy, "balanced");
      assert.equal(readResearch.primary?.staff_id, "st-researcher");
      assert.equal(readResearch.reviewer, null);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("aligns HTTP /api/team-flow target scoping and missing-health strict-readonly fallback", async () => {
    const dataDir = makeDir("poly-flow-scoped-http-");
    const repoBase = makeDir("poly-flow-repo-base-");
    const repoProject = makeDir("poly-flow-repo-proj-");
    for (const dir of [repoBase, repoProject]) {
      await runGit(dir, ["init", "-b", "main"]);
      await runGit(dir, ["config", "user.name", "Poly Test"]);
      await runGit(dir, ["config", "user.email", "poly@example.com"]);
      fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n", "utf8");
      await runGit(dir, ["add", "-A"]);
      await runGit(dir, ["commit", "-m", "init"]);
    }

    const db = new PolySwarmDB(dataDir);
    const config = loadPolySwarmConfig(path.join(dataDir, "backends.json"));
    const engine = new PolySwarmEngine({ db, config });
    const server = startDashboardHttpServer(engine, 0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Fresh DB has no backend_health rows: fallback matches adapter capabilities (grok=strict, claude-code=non-strict).
      assert.equal(db.listBackendHealth().length, 0);
      const now = Date.now();
      const roster: StaffRosterMember[] = [
        {
          id: "st-exec",
          name: "ExecCodex",
          title: "实现",
          avatar: "leo",
          backend: "codex",
          model: "gpt-6.2-sol",
          effort: "high",
          role: "author",
          identity_id: "impl",
          capability: "author",
          enabled: true,
          created_at: now,
          updated_at: now,
        },
        {
          id: "st-scoped",
          name: "ScopedSeat",
          title: "可覆盖席位",
          avatar: "theo",
          backend: "grok",
          model: "grok-4.7",
          effort: "xhigh",
          role: "worker",
          identity_id: "verifier",
          capability: "verifier",
          enabled: true,
          created_at: now,
          updated_at: now,
        },
        {
          id: "st-claude",
          name: "ClaudeSeat",
          title: "非严格只读",
          avatar: "aria",
          backend: "claude-code",
          model: "claude-opus-4-6",
          effort: null,
          role: "verifier",
          capability: "verifier",
          enabled: true,
          created_at: now,
          updated_at: now,
        },
      ];
      db.setAppKv("staff_roster", roster);

      const swarm = await engine.createSwarm({
        title: "Scoped HTTP swarm",
        repo_root: repoBase,
        base_branch: "main",
      });

      // Missing health fallback passes for grok verifier and fails for claude-code verifier.
      const baseFlow = engine.getTeamFlowProfile();
      engine.saveTeamFlowProfile({
        enabled: true,
        active_mode: "balanced",
        modes: {
          ...baseFlow.modes,
          balanced: {
            ...baseFlow.modes.balanced,
            execute_slots: [{ staff_id: "st-exec", backend: "codex", company_id: null, model: "gpt-6.2-sol", effort: "high" }],
            review_slots: [{ staff_id: "st-claude", backend: "claude-code", company_id: null, model: "claude-opus-4-6", effort: null }],
          },
        },
        expected_revision: 0,
      });
      const claudeNoHealth = engine.previewTeamFlow("balanced");
      assert.equal(claudeNoHealth.gate_ok, false);
      assert.match(claudeNoHealth.gate_reason, /strict read-only/i);

      engine.saveTeamFlowProfile({
        modes: {
          ...baseFlow.modes,
          balanced: {
            ...baseFlow.modes.balanced,
            execute_slots: [{ staff_id: "st-exec", backend: "codex", company_id: null, model: "gpt-6.2-sol", effort: "high" }],
            review_slots: [{ staff_id: "st-scoped", backend: "grok", company_id: null, model: "grok-4.7", effort: "xhigh" }],
          },
        },
        expected_revision: 1,
      });
      assert.equal(engine.previewTeamFlow("balanced").gate_ok, true);

      // Project & session overrides flow through GET/POST /api/team-flow.
      await engine.updateDispatchPolicy({
        scope: "project",
        repo_root: repoProject,
        patch: { identities: { verifier: { base_role: "researcher" } } },
      });
      await engine.updateDispatchPolicy({
        scope: "session",
        swarm_id: swarm.id,
        patch: { identities: { verifier: { base_role: "researcher" } } },
      });

      const getGlobal = await fetch(`${baseUrl}/api/team-flow?mode=balanced`);
      assert.equal(((await getGlobal.json()) as { gate_ok: boolean }).gate_ok, true);

      const getProject = await fetch(`${baseUrl}/api/team-flow?mode=balanced&repo_root=${encodeURIComponent(repoProject)}`);
      const projectPreview = (await getProject.json()) as { gate_ok: boolean; gate_reason: string };
      assert.equal(projectPreview.gate_ok, false);
      assert.match(projectPreview.gate_reason, /researcher/i);

      const getSession = await fetch(`${baseUrl}/api/team-flow?mode=balanced&swarm_id=${encodeURIComponent(swarm.id)}`);
      const sessionPreview = (await getSession.json()) as { gate_ok: boolean; gate_reason: string };
      assert.equal(sessionPreview.gate_ok, false);
      assert.match(sessionPreview.gate_reason, /researcher/i);

      const postResetSession = await fetch(`${baseUrl}/api/team-flow`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: baseUrl },
        body: JSON.stringify({
          op: "reset",
          expected_revision: 2,
          swarm_id: swarm.id,
          action_token: engine.getUiActionToken(),
        }),
      });
      assert.equal(postResetSession.status, 200);
      const resetJson = (await postResetSession.json()) as { team_flow: TeamFlowProfile; gate_ok: boolean };
      assert.deepEqual(resetJson.team_flow.modes.balanced.review_slots.map((s) => s.staff_id), ["st-claude"]);
      assert.equal(resetJson.gate_ok, false);

      // Partial HTTP save (toggling enabled/council_enabled via diffTeamFlowPatch) in repoProject must NOT freeze st-claude for repoBase.
      const baseDefaultsInProj = engine.getTeamFlowProfile({ repoRoot: repoProject });
      const draftToggle = structuredClone(baseDefaultsInProj);
      draftToggle.enabled = true;
      draftToggle.modes.balanced.council_enabled = true;
      const patch = diffTeamFlowPatch(baseDefaultsInProj, draftToggle);
      assert.equal(patch.modes?.balanced?.review_slots, undefined);
      const postPartial = await fetch(`${baseUrl}/api/team-flow`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: baseUrl },
        body: JSON.stringify({
          op: "save",
          ...patch,
          expected_revision: 3,
          repo_root: repoProject,
          action_token: engine.getUiActionToken(),
        }),
      });
      assert.equal(postPartial.status, 200);
      const getBaseAfterPartial = await fetch(`${baseUrl}/api/team-flow?mode=balanced&repo_root=${encodeURIComponent(repoBase)}`);
      const basePreview = (await getBaseAfterPartial.json()) as { team_flow: TeamFlowProfile; gate_ok: boolean };
      assert.equal(basePreview.team_flow.enabled, true);
      assert.equal(basePreview.team_flow.modes.balanced.council_enabled, true);
      assert.deepEqual(basePreview.team_flow.modes.balanced.review_slots.map((s) => s.staff_id), ["st-scoped", "st-claude"]);
      assert.equal(basePreview.gate_ok, true);
    } finally {
      server.close();
      engine.shutdown();
      db.close();
    }
  });
});
