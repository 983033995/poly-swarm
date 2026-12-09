import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { REAL_BACKEND_IDS } from "../src/core/adapters/registry.js";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { runGit } from "../src/core/worktree.js";
import { createPolySwarmMcpServer } from "../src/server/mcp.js";
import { measureMcpPayloadBytes } from "../src/server/mcp_budget.js";
import {
  MCP_TEXT_SUMMARY_MAX_BYTES,
  buildModelText,
  formatCompaniesText,
  formatCouncilPlanText,
  formatCouncilPreviewText,
  formatDeliverableWorkflowText,
  formatDevelopmentPlanText,
  formatSchedulePlanText,
  formatScheduleReceiptText,
  formatStaffText,
  formatTeamBindingText,
  formatTeamsListText,
  formatTeamWorkflowDefaultText,
  formatWorkflowRouteText,
  type TextSection,
} from "../src/server/mcp_text.js";

const tmpDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const textOfSections = (sections: TextSection[]): string =>
  sections.flatMap((section) => [...(section.title ? [section.title] : []), ...section.lines]).join("\n");

const FORBIDDEN = ["ui_action_token", "profile_path", "env_file", "SECRET-TOKEN", "api_key", "takeover"];

function assertWhitelisted(text: string): void {
  for (const token of FORBIDDEN) {
    assert.ok(!text.includes(token), `text summary must not leak '${token}': ${text}`);
  }
}

type ToolResult = {
  isError?: boolean;
  content: Array<{ type?: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};
type ToolHandler = (args: Record<string, unknown>, extra?: unknown) => Promise<ToolResult>;

interface Harness {
  engine: PolySwarmEngine;
  db: PolySwarmDB;
  repo: string;
  swarmId: string;
  teamId: string;
  tools: Record<string, { handler: ToolHandler }>;
}

async function makeHarness(): Promise<Harness> {
  const dataDir = makeTempDir("poly-mcp-text-");
  const repo = fs.realpathSync(makeTempDir("poly-mcp-text-repo-"));
  await runGit(repo, ["init", "-b", "main"]);
  await runGit(repo, ["config", "user.name", "Poly Test"]);
  await runGit(repo, ["config", "user.email", "poly@example.com"]);
  fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n", "utf8");
  await runGit(repo, ["add", "-A"]);
  await runGit(repo, ["commit", "-m", "init"]);

  const configPath = path.join(dataDir, "backends.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({ backends: Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])) }),
  );
  const db = new PolySwarmDB(dataDir);
  const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(configPath) });
  db.upsertCompany({ id: "cmp-codex", backend: "codex", name: "Codex Account" });
  db.upsertCompany({ id: "cmp-grok", backend: "grok", name: "Grok Account" });
  db.setAppKv("staff_roster", [
    {
      id: "st-author", name: "Author One", title: "Engineer", avatar: "mia",
      backend: "codex", model: "gpt-fixture", role: "author", capability: "author",
      company_id: "cmp-codex", enabled: true,
    },
    {
      id: "st-review", name: "Reviewer Two", title: "Reviewer", avatar: "leo",
      backend: "grok", model: "grok-fixture", role: "verifier", capability: "verifier",
      company_id: "cmp-grok", enabled: true,
    },
  ]);
  const swarm = await engine.createSwarm({ title: "Echo Text Wave", repo_root: repo, conversation_id: "chat-echo" });
  const server = createPolySwarmMcpServer(engine, (id) => `http://127.0.0.1:0/?swarm_id=${id ?? ""}`, false);
  const tools = (server as unknown as { _registeredTools: Record<string, { handler: ToolHandler }> })._registeredTools;
  return { engine, db, repo, swarmId: swarm.id, teamId: swarm.team_id!, tools };
}

async function callTool(h: Harness, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = h.tools[name];
  assert.ok(tool, `tool '${name}' must be registered`);
  return tool!.handler(args, {});
}

describe("buildModelText budget and prefix", () => {
  it("preserves the compatibility prefix and appends whitelisted lines", () => {
    const text = buildModelText("Original prefix line.", [{ title: "Section:", lines: ["- a=1", "- b=2"] }]);
    assert.ok(text.startsWith("Original prefix line."), text);
    assert.ok(text.includes("- a=1") && text.includes("- b=2"), text);
  });

  it("truncates oversized summaries to the 16 KiB UTF-8 budget with an omission marker", () => {
    const lines: string[] = [];
    for (let i = 0; i < 4000; i++) lines.push(`- 中文行 ${i} ${"内容".repeat(20)}`);
    const text = buildModelText("Prefix survives.", [{ title: "Dump:", lines }]);
    assert.ok(Buffer.byteLength(text, "utf8") <= MCP_TEXT_SUMMARY_MAX_BYTES, `bytes=${Buffer.byteLength(text, "utf8")}`);
    assert.ok(text.startsWith("Prefix survives."), text.slice(0, 80));
    assert.ok(/omitted \d+ lines|…\[truncated\]/.test(text), "must mark omission explicitly");
  });

  it("keeps the combined payload within the shared 28 KiB MCP budget when structuredContent is large", () => {
    const structuredContent = { blob: "x".repeat(20 * 1024) };
    const lines: string[] = [];
    for (let i = 0; i < 2000; i++) lines.push(`- line ${i} ${"y".repeat(40)}`);
    const text = buildModelText("Prefix.", [{ lines }], { structuredContent });
    assert.ok(measureMcpPayloadBytes(text, structuredContent) <= 28 * 1024, "combined payload must fit 28 KiB");
    assert.ok(Buffer.byteLength(text, "utf8") <= MCP_TEXT_SUMMARY_MAX_BYTES);
  });
});

