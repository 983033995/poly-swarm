import type { AdapterRunInput } from "../src/core/adapters/base.js";
import { createCommitCalibrationExecutor, makeTestCliBinary, qualifyTestAuthorCommit } from "./helpers/commit_qualification.js";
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
import { STAFF_SCHEDULE_SCHEMA } from "../src/core/staff_scheduler.js";
import { createPolySwarmMcpServer } from "../src/server/mcp.js";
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

  it("truncates oversized summaries to the 16 KiB serialized budget, keeps leading ids and marks omission", () => {
    const lines: string[] = ["- staff_id=first-seat · state=working"];
    for (let i = 0; i < 4000; i++) lines.push(`- 中文行 ${i} ${"内容".repeat(20)}`);
    const text = buildModelText("Prefix survives.", [{ title: "Dump:", critical: true, lines }]);
    assert.ok(Buffer.byteLength(JSON.stringify(text), "utf8") <= MCP_TEXT_SUMMARY_MAX_BYTES, `serialized=${Buffer.byteLength(JSON.stringify(text), "utf8")}`);
    assert.ok(text.startsWith("Prefix survives."), text.slice(0, 80));
    assert.ok(text.includes("staff_id=first-seat"), "leading seat id must be kept");
    assert.ok(/omitted \d+ line/.test(text), "must mark omission explicitly");
  });

  it("decouples the text budget from structuredContent (a large structured payload never drops seats)", () => {
    const structuredContent = { blob: "x".repeat(40 * 1024), keep: "unchanged" };
    const before = JSON.stringify(structuredContent);
    const text = buildModelText("Prefix.", [{ title: "Seats:", critical: true, lines: ["- staff_id=st-author · state=working"] }], { structuredContent });
    assert.equal(JSON.stringify(structuredContent), before, "structuredContent contract must not be mutated");
    assert.ok(text.includes("staff_id=st-author"), text);
    assert.ok(text.includes("state=working"), text);
    assert.ok(!text.includes("omitted"), "small complete text must not be truncated because structuredContent is large");
    assert.ok(Buffer.byteLength(JSON.stringify(text), "utf8") <= MCP_TEXT_SUMMARY_MAX_BYTES);
  });

  it("keeps every seat when the complete text fits near the 16 KiB ceiling", () => {
    const serialized = (value: string) => Buffer.byteLength(JSON.stringify(value), "utf8");
    const lines: string[] = [];
    let i = 0;
    while (true) {
      const next = `- staff_id=seat-${i} · state=working`;
      const full = `Prefix.\n${[...lines, next].join("\n")}`;
      if (serialized(full) > MCP_TEXT_SUMMARY_MAX_BYTES) break;
      lines.push(next);
      i++;
    }
    assert.ok(i > 50, "test must build a near-ceiling list");
    const text = buildModelText("Prefix.", [{ critical: true, lines }]);
    assert.equal(text, `Prefix.\n${lines.join("\n")}`, "complete text at the ceiling must be returned verbatim");
    assert.ok(!/omitted/.test(text));
    for (let k = 0; k < i; k++) assert.ok(text.includes(`staff_id=seat-${k}`), `seat-${k} dropped`);
  });

  it("shortens an over-long prefix so key ids and a truncation marker still fit", () => {
    const base = "前缀".repeat(4000);
    assert.ok(Buffer.byteLength(JSON.stringify(base), "utf8") > MCP_TEXT_SUMMARY_MAX_BYTES);
    const text = buildModelText(base, [{ title: "Seats:", lines: ["- staff_id=st-author · state=working", "- staff_id=st-second"] }]);
    assert.ok(Buffer.byteLength(JSON.stringify(text), "utf8") <= MCP_TEXT_SUMMARY_MAX_BYTES, `serialized=${Buffer.byteLength(JSON.stringify(text), "utf8")}`);
    assert.ok(text.includes("staff_id=st-author"), text.slice(-200));
    assert.ok(/omitted \d+ line|prefix truncated/.test(text), "must disclose prefix/line truncation");
  });

  it("yields a long prefix so main and review seats survive (dispatch receipt, 16,150/16,100 B)", () => {
    const ser = (value: string) => Buffer.byteLength(JSON.stringify(value), "utf8");
    for (const n of [16150, 16100]) {
      const sections = formatScheduleReceiptText({
        status: "dispatched", swarm_id: "sw-1",
        plan: {
          strategy: "auto", effective_strategy: "balanced", task: "write", risk: "normal",
          primary: { staff_id: "primary-1", name: "Writer", backend: "codex", model: "m", company_id: "c", role: "author" },
          reviewer: { staff_id: "review-1", name: "Reviewer", backend: "grok", model: "g", company_id: "c2", role: "verifier" },
          reasons: [],
        },
        workers: ["w-1", "w-2"],
      }, { workers: [{ name: "w-1", state: "working" }, { name: "w-2", state: "working" }] });
      const text = buildModelText("B".repeat(n), sections);
      assert.ok(ser(text) <= MCP_TEXT_SUMMARY_MAX_BYTES, `${n}: ${ser(text)}`);
      assert.ok(/prefix truncated/.test(text), `${n}: long prefix must yield`);
      for (const needle of ["status=dispatched", "swarm_id=sw-1", "staff_id=primary-1", "staff_id=review-1"]) {
        assert.ok(text.includes(needle), `${n} missing ${needle}: ${text.slice(-200)}`);
      }
    }
  });

  it("yields a long prefix so council and development key blocks survive", () => {
    const ser = (value: string) => Buffer.byteLength(JSON.stringify(value), "utf8");
    const councilText = buildModelText("B".repeat(16210), formatCouncilPlanText({
      plan_id: "plan-1", revision: 2, swarm_id: "sw-9", summary: "S".repeat(20000),
      acceptance: ["A".repeat(4000)], council_workers: ["review-a", "review-b"], host_vendor_family: "openai",
    }));
    assert.ok(ser(councilText) <= MCP_TEXT_SUMMARY_MAX_BYTES);
    assert.ok(/prefix truncated/.test(councilText), "council long prefix must yield");
    for (const needle of ["plan_id=plan-1", "swarm_id=sw-9", "council_workers=review-a"]) {
      assert.ok(councilText.includes(needle), `council missing ${needle}: ${councilText.slice(-200)}`);
    }

    const devText = buildModelText("B".repeat(16210), formatDevelopmentPlanText({
      state: "running", preview_id: "preview-9", run_id: "run-9", swarm_id: "sw-9",
      candidate_sha: "c".repeat(40), title: "T".repeat(20000),
      tasks: [{ id: "task-9", state: "integrated", sha: "d".repeat(40), reviews: [{ staff_id: "rev-9", required: true, state: "passed", sha: "d".repeat(40) }] }],
      integration_reviews: [{ staff_id: "rev-int", required: true, state: "passed", sha: "e".repeat(40) }],
    }));
    assert.ok(ser(devText) <= MCP_TEXT_SUMMARY_MAX_BYTES);
    assert.ok(/prefix truncated/.test(devText), "development long prefix must yield");
    for (const needle of ["preview_id=preview-9", "run_id=run-9", "swarm_id=sw-9", "task_id=task-9", "rev-9:passed"]) {
      assert.ok(devText.includes(needle), `development missing ${needle}: ${devText.slice(-200)}`);
    }

    const previewText = buildModelText("B".repeat(16210), formatCouncilPreviewText({
      routing_enabled: true, mode: "balanced",
      council: {
        enabled: true, mode: "dual_external", host_context: { host: "codex", vendor_family: "openai" },
        primary_external: { staff_id: "st-p", name: "Primary", backend: "codex", model: "m", vendor_family: "openai" },
        secondary_external: { staff_id: "st-s", name: "Second", backend: "grok", model: "g", vendor_family: "xai" },
      },
    }));
    assert.ok(ser(previewText) <= MCP_TEXT_SUMMARY_MAX_BYTES);
    assert.ok(/prefix truncated/.test(previewText), "council preview long prefix must yield");
    for (const needle of ["routing_enabled=true", "staff_id=st-p", "staff_id=st-s"]) {
      assert.ok(previewText.includes(needle), `preview missing ${needle}: ${previewText.slice(-200)}`);
    }
  });

  it("counts JSON escaping toward the 16 KiB serialized text budget and keeps key IDs", () => {
    const backslashLine = `- blob=${"\\".repeat(10000)}`;
    const text = buildModelText("Prefix.", [{ critical: true, lines: ["- staff_id=st-author", backslashLine] }]);
    assert.ok(Buffer.byteLength(JSON.stringify(text), "utf8") <= MCP_TEXT_SUMMARY_MAX_BYTES, `serialized=${Buffer.byteLength(JSON.stringify(text), "utf8")}`);
    assert.ok(text.includes("staff_id=st-author"), "high-priority ID line must survive");
    assert.ok(/omitted \d+ line/.test(text), "escaping overflow must be disclosed");
  });

  it("truncates multibyte UTF-8 without splitting code points", () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `- staff_id=席-${i} · 状态=运行中 · 说明=${"多字节".repeat(10)}`);
    const text = buildModelText("前缀", [{ critical: true, lines }]);
    assert.ok(Buffer.byteLength(JSON.stringify(text), "utf8") <= MCP_TEXT_SUMMARY_MAX_BYTES);
    assert.equal(JSON.parse(JSON.stringify(text)), text, "no lone surrogates");
    assert.ok(text.includes("staff_id=席-0"), "leading multibyte id must be kept");
    assert.ok(/omitted \d+ line/.test(text));
  });

  it("skips an over-long line and keeps later short ids instead of stopping", () => {
    const text = buildModelText("Prefix.", [{ critical: true, lines: [
      `- summary=${"S".repeat(20000)}`,
      "- swarm_id=sw-1 · status=ready",
      "- staff_id=st-1 · state=working",
    ] }]);
    assert.ok(Buffer.byteLength(JSON.stringify(text), "utf8") <= MCP_TEXT_SUMMARY_MAX_BYTES);
    assert.ok(text.includes("swarm_id=sw-1"), text.slice(-160));
    assert.ok(text.includes("staff_id=st-1"), text.slice(-160));
    assert.ok(/omitted \d+ line/.test(text));
  });

  it("shortens a ~16 KiB prefix that only leaves room for a title + marker", () => {
    // base + marker fits, but base + this seat line does not: the prefix must yield.
    const base = "B".repeat(16250);
    assert.ok(Buffer.byteLength(JSON.stringify(base), "utf8") <= MCP_TEXT_SUMMARY_MAX_BYTES);
    const seatLine = `- staff_id=st-author · name=${"N".repeat(110)} · state=working`;
    const text = buildModelText(base, [{ title: "Seats:", critical: true, lines: [seatLine] }]);
    assert.ok(Buffer.byteLength(JSON.stringify(text), "utf8") <= MCP_TEXT_SUMMARY_MAX_BYTES);
    assert.ok(text.includes("staff_id=st-author"), text.slice(-200));
    assert.ok(/prefix truncated/.test(text), "long prefix must be shortened and disclosed");
  });

  it("keeps key ids/seats ahead of long free text across formatters", () => {
    const ser = (value: string) => Buffer.byteLength(JSON.stringify(value), "utf8");
    const long = (n: number) => "Z".repeat(n);

    const routeText = buildModelText("route", formatWorkflowRouteText({
      workflow_id: "reviewed_change", status: "ready", preview_id: "preview-1", swarm_id: "sw-1",
      reason: long(20000), next_step: long(5000),
      seats: [
        { name: "Writer", backend: "codex", role: "author", slot: "author" },
        { name: "Reviewer", backend: "grok", role: "verifier", slot: "reviewer" },
      ],
    }), {});
    assert.ok(ser(routeText) <= MCP_TEXT_SUMMARY_MAX_BYTES);
    for (const needle of ["preview_id=preview-1", "swarm_id=sw-1", "author: Writer", "reviewer: Reviewer"]) {
      assert.ok(routeText.includes(needle), `missing ${needle}: ${routeText.slice(-200)}`);
    }

    const devText = buildModelText("dev", formatDevelopmentPlanText({
      state: "running", preview_id: "preview-2", run_id: "run-1", swarm_id: "sw-2",
      candidate_sha: "c".repeat(40), title: long(20000), error: long(20000),
      tasks: [{
        id: "task-1", state: "integrated", sha: "d".repeat(40), title: long(20000),
        reviews: [{ staff_id: "rev-1", required: true, state: "passed", sha: "d".repeat(40) }],
      }],
    }), {});
    assert.ok(ser(devText) <= MCP_TEXT_SUMMARY_MAX_BYTES);
    for (const needle of ["preview_id=preview-2", "run_id=run-1", "swarm_id=sw-2", "task_id=task-1", "state=integrated", "rev-1:passed"]) {
      assert.ok(devText.includes(needle), `missing ${needle}: ${devText.slice(-200)}`);
    }

    const schedText = buildModelText("sched", formatScheduleReceiptText({
      status: "dispatched", swarm_id: "sw-3", error: long(20000),
      plan: {
        strategy: "auto", effective_strategy: "balanced", task: "write", risk: "normal",
        primary: { staff_id: "st-1", name: "A", backend: "codex", model: "m", company_id: "c", role: "author" },
        reviewer: null, reasons: [],
      },
      workers: ["w-1"],
    }, { workers: [{ name: "w-1", state: "working" }] }), {});
    assert.ok(ser(schedText) <= MCP_TEXT_SUMMARY_MAX_BYTES);
    for (const needle of ["status=dispatched", "swarm_id=sw-3", "staff_id=st-1", "state=working"]) {
      assert.ok(schedText.includes(needle), `missing ${needle}: ${schedText.slice(-200)}`);
    }

    const councilText = buildModelText("council", formatCouncilPreviewText({
      routing_enabled: true, mode: "balanced",
      council: {
        enabled: true, mode: "dual_external", host_context: { host: "codex", vendor_family: "openai" },
        primary_external: { staff_id: "st-primary", name: "Primary", backend: "codex", model: "m", vendor_family: "openai" },
        secondary_external: { staff_id: "st-second", name: "Second", backend: "grok", model: "g", vendor_family: "xai" },
        skipped: Array.from({ length: 800 }, (_, i) => ({ staff_id: `skip-${i}`, name: `S${i}`, vendor_family: "v", reason: "ineligible" })),
      },
    }), {});
    assert.ok(ser(councilText) <= MCP_TEXT_SUMMARY_MAX_BYTES);
    for (const needle of ["routing_enabled=true", "council.enabled=true", "staff_id=st-primary", "staff_id=st-second"]) {
      assert.ok(councilText.includes(needle), `missing ${needle}: ${councilText.slice(-200)}`);
    }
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
      snapshot: {
        workers: [{ state: "working" }, { state: "done" }, { state: "blocked" }],
        team_task: { template: "reviewed_change", stage: "review", next_actor: "reviewer" },
      },
      // handoff_context is free text from blackboard/acceptance and may carry secrets.
      ...{ handoff_context: "Recent board: SECRET-TOKEN /root/profile_path" },
      ...poison,
    }));
    for (const needle of [
      "team_id=team-1", "swarm_id=sw-1", "base_branch=main", "bound_conversation_id=chat-echo",
      "member_count=3", "working=1", "done=1", "blocked=1",
      "team_task=reviewed_change/review · next_actor=reviewer",
    ]) {
      assert.ok(binding.includes(needle), `missing ${needle}: ${binding}`);
    }
    assert.ok(!binding.includes("handoff_summary"), "raw handoff text must not be copied into the first block");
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

  it("echoes preview-only dispatch constraints and selected agent settings in text-only hosts", () => {
    const text = textOfSections(formatDevelopmentPlanText({
      state: "ready", preview_id: "preview-1",
      tasks: [
        { id: "api", state: "waiting", author_staff_id: "one", workspace_mode: "branch", initial_dispatch: { kind: "first_batch" } },
        { id: "ui", state: "waiting", depends_on: ["api"], initial_dispatch: { kind: "dependencies" } },
        { id: "doc", state: "waiting", initial_dispatch: { kind: "author_busy", task_id: "api" } },
        { id: "extra", state: "waiting", initial_dispatch: { kind: "author_limit", limit: 3 } },
      ],
      preview_seats: [{ staff_id: "one", backend: "codex", model: "alpha", effort: "high", ...poison }],
      agent_contracts: [{ staff_id: "one", protocol: "headless_cli", supports_resume: true, approval_bridge: false,
        readonly_tier: null, commit_qualified: { new: true, resumed: false }, ...poison }],
      review_policy: { source: "fixed_commit_diff", patch_limit_bytes: 24576, trigger_limit_bytes: 28672,
        commands_allowed: false, integration_basis: "base_to_candidate", ...poison },
    }));
    for (const value of ["author=one", "workspace=branch", "initial=first_batch", "initial=dependencies:api",
      "initial=author_busy:api", "initial=author_limit:3", "staff_id=one", "backend=codex", "model=alpha", "effort=high",
      "git_commit_new=true", "git_commit_resumed=false", "protocol=headless_cli", "approval_bridge=false", "patch_limit_bytes=24576"]) {
      assert.ok(text.includes(value), value);
    }
    assertWhitelisted(text);
  });

  it("shows usable assignment IDs and bound pending actions without leaking private inputs", () => {
    const review = { id: "item-1", staff_id: "critic", scope: "Review API", required: true, state: "waiting", ...poison };
    const text = textOfSections(formatDevelopmentPlanText({ state: "suggested", tasks: [{ id: "api", state: "waiting",
      author_staff_id: "writer", initial_dispatch: { kind: "first_batch" }, reviews: [review], ...poison }] }));
    for (const s of ["Draft only", "author=writer", "review_id=item-1", "required=true", "Review API"]) assert.ok(text.includes(s), s);
    assertWhitelisted(text);
    const sha = "a".repeat(40);
    const pending = textOfSections(formatDevelopmentPlanText({ state: "blocked", pending_actions: [{ next: "resume_review",
      owner: "reviewer", review_id: "item-1", staff_id: "critic", attempt: 2, trigger: 4, sha, ...poison }],
      integration_reviews: [{ ...review, sha, state: "blocked", patch_bytes: 301, block_reason: "evidence_missing" }] }));
    for (const s of ["next=resume_review", "owner=reviewer", "attempt=2", "trigger=4", sha, "patch_bytes=301", "block=evidence_missing"]) assert.ok(pending.includes(s), s);
    assertWhitelisted(pending);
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
    }, { workers: [{ name: "dev-1", state: "working" }] });
    const receiptText = textOfSections(receipt);
    for (const needle of ["status=dispatched", "swarm_id=sw-1", "primary: staff_id=st-author", "backend=codex", "company_id=cmp-codex", "state=working"]) {
      assert.ok(receiptText.includes(needle), `missing ${needle}: ${receiptText}`);
    }
    assertWhitelisted(receiptText);

    // A real dispatch receipt carries no snapshot; without one, seats render without state.
    const noSnapshot = textOfSections(formatScheduleReceiptText({
      status: "dispatched", swarm_id: "sw-1",
      plan: { strategy: "auto", effective_strategy: "balanced", task: "write", risk: "normal", primary: seat, reviewer: null, reasons: [] },
      workers: ["dev-1"],
    }));
    assert.ok(noSnapshot.includes("primary: staff_id=st-author"), noSnapshot);
    assert.ok(!noSnapshot.includes("state="), noSnapshot);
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

      // Real freeze_plan -> get_plan with a 17,000 B summary + long acceptance:
      // council_workers / swarm_id must survive before the long free text.
      await h.engine.freezeCouncilPlan({
        swarm_id: h.swarmId, request_id: "req-long-echo",
        summary: "S".repeat(17000),
        acceptance: ["A".repeat(4000), "B".repeat(4000)],
        council_workers: ["@Reviewer Two"],
      });
      const longPlan = await callTool(h, "poly_swarm", { action: "get_plan", swarm_id: h.swarmId });
      const longPlanText = longPlan.content[0]?.text ?? "";
      assert.ok(Buffer.byteLength(JSON.stringify(longPlanText), "utf8") <= MCP_TEXT_SUMMARY_MAX_BYTES, `serialized=${Buffer.byteLength(JSON.stringify(longPlanText), "utf8")}`);
      assert.ok(longPlanText.includes("plan_id="), longPlanText);
      assert.ok(longPlanText.includes("council_workers="), longPlanText);
      assert.ok(longPlanText.includes(`swarm_id=${h.swarmId}`), longPlanText);
      assert.ok(/omitted \d+ line/.test(longPlanText), `omission marker missing: ${longPlanText.slice(-200)}`);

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

      // Finding MCP-HANDOFF-RAW-CONTENT: attach must not copy raw blackboard text.
      h.db.postBoardMessage({
        swarm_id: h.swarmId, sender: "main", tag: "done",
        text: "Conclusion contains SECRET-TOKEN /root/profile_path and approval material",
      });
      const attach = await callTool(h, "poly_swarm", {
        action: "attach", team_id: h.teamId, swarm_id: h.swarmId, conversation_id: "chat-attach",
      });
      const attachText = attach.content[0]?.text ?? "";
      assert.ok(!attachText.includes("SECRET-TOKEN"), `raw handoff leaked into first block: ${attachText}`);
      assert.ok(!attachText.includes("profile_path"), attachText);
      assert.ok(attachText.includes(`team_id=${h.teamId}`), attachText);
      assert.ok(attachText.includes("member_count="), attachText);
      // The structuredContent contract is preserved as-is (handoff_context still present).
      assert.ok(Object.prototype.hasOwnProperty.call(attach.structuredContent ?? {}, "handoff_context"));

      // Reopen must also avoid copying raw blackboard text into the first block.
      const reopen = await callTool(h, "poly_swarm", {
        action: "reopen", team_id: h.teamId, swarm_id: h.swarmId, conversation_id: "chat-reopen",
      });
      const reopenText = reopen.content[0]?.text ?? "";
      assert.ok(!reopenText.includes("SECRET-TOKEN"), `reopen leaked raw handoff: ${reopenText}`);
      assert.ok(reopenText.includes(`swarm_id=${h.swarmId}`), reopenText);

      // New wave returns team + swarm; board secrets must not surface in text.
      const newWave = await callTool(h, "poly_swarm", {
        action: "new_wave", team_id: h.teamId, title: "Echo Wave 2", conversation_id: "chat-wave-2",
      });
      const newWaveText = newWave.content[0]?.text ?? "";
      assert.ok(!newWaveText.includes("SECRET-TOKEN"), `new_wave leaked raw handoff: ${newWaveText}`);
      assert.ok(newWaveText.includes(`team_id=${h.teamId}`), newWaveText);
      assert.ok(newWaveText.includes("swarm_id="), newWaveText);
    } finally {
      h.db.close();
    }
  });
});

