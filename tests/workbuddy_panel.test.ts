import assert from "node:assert/strict";
import { it } from "node:test";
import {
  buildWorkBuddyPanelOpenArgs,
  isValidWorkBuddySwarmId,
  openWorkBuddyPanelViaTool,
  workBuddyAgentOwnedError,
  type WorkBuddyPanelIO,
  type WorkBuddyPanelState,
} from "../src/ui/workbuddy_panel.js";
import type { UiFocusState } from "../src/shared/types.js";

type MutablePanelState = Omit<WorkBuddyPanelState, "swarmId" | "bindEpoch"> & {
  swarmId: string | null;
  bindEpoch: number;
};

function makeState(overrides: Partial<MutablePanelState> = {}): MutablePanelState {
  return {
    swarmId: "sw-7f6f49cd", bindEpoch: 4, selected: null, sidebarBusy: false,
    readBlocked: false, showGuide: true, error: "stale", lastFocusSeq: 0, ...overrides,
  };
}

function makeIo(openPanelTool: WorkBuddyPanelIO["openPanelTool"]): {
  io: WorkBuddyPanelIO;
  calls: Array<Parameters<WorkBuddyPanelIO["openPanelTool"]>[0]>;
  focuses: UiFocusState[];
  counters: { renders: number; drains: number };
} {
  const calls: Array<Parameters<WorkBuddyPanelIO["openPanelTool"]>[0]> = [];
  const focuses: UiFocusState[] = [];
  const counters = { renders: 0, drains: 0 };
  return {
    io: {
      async openPanelTool(args) { calls.push(args); return openPanelTool(args); },
      applyFocus(focus) { focuses.push(focus); },
      drainPendingFocus() { counters.drains++; },
      render() { counters.renders++; },
      legacyBlockedMessage() { return "Refresh the WorkBuddy plugin connection."; },
    },
    calls, focuses, counters,
  };
}

const focus = (swarmId = "sw-7f6f49cd", seq = 9): UiFocusState => ({
  swarm_id: swarmId, worker_name: "reviewer", tab: "detail", seq, updated_at: 1, workbench_alive: true,
});

it("accepts only a well-formed swarm id and builds an explicit panel request", () => {
  assert.equal(isValidWorkBuddySwarmId("sw-7f6f49cd"), true);
  assert.equal(isValidWorkBuddySwarmId("sw-ABCDEF12"), false);
  assert.equal(isValidWorkBuddySwarmId("sw-7f6f49c"), false);
  assert.equal(isValidWorkBuddySwarmId("sw-7f6f49cd\\nnew request"), false);
  assert.deepEqual(buildWorkBuddyPanelOpenArgs({
    swarmId: "sw-7f6f49cd", workerName: "  reviewer ", tab: "graph",
  }), { swarm_id: "sw-7f6f49cd", worker_name: "reviewer", tab: "graph", auto_select: false });
  assert.equal(buildWorkBuddyPanelOpenArgs({ swarmId: null }), null);
});

it("calls poly_swarm_open directly and applies the returned focus for the same task", async () => {
  const state = makeState();
  const { io, calls, focuses, counters } = makeIo(async () => ({ ui_focus: focus() }));
  assert.equal(await openWorkBuddyPanelViaTool(state, io), true);
  assert.deepEqual(calls, [{ swarm_id: "sw-7f6f49cd", tab: "detail", auto_select: false }]);
  assert.deepEqual(focuses, [focus()]);
  assert.deepEqual(counters, { renders: 2, drains: 1 });
  assert.equal(state.sidebarBusy, false);
});

it("leaves a rebound card and its focus queue untouched when the old response arrives", async () => {
  const state = makeState({ lastFocusSeq: 11 });
  let settle: ((value: { ui_focus: UiFocusState }) => void) | undefined;
  const { io, focuses, counters } = makeIo(() => new Promise((resolve) => { settle = resolve; }));
  const opening = openWorkBuddyPanelViaTool(state, io);
  // bindSwarm clears the old busy flag and focus queue as soon as it changes epoch.
  state.bindEpoch += 1;
  state.sidebarBusy = false;
  settle!({ ui_focus: focus("sw-7f6f49cd", 12) });
  assert.equal(await opening, false);
  assert.deepEqual(focuses, []);
  assert.equal(state.sidebarBusy, false);
  assert.deepEqual(counters, { renders: 1, drains: 0 });
});

it("does not let an old request clear the new task's busy state", async () => {
  const state = makeState();
  const pending: Array<(value: { ui_focus: UiFocusState }) => void> = [];
  const { io, focuses, counters } = makeIo(() => new Promise((resolve) => { pending.push(resolve); }));
  const oldRequest = openWorkBuddyPanelViaTool(state, io, { workerName: "old-worker" });
  state.swarmId = "sw-aaaaaaaa";
  state.bindEpoch += 1;
  state.sidebarBusy = false;
  const newRequest = openWorkBuddyPanelViaTool(state, io, { workerName: "new-worker" });

  pending[0]!({ ui_focus: focus("sw-7f6f49cd", 20) });
  assert.equal(await oldRequest, false);
  assert.equal(state.sidebarBusy, true);
  assert.equal(counters.drains, 0);
  assert.equal(counters.renders, 2);

  pending[1]!({ ui_focus: focus("sw-aaaaaaaa", 21) });
  assert.equal(await newRequest, true);
  assert.equal(state.sidebarBusy, false);
  assert.deepEqual(focuses, [focus("sw-aaaaaaaa", 21)]);
  assert.equal(counters.drains, 1);
  assert.equal(counters.renders, 3);
});

it("does not apply a focus from a different task or an older focus sequence", async () => {
  for (const returned of [focus("sw-aaaaaaaa", 12), focus("sw-7f6f49cd", 8)]) {
    const state = makeState({ lastFocusSeq: 9 });
    const { io, focuses } = makeIo(async () => ({ ui_focus: returned }));
    assert.equal(await openWorkBuddyPanelViaTool(state, io), true);
    assert.deepEqual(focuses, []);
  }
});

it("blocks only the known Agent-owned connection failure and keeps other errors visible", async () => {
  assert.equal(workBuddyAgentOwnedError('MCP server "poly-swarm" is started by the Agent'), true);
  assert.equal(workBuddyAgentOwnedError('MCP server "other" is started by the Agent'), false);
  assert.equal(workBuddyAgentOwnedError("MCP request timed out"), false);

  const state = makeState();
  const { io } = makeIo(async () => { throw new Error('MCP server "poly-swarm" is started by the Agent'); });
  assert.equal(await openWorkBuddyPanelViaTool(state, io), false);
  assert.equal(state.readBlocked, true);
  assert.equal(state.error, "Refresh the WorkBuddy plugin connection.");

  const ordinary = makeState();
  const ordinaryIo = makeIo(async () => { throw new Error("MCP request timed out"); });
  assert.equal(await openWorkBuddyPanelViaTool(ordinary, ordinaryIo.io), false);
  assert.equal(ordinary.readBlocked, false);
  assert.equal(ordinary.error, "MCP request timed out");
});