describe("per-operation text summaries expose core fields and stay whitelisted", () => {
  const poison = { ui_action_token: "SECRET-TOKEN", profile_path: "/root/profile_path", env_file: "/root/env_file", api_key: "SECRET", takeover: {} };

  it("staff", () => {
    const row = {
      id: "st-author", name: "Author One", role: "author", backend: "codex",
      model: "gpt-fixture", company_id: "cmp-codex",
      performance: { completed_turns: 3, failed_turns: 1, cancelled_turns: 0, running_turns: 2 },
      ...poison,
    };
    const text = textOfSections(formatStaffText([row]));
    for (const needle of ["staff_id=st-author", "Author One", "role=author", "backend=codex", "model=gpt-fixture", "company_id=cmp-codex", "turns=6"]) {
      assert.ok(text.includes(needle), `missing ${needle}: ${text}`);
    }
    assertWhitelisted(text);
  });

  it("companies", () => {
    const text = textOfSections(formatCompaniesText([
      { id: "cmp-codex", name: "Codex Account", backend: "codex", status: "ready", default_model: "gpt-fixture", ...poison },
    ]));
    for (const needle of ["company_id=cmp-codex", "Codex Account", "backend=codex", "status=ready", "default_model=gpt-fixture"]) {
      assert.ok(text.includes(needle), `missing ${needle}: ${text}`);
    }
    assertWhitelisted(text);
  });

  it("preview_council", () => {
    const text = textOfSections(formatCouncilPreviewText({
      routing_enabled: true,
      mode: "balanced",
      council: {
        enabled: true,
        mode: "host_plus_one",
        host_participates: false,
        host_context: { host: "antigravity", vendor_family: "google" },
        primary_external: { staff_id: "st-author", name: "Author One", backend: "codex", model: "gpt-fixture", vendor_family: "openai", ...poison },
        secondary_external: null,
        skipped: [{ staff_id: "st-skip", name: "Skip", vendor_family: "google", reason: "same_vendor_as_host" }],
      },
    }));
    for (const needle of [
      "routing_enabled=true", "mode=balanced", "council.enabled=true", "council_mode=host_plus_one",
      "host_vendor_family=google", "primary_external: staff_id=st-author", "backend=codex",
      "vendor_family=openai", "reason=same_vendor_as_host",
    ]) assert.ok(text.includes(needle), `missing ${needle}: ${text}`);
    assertWhitelisted(text);
  });

  it("get_plan", () => {
    const text = textOfSections(formatCouncilPlanText({
      plan_id: "plan-123", revision: 4, summary: "Ship echo fix",
      acceptance: ["text visible", "tests pass"], council_workers: ["reviewer"], host_vendor_family: "openai", swarm_id: "sw-1",
      ...poison,
    }));
    for (const needle of ["plan_id=plan-123", "revision=4", "Ship echo fix", "text visible", "council_workers=reviewer", "swarm_id=sw-1"]) {
      assert.ok(text.includes(needle), `missing ${needle}: ${text}`);
    }
    assertWhitelisted(text);
  });

  it("teams list and team binding", () => {
    const list = textOfSections(formatTeamsListText([{
      team: { id: "team-1", name: "Echo Team", repo_root: "/repo/echo", status: "active", active_swarm_id: "sw-1" },
      wave_count: 2, bound_conversations: 1, is_bound_to_current: true, ...poison,
    }]));
    for (const needle of ["team_id=team-1", "Echo Team", "repo_root=/repo/echo", "active_swarm_id=sw-1", "waves=2", "bound=1", "bound_to_current"]) {
      assert.ok(list.includes(needle), `missing ${needle}: ${list}`);
    }
    assertWhitelisted(list);

    const binding = textOfSections(formatTeamBindingText({
      team: { id: "team-1", name: "Echo Team", repo_root: "/repo/echo", status: "active", active_swarm_id: "sw-1" },
      swarm: { id: "sw-1", status: "active", base_branch: "main" },
      binding: { conversation_id: "chat-echo", team_id: "team-1" },
      handoff_context: "Members: @a; Conclusions: ready",
      ...poison,
    }));
    for (const needle of ["team_id=team-1", "swarm_id=sw-1", "base_branch=main", "bound_conversation_id=chat-echo", "handoff_summary="]) {
      assert.ok(binding.includes(needle), `missing ${needle}: ${binding}`);
    }
    assertWhitelisted(binding);
  });

  it("workflow_route", () => {
    const text = textOfSections(formatWorkflowRouteText({
      workflow_id: "reviewed_change", status: "ready", reason: "authorized write",
      preview_id: "preview-abc", swarm_id: "sw-1", team_id: "team-1", question: "q?",
      seats: [
        { name: "Author One", backend: "codex", role: "author", slot: "author" },
        { name: "Reviewer Two", backend: "grok", role: "verifier", slot: "reviewer" },
      ],
      ...poison,
    }));
    for (const needle of ["workflow_id=reviewed_change", "status=ready", "reason=authorized write", "preview_id=preview-abc", "swarm_id=sw-1", "team_id=team-1", "author: Author One", "reviewer: Reviewer Two"]) {
      assert.ok(text.includes(needle), `missing ${needle}: ${text}`);
    }
    assertWhitelisted(text);
  });

  it("development_plan", () => {
    const text = textOfSections(formatDevelopmentPlanText({
      state: "running", preview_id: "preview-abc", run_id: "run-1", swarm_id: "sw-1", title: "Echo",
      candidate_sha: "a".repeat(40), verified: true,
      tasks: [{
        id: "task-1", title: "Fix text", state: "integrated", sha: "b".repeat(40),
        reviews: [{ staff_id: "st-review", required: true, state: "passed", sha: "b".repeat(40) }],
      }],
      integration_reviews: [{ staff_id: "st-review", required: true, state: "passed", sha: "a".repeat(40) }],
      ...poison,
    }));
    for (const needle of ["state=running", "preview_id=preview-abc", "run_id=run-1", "swarm_id=sw-1", "candidate_sha=", "task_id=task-1", "state=integrated", "st-review:passed", "Integration reviews:"]) {
      assert.ok(text.includes(needle), `missing ${needle}: ${text}`);
    }
    assertWhitelisted(text);
  });

  it("team_workflow_default", () => {
    const text = textOfSections(formatTeamWorkflowDefaultText({
      team_id: "team-1", workflow_id: "business_decision", enabled: true, revision: 3,
      draft: { template_id: "business_decision", steps: [{ id: "draft", enabled: true, staff_id: "st-author" }] },
      seats: [{ id: "st-author", name: "Author One", backend: "codex" }],
      ...poison,
    }));
    for (const needle of ["team_id=team-1", "workflow_id=business_decision", "enabled=true", "revision=3", "template_id=business_decision", "step_id=draft", "staff_id=st-author"]) {
      assert.ok(text.includes(needle), `missing ${needle}: ${text}`);
    }
    assertWhitelisted(text);
  });

  it("deliverable_workflow", () => {
    const text = textOfSections(formatDeliverableWorkflowText({
      swarm_id: "sw-1", op: "get", revision: 2, template_id: "business_decision", status: "started",
      run_id: "run-1", route_workflow_id: "business_decision",
      seats: [{ id: "st-author", name: "Author One", backend: "codex" }],
      ...poison,
    }));
    for (const needle of ["swarm_id=sw-1", "op=get", "revision=2", "template_id=business_decision", "status=started", "staff_id=st-author", "Author One"]) {
      assert.ok(text.includes(needle), `missing ${needle}: ${text}`);
    }
    assertWhitelisted(text);
  });

  it("swarm_schedule preview and dispatch", () => {
    const seat = {
      staff_id: "st-author", name: "Author One", backend: "codex", model: "gpt-fixture",
      company_id: "cmp-codex", role: "author", ...poison,
    };
    const plan = formatSchedulePlanText({ strategy: "auto", effective_strategy: "balanced", task: "write", risk: "normal", primary: seat, reviewer: null, reasons: ["picked writer"] });
    const planText = textOfSections(plan);
    for (const needle of ["strategy=auto", "primary: staff_id=st-author", "backend=codex", "model=gpt-fixture", "company_id=cmp-codex", "picked writer"]) {
      assert.ok(planText.includes(needle), `missing ${needle}: ${planText}`);
    }
    assertWhitelisted(planText);

    const receipt = formatScheduleReceiptText({
      status: "dispatched", swarm_id: "sw-1",
      plan: { strategy: "auto", effective_strategy: "balanced", task: "write", risk: "normal", primary: seat, reviewer: null, reasons: [] },
      workers: ["dev-1"],
      snapshot: { workers: [{ name: "dev-1", state: "working" }] },
    });
    const receiptText = textOfSections(receipt);
    for (const needle of ["status=dispatched", "swarm_id=sw-1", "primary: staff_id=st-author", "backend=codex", "company_id=cmp-codex", "state=working"]) {
      assert.ok(receiptText.includes(needle), `missing ${needle}: ${receiptText}`);
    }
    assertWhitelisted(receiptText);
  });
});

