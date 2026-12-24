import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { NativeExecution, NativeSnapshot } from "../src/shared/native.js";
import type { DashboardSnapshot } from "../src/shared/types.js";
import { renderMiniOfficeSvg } from "../src/ui/avatars_3d.js";
import { nativeMembers } from "../src/ui/native_view.js";
import { renderCompanyOverview, renderSessionPeople } from "../src/ui/views_session.js";

function execution(overrides: Partial<NativeExecution> = {}): NativeExecution {
  return {
    id: "exec-running", agent_id: "agent-running", parent_agent_id: "root",
    name: "Native engineer", staff_id: null, origin: "delegated", host: "codex",
    state: "running", source: "host_hook", requested_model: "requested-model",
    actual_model: "actual-model", started_at: 1000, updated_at: 2000, ended_at: null,
    usage: { known_tokens: 1200, reported_tokens: 1200, inclusive_tokens: null, accuracy: "exact" },
    tool_calls: 1, model_requests: 1,
    events: [{ agent_id: "agent-running", event_id: "evt-running", kind: "started", source: "host_hook",
      created_at: 1500, summary: "Inspect <script>alert(1)</script> safely" }],
    controls: [],
    ...overrides,
  };
}

function nativeSnapshot(executions: NativeExecution[]): NativeSnapshot {
  return {
    host: "codex", can_manage: false, observing: false, executions,
    totals: { executions: executions.length, known_tokens: null, unknown_exec_count: executions.length,
      exact_exec_count: 0, reported_tokens: null },
    truncated: false,
  };
}

function snapshot(executions: NativeExecution[]): DashboardSnapshot {
  return {
    swarm: { status: "active", title: "Native seats" },
    team: null,
    plan: null,
    team_task: null,
    workers: [],
    staff_roster: [],
    active_risks: [],
    deliverables: {},
    native: nativeSnapshot(executions),
    usage_totals: { priced_turns: 0, unpriced_turns: 0, known_cost_usd: 0 },
    usage_by_worker: [],
    usage_by_backend: [],
    session_usage_breakdown: null,
    session_usage_by_worker: {},
    session_turn_usages: [],
    secondment_history: [],
    read_only_reason: "read-only fixture",
  } as unknown as DashboardSnapshot;
}

describe("native seats in the session workbench", () => {
  it("shows named native children, retains completed history, and excludes main and blank reservations", () => {
    const snap = snapshot([
      execution({ id: "main", name: "Parent log", origin: "main", state: "running" }),
      execution({ id: "empty-reservation", agent_id: null, name: "", state: "reserved" }),
      execution({ id: "reserved-child", agent_id: "agent-reserved", name: "Queued child", state: "reserved" }),
      execution({ id: "running-child", name: "Running child", highlights: [{ agent_id: "agent-running", event_id: "evt-summary",
        kind: "progress", source: "self_report", created_at: 1900, summary: "Summarize the requested task" }],
        events: [{ agent_id: "agent-running", event_id: "evt-tool", kind: "tool_completed", tool: "read_file",
          source: "host_hook", created_at: 2000, summary: "Read a project file" }] }),
      execution({ id: "completed-child", name: "Completed child", state: "completed", source: "self_report",
        usage: { known_tokens: null, reported_tokens: 300, inclusive_tokens: null, accuracy: "reported" } }),
      execution({ id: "cancelled-child", name: "Cancelled child", state: "cancelled" }),
    ]);

    assert.deepEqual(nativeMembers(snap).map((item) => item.id), ["reserved-child", "running-child", "completed-child", "cancelled-child"]);

    const html = renderCompanyOverview(snap, {
      filter: "all", officeExpanded: true, showOffice: true, animated: false,
      selectedName: null, readOnly: true,
    });
    assert.match(html, /data-action="open-native-detail" data-native-id="reserved-child"/);
    assert.match(html, /data-action="open-native-detail" data-native-id="running-child"/);
    assert.match(html, /data-action="open-native-detail" data-native-id="completed-child"/);
    assert.match(html, /data-action="open-native-detail" data-native-id="cancelled-child"/);
    assert.doesNotMatch(html, /data-seat-id="native:main"|data-seat-id="native:empty-reservation"/);
    assert.match(html, /主会话调用记录|Main agent calls/);
    assert.match(html, /待绑定预留|Unbound reservation/);
    assert.match(html, /native:completed-child/);
    assert.match(html, /Host report|主 Agent 自报/);
    assert.match(html, /usage unknown|用量未知|300 tokens/i);
    assert.match(html, /Summarize the requested task/);
    assert.doesNotMatch(html, /Task:\s*Read a project file/);
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  });

  it("keeps native usage per seat in the people list without folding it into external totals", () => {
    const snap = snapshot([
      execution({ id: "native-known", name: "Known native", usage: { known_tokens: 1200, reported_tokens: 1200,
        inclusive_tokens: null, accuracy: "exact" } }),
      execution({ id: "native-reported", name: "Reported native", source: "self_report", state: "completed",
        usage: { known_tokens: null, reported_tokens: 300, inclusive_tokens: null, accuracy: "reported" } }),
      execution({ id: "native-unknown", name: "Unknown native", state: "cancelled",
        usage: { known_tokens: null, reported_tokens: null, inclusive_tokens: null, accuracy: "unknown" } }),
    ]);
    const html = renderSessionPeople(snap, true);

    assert.match(html, /data-seat-id="native:native-known"/);
    assert.match(html, /data-seat-id="native:native-reported"/);
    assert.match(html, /data-seat-id="native:native-unknown"/);
    assert.match(html, /usage unknown|用量未知/i);
    assert.match(html, /Host report|主 Agent 自报/);
    assert.doesNotMatch(html, /1\.5k tokens/);
  });

  it("renders native seats as clickable office occupants and uses a neutral empty state", () => {
    const snap = snapshot([execution({ id: "office-child", name: "Office child" })]);
    const office = renderMiniOfficeSvg([], { nativeExecutions: nativeMembers(snap), animated: false });
    assert.match(office, /data-action="open-native-detail" data-native-id="office-child"/);
    assert.match(office, /Native engineer|Office child/);
    assert.doesNotMatch(office, /studio-empty-pill/);

    const cancelled = renderMiniOfficeSvg([], { nativeExecutions: [execution({ state: "cancelled" })] });
    assert.match(cancelled, /is-neutral.*(?:已取消|Cancelled)/);
    assert.doesNotMatch(cancelled, /studio-bubble-ok/);
    const packed = renderMiniOfficeSvg([], { nativeExecutions: Array.from({ length: 8 }, (_, i) => execution({ id: String(i) })) });
    assert.equal(packed.match(/native-studio-seat/g)?.length, 6);
    const empty = renderMiniOfficeSvg([]);
    assert.match(empty, /No external or native seats|没有外部或原生席位/);
    assert.doesNotMatch(empty, /等待分配席位|waiting for .*assignment/i);
  });
});