describe("poly_swarm_schedule dispatch surfaces real seat state", () => {
  it("uses the fetched snapshot for content[0].text state and survives snapshot failure on replay", async () => {
    const dataDir = makeTempDir("poly-mcp-text-sched-");
    const repo = fs.realpathSync(makeTempDir("poly-mcp-text-sched-repo-"));
    await runGit(repo, ["init", "-b", "main"]);
    await runGit(repo, ["config", "user.name", "Poly Test"]);
    await runGit(repo, ["config", "user.email", "poly@example.com"]);
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n", "utf8");
    await runGit(repo, ["add", "-A"]);
    await runGit(repo, ["commit", "-m", "init"]);

    const configPath = path.join(dataDir, "backends.json");
    const testBinary = makeTestCliBinary(dataDir);
    const calibration = createCommitCalibrationExecutor();
    fs.writeFileSync(configPath, JSON.stringify({
      backends: {
        ...Object.fromEntries(REAL_BACKEND_IDS.map((id) => [id, { enabled: false }])),
        codex: { enabled: true, command: testBinary },
        grok: { enabled: true, command: testBinary },
      },
    }));
    const db = new PolySwarmDB(dataDir);
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(configPath) });
    const registry = (engine as unknown as { registry: { adapters: Map<string, unknown> } }).registry;
    const makeFakeAdapter = (id: "codex" | "grok") => ({
      id,
      capabilities: {
        supportsAcp: false, cliSupportsAcp: false, activeProtocol: "headless_cli",
        supportsHeadless: true, supportsResume: true, supportsExactUsage: true,
        supportsStrictReadonly: true, defaultBinaryCandidates: [testBinary], versionArgs: ["--version"],
      },
      buildCommand: () => ({ args: [] }),
      checkHealth: async () => ({
        backend: id, installed: 1, binary_path: testBinary, version: "1.0",
        supports_acp: 0, cli_supports_acp: 0, active_protocol: "headless_cli",
        supports_headless: 1, supports_resume: 1, supports_exact_usage: 1,
        supports_strict_readonly: 1, last_checked_at: Date.now(),
      }),
      runTurn: async (input: AdapterRunInput) => {
        const isCalibration = id === "codex" && /poly-swarm-capability-[0-9a-f]{24}\.txt/.test(input.prompt);
        const text = isCalibration ? await calibration.execute(input) : "[update] working";
        return {
          ok: true, outputText: text, finalReply: text, sessionId: isCalibration ? calibration.sessionId : `s-${id}`, actualModel: `${id}-m`,
          errorKind: "none",
          usage: { accuracy: "exact", input_tokens: 1, output_tokens: 1, total_tokens: 2, cost_usd: null },
          durationMs: 5, toolCallsCount: isCalibration ? 2 : 0, exitCode: 0,
        };
      },
    });
    registry.adapters.set("codex", makeFakeAdapter("codex"));
    registry.adapters.set("grok", makeFakeAdapter("grok"));
    db.upsertCompany({ id: "cmp-codex", backend: "codex", name: "Codex Account" });
    db.upsertCompany({ id: "cmp-grok", backend: "grok", name: "Grok Account" });
    db.setAppKv("staff_roster", [
      { id: "w1", name: "Writer", role: "author", backend: "codex", model: "gpt-6.2-sol", company_id: "cmp-codex" },
      { id: "v1", name: "Reviewer", role: "verifier", backend: "grok", model: "grok-4.7", company_id: "cmp-grok" },
    ]);
    const server = createPolySwarmMcpServer(engine, (id) => `http://127.0.0.1:0/?swarm_id=${id ?? ""}`, false);
    const tools = (server as unknown as { _registeredTools: Record<string, { handler: ToolHandler }> })._registeredTools;
    const handler = tools.poly_swarm_schedule!.handler;
    const dispatchArgs = {
      title: "Echo Dispatch",
      repo_root: repo,
      schedule: STAFF_SCHEDULE_SCHEMA.parse({
        task: "write", brief: "Implement the echo fix", request_id: "echo-disp-1",
        template: "reviewed_change", acceptance: ["Tests pass"],
      }),
    };
    try {
      const setup = await engine.createSwarm({ title: "Qualify fixture writer", repo_root: repo });
      await qualifyTestAuthorCommit(engine, { swarmId: setup.id, staffId: "w1", workspaceMode: "branch" });
      const first = await handler(dispatchArgs, {});
      assert.notEqual(first.isError, true, first.content[0]?.text);
      const sc = first.structuredContent as {
        status?: string; swarm_id?: string; workers?: string[];
        snapshot?: { workers?: Array<{ name?: string; state?: string }> };
      };
      assert.equal(sc.status, "dispatched", JSON.stringify(sc));
      assert.ok(sc.swarm_id);
      const text = first.content[0]?.text ?? "";
      assert.ok(text.includes(`swarm_id=${sc.swarm_id}`), text);
      assert.ok(text.includes("primary: staff_id=w1"), text);
      assert.ok(text.includes("backend=codex"), text);
      assert.ok(text.includes("model=gpt-6.2-sol"), text);
      assert.ok(text.includes("company_id=cmp-codex"), text);
      const primaryWorker = sc.workers?.[0];
      const expectedState = sc.snapshot?.workers?.find((w) => w.name === primaryWorker)?.state;
      assert.ok(expectedState, "dispatched snapshot must carry the primary worker state");
      assert.ok(text.includes(`state=${expectedState}`), `first block missing real seat state: ${text}`);

      // Snapshot failure on idempotent replay: still dispatch-consistent, no state, no crash.
      const engineAny = engine as unknown as { getModelSnapshot: (...args: unknown[]) => Promise<unknown> };
      const originalSnapshot = engineAny.getModelSnapshot.bind(engine);
      engineAny.getModelSnapshot = async () => { throw new Error("transient snapshot failure"); };
      let replay: ToolResult;
      try {
        replay = await handler(dispatchArgs, {});
      } finally {
        engineAny.getModelSnapshot = originalSnapshot;
      }
      assert.notEqual(replay.isError, true, replay.content[0]?.text);
      assert.equal((replay.structuredContent as { swarm_id?: string }).swarm_id, sc.swarm_id);
      const replayText = replay.content[0]?.text ?? "";
      assert.ok(replayText.includes("primary: staff_id=w1"), replayText);
      assert.ok(!replayText.includes("state="), "no snapshot means no fabricated state");
    } finally {
      engine.shutdown();
      const active = (engine as unknown as { activeTurnPromises: Map<string, Promise<unknown>> }).activeTurnPromises;
      await Promise.allSettled([...active.values()]);
      db.close();
    }
  });
});