describe("MCP tool content[0].text exposes core fields end-to-end", () => {
  it("returns staff, companies, teams, council preview, get_plan, team default and deliverable text", async () => {
    const h = await makeHarness();
    try {
      const staff = await callTool(h, "poly_swarm", { action: "staff" });
      const staffText = staff.content[0]?.text ?? "";
      assert.ok(staffText.includes("staff_id=st-author"), staffText);
      assert.ok(staffText.includes("company_id=cmp-codex"), staffText);
      assertWhitelisted(staffText);

      const companies = await callTool(h, "poly_swarm", { action: "companies" });
      const companiesText = companies.content[0]?.text ?? "";
      assert.ok(companiesText.includes("company_id=cmp-codex"), companiesText);
      assert.ok(companiesText.includes("Codex Account"), companiesText);
      assertWhitelisted(companiesText);

      const teams = await callTool(h, "poly_swarm", { action: "teams", conversation_id: "chat-echo" });
      const teamsText = teams.content[0]?.text ?? "";
      assert.ok(teamsText.includes(`team_id=${h.teamId}`), teamsText);
      assert.ok(teamsText.includes(`active_swarm_id=${h.swarmId}`), teamsText);

      const council = await callTool(h, "poly_swarm", { action: "preview_council", mode: "balanced" });
      const councilText = council.content[0]?.text ?? "";
      assert.ok(councilText.includes("council.enabled="), councilText);
      assert.ok(councilText.includes("council_mode="), councilText);
      assert.ok(councilText.includes("routing_enabled="), councilText);
      assert.ok(councilText.includes("host_vendor_family="), councilText);
      assertWhitelisted(councilText);

      await h.engine.freezeCouncilPlan({
        swarm_id: h.swarmId, request_id: "req-echo-1", summary: "Ship MCP text fix",
        acceptance: ["text visible", "tests pass"], council_workers: ["@Reviewer Two"],
      });
      const plan = await callTool(h, "poly_swarm", { action: "get_plan", swarm_id: h.swarmId });
      const planText = plan.content[0]?.text ?? "";
      assert.ok(planText.includes("plan_id="), planText);
      assert.ok(planText.includes("Ship MCP text fix"), planText);
      assert.ok(planText.includes("acceptance="), planText);
      assert.ok(planText.includes("council_workers="), planText);

      const teamDefault = await callTool(h, "poly_team_workflow_default", { op: "get", team_id: h.teamId });
      const teamDefaultText = teamDefault.content[0]?.text ?? "";
      assert.notEqual(teamDefaultText.trim(), "ok");
      assert.ok(teamDefaultText.includes(`team_id=${h.teamId}`), teamDefaultText);
      assert.ok(teamDefaultText.includes("workflow_id="), teamDefaultText);
      assert.ok(teamDefaultText.includes("enabled="), teamDefaultText);
      assert.ok(teamDefaultText.includes("revision="), teamDefaultText);

      const deliverable = await callTool(h, "poly_deliverable_workflow", { op: "get", swarm_id: h.swarmId });
      const deliverableText = deliverable.content[0]?.text ?? "";
      assert.notEqual(deliverableText.trim(), "ok");
      assert.ok(deliverableText.includes(`swarm_id=${h.swarmId}`), deliverableText);
      assert.ok(deliverableText.includes("op=get"), deliverableText);
      assert.ok(deliverableText.includes("template_id="), deliverableText);
      assert.ok(deliverableText.includes("revision="), deliverableText);

      const route = await callTool(h, "poly_workflow_route", {
        op: "preview", conversation_id: "chat-echo", title: "Write an article",
        request: "Write a short article about text visibility.", repo_root: h.repo,
        intent: {
          kind: "article", scope: "read_only", confidence: "high",
          reason: "content only", deliverable: "article", risk: "normal",
        },
      });
      const routeText = route.content[0]?.text ?? "";
      assert.ok(routeText.includes("workflow_id="), routeText);
      assert.ok(routeText.includes("status="), routeText);
      assert.ok(routeText.includes("reason="), routeText);

      const devPlan = await callTool(h, "poly_development_plan", { op: "status", conversation_id: "chat-echo" });
      const devPlanText = devPlan.content[0]?.text ?? "";
      assert.ok(devPlanText.includes("state="), devPlanText);
    } finally {
      h.db.close();
    }
  });
});
