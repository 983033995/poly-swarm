import type { UiFocusState, WorkbenchTab } from "../shared/types.js";

export interface WorkBuddyPanelOpenArgs {
  swarm_id: string;
  worker_name?: string;
  tab: WorkbenchTab;
  auto_select: false;
}

export interface WorkBuddyPanelState {
  readonly swarmId: string | null;
  readonly bindEpoch: number;
  selected: string | null;
  sidebarBusy: boolean;
  readBlocked: boolean;
  showGuide: boolean;
  error: string;
  lastFocusSeq: number;
}

export interface WorkBuddyPanelIO {
  openPanelTool(args: WorkBuddyPanelOpenArgs): Promise<{ ui_focus?: UiFocusState }>;
  applyFocus(focus: UiFocusState): void;
  drainPendingFocus(): void;
  render(): void;
  legacyBlockedMessage(): string;
}

export function isValidWorkBuddySwarmId(swarmId: string | null | undefined): swarmId is string {
  return typeof swarmId === "string" && /^sw-[0-9a-f]{8}$/.test(swarmId);
}

export function buildWorkBuddyPanelOpenArgs(input: {
  swarmId: string | null | undefined;
  workerName?: string | null;
  tab?: WorkbenchTab;
}): WorkBuddyPanelOpenArgs | null {
  if (!isValidWorkBuddySwarmId(input.swarmId)) return null;
  const workerName = input.workerName?.trim();
  return {
    swarm_id: input.swarmId,
    ...(workerName ? { worker_name: workerName } : {}),
    tab: input.tab ?? "detail",
    auto_select: false,
  };
}

export function workBuddyAgentOwnedError(message: string): boolean {
  return /MCP server ["']poly-swarm["'] is started by the Agent\.?$/i.test(message.trim());
}

export async function openWorkBuddyPanelViaTool(
  state: WorkBuddyPanelState,
  io: WorkBuddyPanelIO,
  opts?: { workerName?: string | null; tab?: WorkbenchTab },
): Promise<boolean> {
  const originId = state.swarmId;
  const originEpoch = state.bindEpoch;
  const args = buildWorkBuddyPanelOpenArgs({
    swarmId: originId,
    workerName: opts?.workerName ?? state.selected,
    tab: opts?.tab ?? "detail",
  });
  if (!args || state.sidebarBusy || state.readBlocked) return false;

  const explicitWorker = opts?.workerName?.trim();
  if (explicitWorker) state.selected = explicitWorker;
  state.sidebarBusy = true;
  state.error = "";
  state.showGuide = false;
  io.render();

  try {
    const result = await io.openPanelTool(args);
    if (state.bindEpoch !== originEpoch || state.swarmId !== originId) return false;
    const focus = result?.ui_focus;
    if (focus?.swarm_id === originId && focus.seq >= state.lastFocusSeq) {
      state.lastFocusSeq = focus.seq;
      io.applyFocus(focus);
    }
    return true;
  } catch (err) {
    if (state.bindEpoch !== originEpoch || state.swarmId !== originId) return false;
    const message = err instanceof Error ? err.message : String(err);
    if (workBuddyAgentOwnedError(message)) {
      state.readBlocked = true;
      state.error = io.legacyBlockedMessage();
    } else {
      state.error = message;
    }
    return false;
  } finally {
    if (state.bindEpoch === originEpoch && state.swarmId === originId) {
      state.sidebarBusy = false;
      io.drainPendingFocus();
      io.render();
    }
  }
}
