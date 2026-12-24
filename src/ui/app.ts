import { stepMaterialInputs, type StepMaterialDraft } from "./step_materials.js";
import {
  App,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { getBuildId } from "../shared/build_id.js";
import { areRoleSkillPaths, MAX_ROLE_SKILLS } from "../shared/role_skills.js";
import type {
  AgyAccountOption,
  AgyCompanyView,
  BackendConfigEntry,
  BackendId,
  BackendModelOption,
  BackendPolicyOverride,
  CandidateEvaluation,
  CapabilityTag,
  ConversationArchivesPayload,
  CouncilMode,
  CustomAgentSummary,
  DashboardSnapshot,
  DispatchIdentityPatch,
  DispatchPolicyLayerConfig,
  FinishBlockItem,
  FinishSwarmOptions,
  HostContext,
  PlannedGraphLink,
  PlannedGraphLinkKind,
  PromptMergeMode,
  RealBackendId,
  RegisteredCompanyView,
  RepairRecoveryDispatchResult,
  ResolvedDispatchPolicy,
  StaffAvatarId,
  StaffRosterMember,
  TeamFlowMode,
  TeamFlowProfile,
  TeamFlowSlotRef,
  TurnRecord,
  TeamAttachResult,
  TeamRecord,
  UiPreferencesRecord,
  SessionMatchReason,
  WorkerDetailPayload,
  WorkerEvent,
  WorkerRole,
  WorkerState,
  WorkerSummary,
  WorkbenchTab,
  WorkspaceMode,
} from "../shared/types.js";
import { computeGraphFitZoom, edgeKindCssClass, graphEventKey, projectDispatchReplay, renderDispatchGraphSvg, type GraphDensityMode, type GraphEntryTag, type GraphFilterMode } from "./graph_view.js";
import { nativeEventLabel, renderFlowTimeline, selectTimelineEvents, TIMELINE_FILTERS, type TimelineFilter, type TimelineOptions } from "./flow_timeline.js";
import { readBrowserWorkbench } from "./browser_workbench.js";
import { nativeHostLabel, supportsNativeHooks, type NativeAction, type NativeEventPage, type NativeMessagePage, type NativeSnapshot } from "../shared/native.js";
import { mergeNativeMessages, type NativeChatWindow } from "./native_chat.js";
import { beginNativeAction, canManageNativeExecution, endNativeAction, hasNativeStopRequest, mergeNativeWindow,
  nativeBoardActivity, nativeMembers, nativeStateLabel, renderNativeDetail, runningNativeMembers } from "./native_view.js";
import { validateDeliverableWorkflowConfig, type DeliverableWorkflowConfig } from "../shared/deliverable_workflows.js";
import { renderDeliverableWorkflowPanel, type DeliverableWorkflowData, type TeamWorkflowPresetId } from "./views_deliverable_workflow.js";
import {
  renderTeamWorkflowDefaultsPanel,
  type TeamWorkflowDefaultsData,
} from "./views_deliverable_workflow.js";
import {
  applyDevelopmentSuggestion, developmentPlanSeatInputs, newDevelopmentPlan, refreshDevelopmentDraftControls, renderDevelopmentPlan,
  type DevelopmentPlanDraft, type DevelopmentPlanReceipt, type DevelopmentReviewPlan,
} from "./development_plan.js";
import { renderWorkflowAttention } from "./workflow_attention.js";
import {
  STUDIO_AVATAR_URIS,
  STUDIO_BG_URI,
  STUDIO_DESK_GIFS,
  STUDIO_DESK_STATIC_URIS,
} from "./assets_studio.generated.js";
import {
  BACKEND_COLORS,
  registerStudioAssets,
  renderBrandLogoSvg,
  renderChatIdentityAvatar,
  renderEmployeeAvatarSvg,
} from "./avatars_3d.js";

registerStudioAssets({
  bgUri: STUDIO_BG_URI,
  avatars: STUDIO_AVATAR_URIS,
  deskGifs: STUDIO_DESK_GIFS,
  deskStaticUris: STUDIO_DESK_STATIC_URIS,
});
import { applyPreferences, getLanguage, getPreferences, t, hydratePreferences } from "./i18n.js";
import { esc, isSafeRenderedImageUrl, isSafeWorkspaceImageRef, renderMarkdown } from "./markdown.js";
import {
  applyMentionSelection,
  buildMentionCandidates,
  detectMentionTrigger,
  filterMentionCandidates,
  type MentionCandidate,
  type MentionTrigger,
} from "./mention_picker.js";
import {
  actorDisplayName,
  buildLifecycleActionRequest,
  buildMentionLabelMap,
  buildWorkbenchSyncUrl,
  canReturnToSessionFromGlobal,
  dashboardTarget,
  duplicateWorkerDisplayNames,
  effectiveSurface,
  formatWorkerActivity,
  groupBlackboard,
  readSessionHints,
  graphEdgeKindLabel,
  isBoardRiskResolved,
  normalizeReviewTab,
  normalizeTab,
  normalizeWorkbenchFilter,
  parseFinishBlockedError,
  parseMentions,
  projectDeliverables,
  projectBlackboard,
  policyLayerBadgeClass,
  policyLayerLabel,
  policyLayerShortLabel,
  reconcileDraftAfterSave,
  resolveLiveWorkbenchSwarm,
  resolveSwarmTeamId,
  switchStateToGlobal,
  switchStateToWorkbench,
  teamTaskRenderDigest,
  workbenchRiskDigest,
  workerAvatarId,
  workerDisplayName,
  workerHeadingLabel,
  workerTitleWithSeat,
  type ArchiveSortKey,
  type BackendDraftState,
  type BlackboardSection,
  type PrimaryTab,
  type ReviewTab,
} from "./swarm_view_model.js";
import {
  CHAT_EVENT_PAGE_SIZE,
  boardMessageLabel,
  buttonAttrs,
  boardSenderLabel,
  canRespondApproval,
  getChatEventsForTurn,
  renderBlackboardPanel,
  canRetryClosedWaveGc,
  renderCompanyOverview,
  renderEmployeeDetail,
  renderDeliverablesPanel,
  renderOkrPanel,
  renderSessionPeople,
  renderTeamSwitcher,
  renderTeamSummaryPreview,
  shouldPaintBeforeDetail,
  type ChatEventPage,
  type TraceTurnPageState,
} from "./views_session.js";
import {
  DEFAULT_CHAT_CACHE_LIMITS,
  DETAIL_EVENT_PAGE_SIZE,
  MAX_LIVE_TURN_EVENTS,
  clearChatEventCache,
  compactDiffDigest,
  computeWorkerDetailKey,
  createPollScheduler,
  executeBoundedTurnCatchUp,
  executeChatEventsLoad,
  executeTraceEventsNextPage,
  nextPollDelay,
  planPostFullLoadCatchUp,
  planWorkerDetailSync,
  reconcilePostDetailTurnEvents,
  resumeSchedulerAfterTransition,
  syncHiddenAwareViewportObserver,
  type PendingCatchUp,
  type TurnCatchUpController,
} from "./polling.js";
import {
  buildDefaultTeamFlowProfile,
  cloneTeamFlowProfile,
  diffTeamFlowPatch,
  isFormalReviewerRole,
  resolveStaffEffectiveRole,
  sameTeamFlowSlot,
  slotRefFromRosterMember,
} from "../shared/team_flow.js";
import {
  renderGlobalCompanies,
  renderAgyCompanyImport,
  renderGlobalHistory,
  renderGlobalPreferences,
  renderGlobalStaff,
  renderAdvancedRulesModal,
  renderStaffEditorModal,
  renderTeamCards,
  customAgentIdFromSlug,
  buildCompanyUpdateConfig,
  buildCustomAgentPatch,
  parseAgentArgs,
  parseAgentEnv,
  type CompanyEditorDraft,
  type CustomAgentEditorDraft,
  type StaffEditorDraft,
  type AgyCompanyModelsState,
} from "./views_global.js";

const TOGGLE_AUX_PANE_RESULT_SCHEMA = z
  .object({ isError: z.boolean().optional() })
  .passthrough();

const AVATAR_META: Record<string, { letter: string; bg: string }> = {
  grok: { letter: "G", bg: "#2F7D4C" },
  opencode: { letter: "O", bg: "#B45309" },
  codebuddy: { letter: "C", bg: "#0F766E" },
  codex: { letter: "X", bg: "#C85A32" },
  cursor: { letter: "S", bg: "#D97706" },
  qoder: { letter: "Q", bg: "#576574" },
  trae: { letter: "T", bg: "#0EA5A4" },
  agy: { letter: "A", bg: "#2B6CB0" },
  "claude-code": { letter: "C", bg: "#D97757" },
  mock: { letter: "M", bg: "#78716C" },
};

type TraceFilter = "all" | "thought" | "tool" | "text" | "error" | "system";
type DetailViewMode = "chat" | "trace" | "config";
type BoardTagFilter = "all" | "result" | "alert" | "brief";
type WorkbenchFilter = "all" | "running" | "todo" | "risk" | "idle";
type GlobalTab = "hr" | "history" | "settings";
type GlobalHrSection = "companies" | "staff";

interface MentionPopupState {
  open: boolean;
  trigger: MentionTrigger | null;
  items: MentionCandidate[];
  activeIndex: number;
}

const mentionPopup: MentionPopupState = {
  open: false,
  trigger: null,
  items: [],
  activeIndex: 0,
};

const REAL_BACKENDS: RealBackendId[] = [
  "agy",
  "codex",
  "claude-code",
  "cursor",
  "grok",
  "opencode",
  "codebuddy",
  "qoder",
  "trae",
];

interface UiState {
  snapshot: DashboardSnapshot | null;
  deliverableWorkflow: DeliverableWorkflowData | null;
  deliverableWorkflowOpen: boolean;
  deliverableWorkflowLoading: boolean;
  deliverableWorkflowBusy: boolean;
  deliverableWorkflowDirty: boolean;
  deliverableWorkflowContextOpen: boolean;
  deliverableWorkflowSelectedStep: string | null;
  deliverableWorkflowError: string | null;
  deliverableWorkflowAssignees: Record<string, string>;
  stepMaterialDrafts: Record<string,StepMaterialDraft>;
  deliverableWorkflowReturnReason: string;
  developmentPlanDraft: DevelopmentPlanDraft | null;
  developmentPlanReceipt: DevelopmentPlanReceipt | null;
  developmentPlanLoading: boolean;
  developmentPlanBusy: boolean;
  developmentPlanDirty: boolean;
  developmentPlanError: string | null;
  developmentPlanPreviewId: string | null;
  developmentPlanEvidence: string;
  developmentPlanRequestId: string;
  developmentPlanLoadedFor: string | null;
  developmentPlanMode: "legacy" | "multi";
  teamWorkflowView: "technical" | "deliverables";
  teamWorkflowDefaultsTeamId: string | null;
  teamWorkflowDefaultsWorkflowId: TeamWorkflowPresetId;
  teamWorkflowDefaults: TeamWorkflowDefaultsData | null;
  teamWorkflowDefaultsLoading: boolean;
  teamWorkflowDefaultsBusy: boolean;
  teamWorkflowDefaultsDirty: boolean;
  teamWorkflowDefaultsError: string | null;
  teamWorkflowDefaultsSelectedStep: string | null;
  selectedSwarmId: string | null;
  selectedTeamId: string | null;
  conversationId: string | null;
  repoRoot: string | null;
  matchReason: SessionMatchReason;
  historySwarmId: string | null;
  historyTeamId: string | null;
  staffQuery: string;
  staffFilter: string;
  archiveQuery: string;
  archiveRepoFilter: string;
  archiveSort: ArchiveSortKey;
  archiveViewMode: "cards" | "list";
  selectedArchiveConvId: string | null;
  archiveUnassignedOpen: boolean;
  archiveRenamingConvId: string | null;
  boardSearchOpen: boolean;
  boardFiltersOpen: boolean;
  flowSection: "graph" | "timeline" | "deliverables" | "workflow";
  timeline: TimelineOptions;
  historyBrowsingMode: boolean;
  historyDrawerOpen: boolean;
  surfaceMode: "workbench" | "global";
  activeTab: PrimaryTab;
  userSelectedTab: boolean;
  globalOverride: boolean;
  historyFromGlobal: boolean;
  candidateIntent: "switch" | "review";
  actionInFlight: boolean;
  planBannerExpanded: boolean;
  showKilledWorkers: boolean;
  boardSearchQuery: string;
  expandedBoardSeqs: Set<number>;
  highlightedSeq: number | null;
  boardLocatedSeq: number | null;
  detailViewMode: DetailViewMode;
  rawTraceChunks: boolean;
  configExpanded: boolean;
  expandedKeys: Set<string>;
  selectedWorkerName: string | null;
  workerDetail: WorkerDetailPayload | null;
  selectedTurnId: string | null;
  turnEvents: WorkerEvent[];
  tracePage: TraceTurnPageState | null;
  chatEventPages: Map<string, ChatEventPage>;
  traceFilter: TraceFilter;
  showPatch: boolean;
  boardChannelFilter: string;
  boardTagFilter: BoardTagFilter;
  boardSenderFilter: string | null;
  switchTargetWorker: string | null;
  lastFocusSeq: number;
  toast: string | null;
  canSendMessage: boolean;
  backendModels: Partial<Record<RealBackendId, BackendModelOption[]>>;
  modelsLoading: boolean;
  modelsLoaded: boolean;
  configDrafts: Map<RealBackendId, BackendDraftState>;
  savingBackends: Set<RealBackendId>;
  savingAllConfigs: boolean;
  graphFilterMode: GraphFilterMode;
  graphDensityMode: GraphDensityMode;
  selectedGraphNodeId: string | null;
  selectedGraphEdgeId: string | null;
  graphZoom: number;
  graphFitMode: boolean;
  policyEditScope: "global_ui" | "project" | "session";
  expandedIdentityId: string | null;
  newIdentityOpen: boolean;
  savingPolicy: boolean;
  globalTab: GlobalTab;
  globalHrSection: GlobalHrSection;
  selectedVendor: RealBackendId;
  workbenchFilter: WorkbenchFilter;
  reviewTab: ReviewTab;
  finishBlockedItems: FinishBlockItem[];
  finishDiscardMode: boolean;
  workerDetailOpen: boolean;
  studioPeekWorker: string | null;
  staffEditorDraft: StaffEditorDraft | null;
  staffSaving: boolean;
  advancedRulesOpen: boolean;
  teamFlowDraft: TeamFlowProfile | null;
  teamFlowSaving: boolean;
  companyFilterBackend: string;
  companyEditorDraft: CompanyEditorDraft | null;
  companySaving: boolean;
  customAgentEditorDraft: CustomAgentEditorDraft | null;
  customAgentSaving: boolean;
  selectedAgyCompany: string | null;
  agyCompanyDraft: { id: string; name: string; model: string; effort: string } | null;
  agyCompanySaving: boolean;
  agyCompanyModels: Record<string, AgyCompanyModelsState>;
  agyImportOpen: boolean;
  agyImportLoading: boolean;
  agyImportFailed: boolean;
  agyImportAccounts: AgyAccountOption[];
  agyImportPicked: Set<string>;
  officeBannerExpanded: boolean;
  blackboardOpen: boolean;
  blackboardSection: BlackboardSection | "all";
  silentPost: boolean;
  graphReplayCount: number | null;
  teamDockOpen: boolean;
  newWaveFormOpen: boolean;
  candidates: CandidateEvaluation[];
  candidatesLoading: boolean;
  candidateBackend: RealBackendId | null;
  candidateError: string | null;
  approvalBusy: Set<string>;
  lastRenderDigest: string;
}

const state: UiState = {
  snapshot: null,
  deliverableWorkflow: null,
  deliverableWorkflowOpen: false,
  deliverableWorkflowLoading: false,
  deliverableWorkflowBusy: false,
  deliverableWorkflowDirty: false,
  deliverableWorkflowContextOpen: false,
  deliverableWorkflowSelectedStep: null,
  deliverableWorkflowError: null,
  deliverableWorkflowAssignees: {},
  stepMaterialDrafts: {},
  deliverableWorkflowReturnReason: "",
  developmentPlanDraft: null,
  developmentPlanReceipt: null,
  developmentPlanLoading: false,
  developmentPlanBusy: false,
  developmentPlanDirty: false,
  developmentPlanError: null,
  developmentPlanPreviewId: null,
  developmentPlanEvidence: "",
  developmentPlanRequestId: crypto.randomUUID(),
  developmentPlanLoadedFor: null,
  developmentPlanMode: "legacy",
  teamWorkflowView: "technical",
  teamWorkflowDefaultsTeamId: null,
  teamWorkflowDefaultsWorkflowId: "analysis_research",
  teamWorkflowDefaults: null,
  teamWorkflowDefaultsLoading: false,
  teamWorkflowDefaultsBusy: false,
  teamWorkflowDefaultsDirty: false,
  teamWorkflowDefaultsError: null,
  teamWorkflowDefaultsSelectedStep: null,
  selectedSwarmId: null,
  selectedTeamId: null,
  conversationId: null,
  repoRoot: null,
  matchReason: "none",
  historySwarmId: null,
  historyTeamId: null,
  staffQuery: "",
  staffFilter: "all",
  archiveQuery: "",
  archiveRepoFilter: "all",
  archiveSort: "recent",
  archiveViewMode: "cards",
  selectedArchiveConvId: null,
  archiveUnassignedOpen: false,
  archiveRenamingConvId: null,
  boardSearchOpen: false,
  boardFiltersOpen: false,
  flowSection: "graph",
  timeline: { filter: "all", actor: null, milestones: false, replayCount: null, playing: false, highlightedId: null },
  historyBrowsingMode: false,
  historyDrawerOpen: false,
  surfaceMode: "workbench",
  activeTab: "detail",
  userSelectedTab: false,
  globalOverride: false,
  historyFromGlobal: false,
  candidateIntent: "switch",
  actionInFlight: false,
  planBannerExpanded: false,
  showKilledWorkers: false,
  boardSearchQuery: "",
  expandedBoardSeqs: new Set<number>(),
  highlightedSeq: null,
  boardLocatedSeq: null,
  detailViewMode: "chat",
  rawTraceChunks: false,
  configExpanded: false,
  expandedKeys: new Set<string>(),
  selectedWorkerName: null,
  workerDetail: null,
  selectedTurnId: null,
  turnEvents: [],
  tracePage: null,
  chatEventPages: new Map(),
  traceFilter: "all",
  showPatch: false,
  boardChannelFilter: "main",
  boardTagFilter: "all",
  boardSenderFilter: null,
  switchTargetWorker: null,
  lastFocusSeq: 0,
  toast: null,
  canSendMessage: false,
  backendModels: {},
  modelsLoading: false,
  modelsLoaded: false,
  configDrafts: new Map<RealBackendId, BackendDraftState>(),
  savingBackends: new Set<RealBackendId>(),
  savingAllConfigs: false,
  graphFilterMode: "actual",
  graphDensityMode: "auto",
  selectedGraphNodeId: null,
  selectedGraphEdgeId: null,
  graphZoom: 1,
  graphFitMode: true,
  policyEditScope: "global_ui",
  expandedIdentityId: null,
  newIdentityOpen: false,
  savingPolicy: false,
  globalTab: "hr",
  globalHrSection: "companies",
  selectedVendor: "codex",
  workbenchFilter: "all",
  reviewTab: "all",
  finishBlockedItems: [],
  finishDiscardMode: false,
  workerDetailOpen: false,
  studioPeekWorker: null,
  staffEditorDraft: null,
  staffSaving: false,
  advancedRulesOpen: false,
  teamFlowDraft: null,
  teamFlowSaving: false,
  companyFilterBackend: "all",
  companyEditorDraft: null,
  companySaving: false,
  customAgentEditorDraft: null,
  customAgentSaving: false,
  selectedAgyCompany: null,
  agyCompanyDraft: null,
  agyCompanySaving: false,
  agyCompanyModels: {},
  agyImportOpen: false,
  agyImportLoading: false,
  agyImportFailed: false,
  agyImportAccounts: [],
  agyImportPicked: new Set(),
  officeBannerExpanded: true,
  blackboardOpen: false,
  blackboardSection: "all",
  silentPost: false,
  graphReplayCount: null,
  teamDockOpen: false,
  newWaveFormOpen: false,
  candidates: [],
  candidatesLoading: false,
  candidateBackend: null,
  candidateError: null,
  approvalBusy: new Set<string>(),
  lastRenderDigest: "",
};

let mcpApp: App | null = null;
let isMcpMode = false;
let httpActionToken: string | null = null;
let toastTimer: number | null = null;
let graphReplayTimer: number | null = null;
let nativeDetail: (NativeChatWindow & { id: string; wave: string; host: NativeSnapshot["host"]; agent: string | null; retryBefore?: number }) | null = null;
let nativePageRequest: { wave: string; id: string; before: number } | null = null;
let timelineReplayTimer: number | null = null;
let highlightTimer: number | null = null;
let mentionBlurTimer: number | null = null;
let dashboardHashchangeListener: (() => void) | null = null;
let candidateRequest = 0;
let hostTheme: "dark" | "light" | undefined;
let isImeComposing = false;
let lastInputAt = 0;
let lastUserScrollAt = 0;
let isRestoringScroll = false;
let dashboardRequest = 0;
let workerDetailRequest = 0;
let turnEventsRequest = 0;
let turnEventsTurnId: string | null = null;
let turnFullLoadInFlightTurnId: string | null = null;
let pendingCatchUp: PendingCatchUp | null = null;
let lastSyncedDetailKey: string | null = null;
let lastTrackedWorkerState: WorkerState | null = null;
const chatEventCursors = new Map<string, number>();
let workbenchDisposed = false;
let workbenchEpoch = 0;
let workbenchSelectionEpoch = 0;
let visibilityListener: (() => void) | null = null;
let dashboardKeydownListener: ((event: KeyboardEvent) => void) | null = null;
let dashboardScrollListener: ((event: Event) => void) | null = null;
let narrowMediaListener: (() => void) | null = null;
let wideMediaListener: (() => void) | null = null;
let colorSchemeMedia: MediaQueryList | null = null;
let colorSchemeMediaListener: (() => void) | null = null;
let reducedMotionMediaListener: (() => void) | null = null;
let preferencesBusy = false;
let teamBusy = false;
let pendingHandoff: string | null = null;
let connected = false;
let dashboardRootId = "root";
let embeddedSwarmId: string | null = null;
const narrow = window.matchMedia("(max-width: 479px)");
const wide = window.matchMedia("(min-width: 960px)");
const reducedMotionMedia = window.matchMedia("(prefers-reduced-motion: reduce)");
let hoveredGraphTarget: { kind: "node" | "edge"; id: string } | null = null;

let graphResizeObserver: ResizeObserver | null = null;
let observedGraphViewport: HTMLElement | null = null;
let graphFitRafId: number | null = null;

function isGraphMotionReduced(): boolean {
  return !getPreferences().animatedAvatars || reducedMotionMedia.matches || document.documentElement.classList.contains("reduce-motion");
}

function readSvgViewBoxSize(svg: SVGSVGElement): { vw: number; vh: number } | null {
  const vb = svg.viewBox?.baseVal;
  if (vb && vb.width > 0 && vb.height > 0) return { vw: vb.width, vh: vb.height };
  const parts = (svg.getAttribute("viewBox") || "").trim().split(/\s+/).map(Number);
  if (parts.length === 4 && parts[2]! > 0 && parts[3]! > 0) return { vw: parts[2]!, vh: parts[3]! };
  return null;
}

function syncGraphFitToDom(): void {
  if (!state.graphFitMode || state.activeTab !== "graph" || state.flowSection !== "graph" || currentSurface() !== "workbench") {
    return;
  }
  const wrap = document.querySelector<HTMLElement>(".graph-canvas-wrap");
  const viewport = document.querySelector<HTMLElement>(".graph-canvas-viewport");
  const svg = wrap?.querySelector<SVGSVGElement>(".graph-svg");
  if (!wrap || !svg) return;
  const vb = readSvgViewBoxSize(svg);
  if (!vb) return;

  const cs = window.getComputedStyle(wrap);
  const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) + 4;
  const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0) + 4;
  const outerW = viewport?.clientWidth || wrap.clientWidth;
  const maxBlockPx = parseFloat(cs.maxBlockSize);
  const outerH = Number.isFinite(maxBlockPx) && maxBlockPx > 0 ? maxBlockPx : wrap.clientHeight;
  if (outerW <= 0 || outerH <= 0) return;

  const availWidth = Math.max(160, outerW - padX);
  const availHeight = Math.max(160, outerH - padY);
  const nextZoom = computeGraphFitZoom({ viewWidth: vb.vw, viewHeight: vb.vh, availWidth, availHeight });
  const scaledW = String(Math.round(vb.vw * nextZoom));
  const scaledH = String(Math.round(vb.vh * nextZoom));

  if (Math.abs(nextZoom - state.graphZoom) >= 0.005 || svg.getAttribute("width") !== scaledW) {
    state.graphZoom = nextZoom;
    svg.setAttribute("width", scaledW);
    svg.setAttribute("height", scaledH);
    svg.classList.toggle("is-zoomed", nextZoom !== 1);
    if (nextZoom !== 1) svg.classList.remove("is-compact");
    const resetBtn = document.querySelector<HTMLButtonElement>('[data-action="graph-zoom-reset"]');
    if (resetBtn) resetBtn.textContent = `${Math.round(nextZoom * 100)}%`;
    state.lastRenderDigest = computeRenderDigest();
  }
}

function ensureGraphViewportObserver(): void {
  syncHiddenAwareViewportObserver<HTMLElement>({
    isHidden: isWorkbenchHidden,
    getViewport: () =>
      typeof ResizeObserver === "undefined"
        ? null
        : document.querySelector<HTMLElement>(".graph-canvas-viewport"),
    cleanup: () => {
      if (graphFitRafId !== null) {
        window.cancelAnimationFrame(graphFitRafId);
        graphFitRafId = null;
      }
      if (graphResizeObserver) {
        graphResizeObserver.disconnect();
        graphResizeObserver = null;
      }
      observedGraphViewport = null;
    },
    observe: (viewport) => {
      if (observedGraphViewport === viewport && graphResizeObserver) return;
      if (!graphResizeObserver) {
        graphResizeObserver = new ResizeObserver(() => {
          if (!state.graphFitMode) return;
          if (graphFitRafId !== null) window.cancelAnimationFrame(graphFitRafId);
          graphFitRafId = window.requestAnimationFrame(() => {
            graphFitRafId = null;
            syncGraphFitToDom();
          });
        });
      } else {
        graphResizeObserver.disconnect();
      }
      observedGraphViewport = viewport;
      graphResizeObserver.observe(viewport);
    },
  });
}

function avatarFor(backend: string): { letter: string; bg: string } {
  const current = AVATAR_META[backend] ?? AVATAR_META.mock!;
  return { ...current, bg: BACKEND_COLORS[backend] ?? current.bg };
}

export function formatBuildMismatchBanner(
  serverBuildId: string | null | undefined,
  localBuildId: string,
  lang: "zh-CN" | "en" = getLanguage(),
): string | null {
  if (!serverBuildId || localBuildId === "dev" || serverBuildId === localBuildId) return null;
  const en = lang === "en";
  if (serverBuildId > localBuildId) {
    return en
      ? `Service updated (${serverBuildId} vs panel ${localBuildId}). Reopen this panel.`
      : `服务版本已更新（服务 ${serverBuildId}，面板 ${localBuildId}），请重新打开面板。`;
  }
  return en
    ? `Panel is newer than running service (panel ${localBuildId} vs service ${serverBuildId}). Restart the Poly Swarm service.`
    : `面板版本高于运行中服务（面板 ${localBuildId}，服务 ${serverBuildId}），请重启 Poly Swarm 服务。`;
}

export function shouldHandleDialogScrimClick(btn: Element, target: EventTarget | null): boolean {
  if (!btn.classList?.contains("drawer-scrim")) return true;
  const el = target && typeof (target as Element).closest === "function"
    ? (target as Element)
    : (target as Node | null)?.parentElement ?? null;
  if (!el) return false;
  return !el.closest('.staff-editor-modal, .rules-drawer-modal, [role="dialog"]');
}

function showToast(msg: string): void {
  state.toast = msg;
  render();
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    state.toast = null;
    render();
  }, 3200);
}

function fmtCompactTokens(n: number): string {
  if (!n || n <= 0) return "0";
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtTime(ts: number | null | undefined): string {
  if (!ts) return "-";
  return new Date(ts).toLocaleTimeString([], { hour12: false });
}

function stateDotClass(st: string): string {
  if (st === "working") return "dot-info";
  if (st === "waiting") return "dot-ok";
  if (st === "error") return "dot-err";
  if (st === "stopped") return "dot-warn";
  return "dot-muted";
}

function roleLabel(role: WorkerRole, capability?: CapabilityTag): string {
  if (capability === "architect") return getLanguage() === "en" ? "Architect" : "架构岗";
  if (role === "author") return getLanguage() === "en" ? "Author" : "实现岗";
  if (role === "verifier") return getLanguage() === "en" ? "Reviewer" : "审校岗";
  if (role === "researcher") return getLanguage() === "en" ? "Researcher" : "调研岗";
  return getLanguage() === "en" ? "Specialist" : "协作岗";
}

function isReadOnly(): boolean {
  return state.historyBrowsingMode || Boolean(state.snapshot?.read_only_reason) || state.snapshot?.swarm?.status !== "active" && Boolean(state.snapshot?.swarm);
}

function extractStructured<T>(result: unknown): T | null {
  if (!result || typeof result !== "object") return null;
  const r = result as { structuredContent?: unknown };
  if (r.structuredContent && typeof r.structuredContent === "object") {
    return r.structuredContent as T;
  }
  return null;
}

function readHttpActionToken(): string | null {
  const key = "poly-swarm.ui-action-token";
  const loc = window.location;
  let token: string | null = null;
  if (loc?.href) {
    try {
      const url = new URL(loc.href);
      token = new URLSearchParams(url.hash.slice(1)).get("action_token");
      if (token !== null) {
        url.hash = "";
        window.history?.replaceState?.(window.history.state, "", url);
      }
    } catch {
      // Ignore malformed or synthetic URLs without a valid href.
    }
  } else if (typeof loc?.hash === "string" && loc.hash) {
    token = new URLSearchParams(loc.hash.replace(/^#/, "")).get("action_token");
  }
  if (token !== null && /^[a-f0-9]{48}$/.test(token)) {
    try { window.sessionStorage?.setItem(key, token); } catch { /* this page still has the token */ }
    return token;
  }
  try { return window.sessionStorage?.getItem(key) ?? null; } catch { return null; }
}

async function callBackendTool<T>(
  toolName: string,
  args: Record<string, unknown>,
  httpFallback: { method: "GET" | "POST"; url: string; body?: unknown },
): Promise<T> {
  if (isMcpMode && mcpApp) {
    const res = await mcpApp.callServerTool({ name: toolName, arguments: args });
    if ((res as { isError?: boolean }).isError) {
      const msg =
        (res as { content?: Array<{ text?: string }> }).content?.[0]?.text ||
        `Tool ${toolName} failed`;
      throw new Error(msg);
    }
    const structured = extractStructured<T>(res);
    if (!structured) {
      throw new Error(`Tool ${toolName} returned no structuredContent`);
    }
    return structured;
  }

  const resp = await fetch(httpFallback.url, {
    method: httpFallback.method,
    ...(httpFallback.method === "POST" ? {
      mode: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(httpActionToken ? { "X-Poly-Swarm-Action-Token": httpActionToken } : {}),
      },
      body: JSON.stringify(httpFallback.body ?? args),
    } : {}),
  });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
  }
  return (await resp.json()) as T;
}

async function syncFocusToServer(params: {
  swarm_id?: string | null;
  worker_name?: string | null;
  tab?: WorkbenchTab;
}): Promise<void> {
  if (state.historyBrowsingMode) return;
  try {
    const focus = await callBackendTool<{ seq: number }>(
      "app_focus_worker",
      params,
      { method: "POST", url: "/api/focus" },
    );
    if (typeof focus.seq === "number" && focus.seq > state.lastFocusSeq) {
      state.lastFocusSeq = focus.seq;
    }
  } catch {
    // ignore focus sync failure
  }
}

function currentSurface(): "workbench" | "global" {
  return effectiveSurface(state);
}

let draggingStaffId: string | null = null;

function effectiveTeamFlowProfile(snap: DashboardSnapshot): TeamFlowProfile {
  return state.teamFlowDraft ?? snap.team_flow ?? buildDefaultTeamFlowProfile(snap.staff_roster ?? [], snap.dispatch_policy?.identities);
}

function preferredTeamWorkflowId(snap: DashboardSnapshot): string | null {
  const teams = snap.teams ?? [];
  if (state.teamWorkflowDefaultsTeamId && teams.some((item) => item.team.id === state.teamWorkflowDefaultsTeamId)) {
    return state.teamWorkflowDefaultsTeamId;
  }
  const activeId = snap.team?.id ?? state.selectedTeamId;
  if (activeId && teams.some((item) => item.team.id === activeId)) return activeId;
  return teams.find((item) => item.is_bound_to_current)?.team.id ?? teams[0]?.team.id ?? null;
}

let teamWorkflowDefaultsGeneration = 0;

async function loadTeamWorkflowDefaults(
  teamId: string | null = state.snapshot ? preferredTeamWorkflowId(state.snapshot) : null,
  workflowId: TeamWorkflowPresetId = state.teamWorkflowDefaultsWorkflowId,
): Promise<void> {
  const snap = state.snapshot;
    if (!snap || !teamId) return;
  state.teamWorkflowDefaultsTeamId = teamId;
  state.teamWorkflowDefaultsWorkflowId = workflowId;
  state.teamWorkflowDefaultsLoading = true;
  state.teamWorkflowDefaultsError = null;
  const generation = ++teamWorkflowDefaultsGeneration;
  render();
  const request = { op: "get", team_id: teamId, workflow_id: workflowId };
  try {
    const result = await callBackendTool<TeamWorkflowDefaultsData>(
      "poly_team_workflow_default",
      request,
      { method: "POST", url: "/api/team-workflow-default" },
    );
    if (state.teamWorkflowDefaultsTeamId !== teamId || generation !== teamWorkflowDefaultsGeneration ||
        state.teamWorkflowDefaultsWorkflowId !== workflowId ||
        state.snapshot?.teams?.every((item) => item.team.id !== teamId)) return;
    if (!state.teamWorkflowDefaultsDirty) state.teamWorkflowDefaults = result;
  } catch (err) {
    if (state.teamWorkflowDefaultsTeamId === teamId && state.teamWorkflowDefaultsWorkflowId === workflowId &&
        generation === teamWorkflowDefaultsGeneration) {
      state.teamWorkflowDefaultsError = err instanceof Error ? err.message : String(err);
    }
  } finally {
    if (state.teamWorkflowDefaultsTeamId === teamId && state.teamWorkflowDefaultsWorkflowId === workflowId &&
        generation === teamWorkflowDefaultsGeneration) {
      state.teamWorkflowDefaultsLoading = false;
      render();
    }
  }
}

async function saveTeamWorkflowDefaults(): Promise<void> {
  const snap = state.snapshot;
  const data = state.teamWorkflowDefaults;
  if (!snap || !data || !state.teamWorkflowDefaultsDirty || state.teamWorkflowDefaultsBusy ||
      state.historyBrowsingMode || currentSurface() !== "global") return;
  const teamId = data.team_id;
  const workflowId = data.workflow_id;
  const generation = ++teamWorkflowDefaultsGeneration;
  state.teamWorkflowDefaultsBusy = true;
  state.teamWorkflowDefaultsError = null;
  render();
  try {
    const request = {
      op: "save", team_id: teamId, workflow_id: workflowId, expected_revision: data.revision,
      enabled: data.enabled, ...(data.draft ? { draft: data.draft } : {}),
    };
    const result = await callBackendTool<TeamWorkflowDefaultsData>(
      "poly_team_workflow_default",
      request,
      { method: "POST", url: "/api/team-workflow-default" },
    );
    if (state.teamWorkflowDefaultsTeamId !== teamId || state.teamWorkflowDefaultsWorkflowId !== workflowId ||
        generation !== teamWorkflowDefaultsGeneration) return;
    state.teamWorkflowDefaults = result;
    state.teamWorkflowDefaultsDirty = false;
    state.teamWorkflowDefaultsError = null;
  } catch (err) {
    if (state.teamWorkflowDefaultsTeamId === teamId && state.teamWorkflowDefaultsWorkflowId === workflowId &&
        generation === teamWorkflowDefaultsGeneration) {
      state.teamWorkflowDefaultsError = err instanceof Error ? err.message : String(err);
    }
  } finally {
    if (state.teamWorkflowDefaultsTeamId === teamId && state.teamWorkflowDefaultsWorkflowId === workflowId &&
        generation === teamWorkflowDefaultsGeneration) {
      state.teamWorkflowDefaultsBusy = false;
      render();
    }
  }
}

function updateTeamWorkflowDefaults(mutator: (draft: DeliverableWorkflowConfig) => void): void {
  const data = state.teamWorkflowDefaults;
  if (!data?.draft || state.teamWorkflowDefaultsBusy) return;
  const draft = structuredClone(data.draft);
  mutator(draft);
  state.teamWorkflowDefaults = { ...data, draft };
  state.teamWorkflowDefaultsDirty = true;
}

function setTeamWorkflowPresetEnabled(enabled: boolean): void {
  const data = state.teamWorkflowDefaults;
  if (!data || state.teamWorkflowDefaultsBusy) return;
  state.teamWorkflowDefaults = { ...data, enabled };
  state.teamWorkflowDefaultsDirty = true;
  render();
}

function syncWorkbenchBrowserUrl(swarmId: string): void {
  if (isMcpMode || typeof window === "undefined") return;
  if (window.parent && window.parent !== window) return;
  if (typeof window.history?.replaceState !== "function") return;
  window.history.replaceState(window.history.state ?? null, "", buildWorkbenchSyncUrl(swarmId, window.location));
}

async function enterWorkbench(targetSwarmId: string, targetTeamId: string | null = null, destination: "detail" | "workflow" = "detail"): Promise<void> {
  const swarmId = targetSwarmId.trim();
  if (!swarmId) return;
  stopTimelineReplay();
  stopGraphReplay(true);
  hoveredGraphTarget = null;
  const resolvedTeamId = targetTeamId?.trim() || resolveSwarmTeamId(state.snapshot, swarmId);
  if (state.selectedSwarmId !== swarmId || state.historyBrowsingMode) {
    resetWorkerSelection();
  }
  Object.assign(state, switchStateToWorkbench(state, { swarmId, teamId: resolvedTeamId }));
  if (destination === "workflow") {
    state.activeTab = "graph";
    state.flowSection = "workflow";
  }
  syncWorkbenchBrowserUrl(swarmId);
  pollScheduler.bumpEpoch();
  ++dashboardRequest;
  void syncFocusToServer({ swarm_id: swarmId, tab: destination === "workflow" ? "graph" : "detail" });
  await refreshDashboard(false, true).catch((err) => showToast(String(err)));
}

function goGlobal(section: GlobalHrSection | "rules" = "companies"): void {
  stopTimelineReplay();
  const wasHistory = state.historyBrowsingMode;
  Object.assign(state, switchStateToGlobal(state));
  if (wasHistory) {
    selectActiveWorker(null, { openDetail: false });
    pollScheduler.bumpEpoch();
  }
  state.globalTab = "hr";
  if (section === "rules") {
    state.globalHrSection = "staff";
    state.advancedRulesOpen = true;
  } else {
    state.globalHrSection = section;
    state.advancedRulesOpen = false;
  }
  if (state.globalHrSection === "staff" && state.teamWorkflowView === "deliverables") {
    const teamId = state.snapshot ? preferredTeamWorkflowId(state.snapshot) : null;
    if (teamId) {
      state.teamWorkflowDefaultsTeamId = teamId;
      if (state.teamWorkflowDefaults?.team_id !== teamId ||
          state.teamWorkflowDefaults.workflow_id !== state.teamWorkflowDefaultsWorkflowId) {
        state.teamWorkflowDefaults = null;
        state.teamWorkflowDefaultsDirty = false;
        void loadTeamWorkflowDefaults(teamId, state.teamWorkflowDefaultsWorkflowId);
      }
    }
  }
  if (!state.modelsLoaded && !state.modelsLoading) void loadBackendModels(false);
  pollScheduler.scheduleNext();
}

function applyTab(tab: WorkbenchTab): void {
  if (tab === "settings" && !isReadOnly()) goGlobal("rules");
  else state.activeTab = normalizeTab(tab);
  if (state.activeTab !== "graph" || currentSurface() === "global") {
    stopGraphReplay(true);
    stopTimelineReplay();
  }
  syncWorkbenchPollCadence();
}

function tr(zh: string, en: string): string {
  return esc(getLanguage() === "en" ? en : zh);
}

function computeRenderDigest(): string {
  const snap = state.snapshot;
  if (!snap) return "empty";
  const surf = currentSurface();
  const backendsSig = snap.backends
    .map((b) => `${b.backend}:${b.installed}:${b.version ?? ""}:${b.cooldown_until ?? 0}:${b.supports_strict_readonly}:${b.cooldown_reason ?? ""}`)
    .join("|");
  const draftsSig = [...state.configDrafts.entries()]
    .map(([k, v]) => `${k}:${v.enabled}:${v.defaultModel}:${v.defaultEffort}:${v.customMode}`)
    .join("|");

  if (surf === "global") {
    const policySig = snap.dispatch_policy
      ? `${snap.dispatch_policy.layers.map((l) => `${l.layer}:${l.override_count}`).join(",")}:${Object.keys(snap.dispatch_policy.identities).length}:${snap.dispatch_policy.topology.length}:${snap.dispatch_policy.warnings.length}`
      : "no-policy";
    return JSON.stringify([
      surf, state.canSendMessage, state.surfaceMode, state.globalOverride, teamBusy,
      !canReturnToSessionFromGlobal(state) ? resolveLiveWorkbenchSwarm(snap, state)?.swarmId ?? "" : "",
      state.globalTab, state.globalHrSection, state.selectedVendor,
      state.staffQuery, state.staffFilter, state.staffEditorDraft, state.staffSaving, snap.staff_roster, snap.staff_performance,
      state.advancedRulesOpen, state.teamFlowDraft, state.teamFlowSaving, snap.team_flow, snap.host_context,
      state.teamWorkflowView, state.teamWorkflowDefaultsTeamId, state.teamWorkflowDefaultsWorkflowId,
      state.teamWorkflowDefaults, state.teamWorkflowDefaultsLoading, state.teamWorkflowDefaultsBusy,
      state.teamWorkflowDefaultsDirty, state.teamWorkflowDefaultsError, state.teamWorkflowDefaultsSelectedStep,
      snap.agy_companies, snap.agy_company_usage, state.selectedAgyCompany, state.agyCompanyDraft,
      state.agyCompanySaving, state.agyImportOpen, state.agyImportLoading, state.agyImportFailed,
      state.agyCompanyModels,
      snap.companies, snap.company_usage, state.companyFilterBackend, state.companyEditorDraft, state.companySaving,
      state.agyImportAccounts, [...state.agyImportPicked],
      state.archiveQuery, state.archiveRepoFilter, state.archiveSort, state.archiveViewMode,
      state.selectedArchiveConvId, state.archiveUnassignedOpen, state.archiveRenamingConvId,
      state.globalTab === "history" ? [snap.conversation_archives, snap.teams] : null,
      state.policyEditScope, state.expandedIdentityId ?? "", state.newIdentityOpen, state.savingPolicy,
      policySig, snap.dispatch_policy, state.selectedSwarmId ?? "", snap.swarm?.id ?? "", snap.swarm?.repo_root ?? "",
      state.modelsLoading, state.modelsLoaded, state.backendModels,
      state.savingAllConfigs, state.savingBackends.size, draftsSig,
      backendsSig, snap.backend_configs ?? {},
      snap.global_usage_by_backend, snap.global_usage_by_vendor, snap.native_overview,
      state.toast ?? "", getPreferences(), snap.ui_build_id ?? "",
    ]);
  }

  const workersSig = snap.workers
    .map(
      (w) =>
        `${w.name}:${w.staff_id ?? ""}:${w.display_name ?? ""}:${w.staff_avatar ?? ""}:${w.state}:${w.pending_dispatch_seq ?? ""}:${w.backend}:${w.model ?? ""}:${w.usage.turns}:${w.usage.total_tokens}:${w.latest_turn?.id ?? ""}:${w.latest_event?.id ?? ""}:${w.pending_approval_count ?? 0}:${w.seat_state ?? ""}:${w.deliverable_state ?? ""}:${w.merged_count ?? 0}:${w.assignment_state ?? ""}:${w.assignment_verdict ?? ""}`,
    )
    .join("|");
  const risksSig = workbenchRiskDigest(snap);
  const approvalsSig = JSON.stringify([
    snap.pending_approval_count ?? 0,
    (snap.pending_approvals ?? []).map((a) => `${a.id}:${a.status}:${a.decision ?? ""}:${a.resolved_at ?? 0}`),
  ]);
  const chatPagesSig = state.chatEventPages.size
    ? [...state.chatEventPages.entries()]
        .map(([k, v]) => `${k}:${v.events.length}:${v.events.at(-1)?.id ?? 0}:${v.loading ? 1 : 0}:${v.complete ? 1 : 0}`)
        .join("|")
    : "";
  const lastBoardSeq = snap.board_tail[snap.board_tail.length - 1]?.seq ?? 0;
  const lastEventId = state.turnEvents[state.turnEvents.length - 1]?.id ?? 0;
  const graphSummary = snap.dispatch_graph?.summary;
  const graphSig = snap.dispatch_graph
    ? `${snap.dispatch_graph.nodes.length}:${snap.dispatch_graph.edges.length}:${snap.dispatch_graph.timeline.length}:${graphSummary?.review_pass_count ?? 0}:${graphSummary?.pending_review_count ?? 0}:${graphSummary?.review_fail_count ?? 0}:${graphSummary?.merge_count ?? 0}:${graphSummary?.planned_only_count ?? 0}`
    : "no-graph";
  const policySig = snap.dispatch_policy
    ? `${snap.dispatch_policy.layers.map((l) => `${l.layer}:${l.override_count}`).join(",")}:${Object.keys(snap.dispatch_policy.identities).length}:${snap.dispatch_policy.topology.length}:${snap.dispatch_policy.warnings.length}`
    : "no-policy";

  return JSON.stringify([
    surf, state.canSendMessage, state.actionInFlight,
    snap.team, snap.teams, state.matchReason, state.historySwarmId, state.historyTeamId,
    state.boardSearchOpen, state.boardFiltersOpen, state.flowSection, state.timeline,
    snap.staff_roster?.map(({ id, name, avatar }) => [id, name, avatar]),
    state.candidateIntent, state.historyFromGlobal,
    snap.swarm?.id ?? "",
    snap.swarm?.title ?? "",
    snap.swarm?.status ?? "",
    snap.swarm?.closing_state, snap.swarm?.gc_status,
    snap.swarm?.plan_json ?? "",
    snap.plan?.goal.line,
    teamTaskRenderDigest(snap.team_task),
    snap.swarms, snap.swarm_summaries, snap.channels, snap.usage_by_worker, snap.usage_by_backend,
    snap.session_usage_breakdown, snap.session_usage_by_worker, snap.session_turn_usages,
    snap.native?.can_manage, snap.native?.observing, snap.native?.capture_replies, snap.native?.truncated,
    snap.native?.executions.map((x) => [x.id, x.updated_at, x.state, x.events.at(-1)?.event_id, x.event_count, x.message_count, x.next_before, x.controls, x.usage]),
    snap.secondment_history, snap.usage_totals, snap.effective_defaults,
    snap.ui_focus.seq,
    state.selectedSwarmId ?? "",
    state.historyBrowsingMode,
    state.historyDrawerOpen,
    state.activeTab,
    state.planBannerExpanded,
    state.showKilledWorkers,
    state.boardSearchQuery,
    [...state.expandedBoardSeqs],
    state.highlightedSeq ?? 0,
    state.detailViewMode,
    state.selectedWorkerName ?? "",
    state.selectedTurnId ?? "",
    state.rawTraceChunks,
    state.configExpanded,
    state.showPatch,
    state.switchTargetWorker ?? "",
    state.traceFilter,
    state.boardChannelFilter,
    state.boardTagFilter,
    state.boardSenderFilter,
    [...state.expandedKeys],
    state.toast ?? "",
    state.graphFilterMode,
    state.graphDensityMode,
    state.selectedGraphNodeId ?? "",
    state.selectedGraphEdgeId ?? "",
    state.graphZoom,
    state.graphFitMode,
    state.workbenchFilter,
    state.reviewTab,
    state.finishBlockedItems.map((item) => `${item.worker_name}:${item.reason}`).join("|"),
    state.finishDiscardMode,
    state.workerDetailOpen,
    state.studioPeekWorker ?? "",
    state.officeBannerExpanded,
    state.blackboardOpen,
    state.blackboardSection,
    state.silentPost,
    state.graphReplayCount,
    state.teamDockOpen,
    state.newWaveFormOpen,
    state.candidatesLoading,
    state.candidateBackend ?? "",
    state.candidateError ?? "",
    state.candidates,
    approvalsSig,
    state.approvalBusy.size,
    getPreferences(),
    snap.deliverables,
    snap.blackboard_messages?.map((m) => m.seq).join(",") ?? "",
    snap.read_only_reason ?? "",
    compactDiffDigest(state.workerDetail?.diff),
    state.workerDetail?.turns.map((turn) => `${turn.id}:${turn.status}:${turn.ended_at ?? 0}`).join("|") ?? "",
    chatPagesSig,
    draftsSig,
    workersSig,
    risksSig,
    snap.board_tail.length,
    lastBoardSeq,
    state.turnEvents.length,
    lastEventId,
    backendsSig,
    snap.backend_configs ?? {},
    graphSig, snap.dispatch_graph?.timeline.at(-1),
    snap.workers.map((w) => [w.role, w.identity_id, w.capability, w.effort, w.needs_handoff, w.last_error, w.worktree_branch]),
    policySig, snap.dispatch_policy,
  ]);
}

function applyServerPreferences(next: UiPreferencesRecord): void {
  const previous = getPreferences();
  hydratePreferences(next);
  if (previous.autoCollapseBannerNarrow !== next.autoCollapseBannerNarrow) {
    state.officeBannerExpanded = !next.autoCollapseBannerNarrow || !narrow.matches;
  }
  applyPreferences(hostTheme);
}

async function savePreferences(patch: Partial<UiPreferencesRecord>): Promise<void> {
  if (preferencesBusy) return;
  preferencesBusy = true;
  ++dashboardRequest;
  try {
    const result = await callBackendTool<{ ui_preferences: UiPreferencesRecord }>(
      "app_preferences", { op: "set", patch }, { method: "POST", url: "/api/preferences", body: { patch } },
    );
    applyServerPreferences(result.ui_preferences);
  } catch (err) {
    showToast(String(err));
  } finally {
    preferencesBusy = false;
    render();
  }
}

function acceptSessionSnapshot(snap: DashboardSnapshot): void {
  if (snap.ui_preferences && !preferencesBusy) applyServerPreferences(snap.ui_preferences);
  if (state.historyBrowsingMode) return;
  state.conversationId = snap.active_conversation_id || state.conversationId;
  if (currentSurface() !== "workbench") return;
  const reason = snap.match_reason ?? "none";
  if (!snap.swarm && reason === "none") {
    if (state.selectedSwarmId !== null) resetWorkerSelection();
    state.selectedSwarmId = null;
    state.selectedTeamId = null;
    state.matchReason = "none";
    return;
  }
  if (state.selectedSwarmId !== (snap.swarm?.id ?? null)) resetWorkerSelection();
  state.selectedSwarmId = snap.swarm?.id ?? null;
  state.selectedTeamId = snap.team?.id ?? null;
  if (!["explicit_swarm", "explicit_team"].includes(reason) || state.matchReason === "none") state.matchReason = reason;
}

function applySessionHints(input: unknown): void {
  const hints = readSessionHints(input);
  if (hints.conversationId && state.conversationId !== hints.conversationId) {
    if (state.conversationId || connected) {
      pollScheduler.bumpEpoch();
      ++dashboardRequest;
      state.selectedSwarmId = state.selectedTeamId = null;
      state.historySwarmId = state.historyTeamId = null;
      state.selectedArchiveConvId = state.archiveRenamingConvId = null;
      state.historyBrowsingMode = state.historyDrawerOpen = false;
      state.activeTab = "detail";
      pendingHandoff = null;
      state.repoRoot = null;
      state.matchReason = "none";
      state.snapshot = null;
      resetWorkerSelection();
    }
    state.conversationId = hints.conversationId;
  }
  if (hints.repoRoot && state.repoRoot !== hints.repoRoot) {
    if (nativeDetail) resetNativeDetail();
    state.repoRoot = hints.repoRoot;
  }
}

async function manageTeam(action: "attach" | "new_wave", teamId: string, swarmId?: string, title?: string): Promise<void> {
  if (teamBusy || state.historyBrowsingMode) return;
  const conversationId = state.conversationId;
  const existing = state.snapshot?.teams?.find(({ team }) => team.id === teamId);
  const inArchives = state.snapshot?.conversation_archives?.sessions.some(
    (s) => s.bound_team_id === teamId || s.team_ids.includes(teamId),
  );
  if (!existing && !inArchives && state.snapshot?.team?.id !== teamId) return;
  const current = state.snapshot;
  if (action === "new_wave" && (!title || !current || current.team?.id !== teamId || !canManageCurrentTeam(current))) return;
  teamBusy = true;
  pendingHandoff = null;
  let switchedScope = false;
  pollScheduler.bumpEpoch();
  ++dashboardRequest;
  render();
  try {
    const result = await callBackendTool<TeamAttachResult>("app_team_action", {
      action, team_id: teamId, ...(action === "attach" && swarmId ? { swarm_id: swarmId } : {}),
      ...(conversationId ? { conversation_id: conversationId } : {}),
      ...(action === "new_wave" ? { title, repo_root: current?.team?.repo_root } : state.repoRoot ? { repo_root: state.repoRoot } : {}),
      ...(action === "attach" ? { reopen: false } : {}),
      surface: "workbench",
    }, { method: "POST", url: "/api/team-action" });
    if (state.conversationId !== conversationId) return;
    resetWorkerSelection();
    state.globalOverride = state.historyBrowsingMode = false;
    state.surfaceMode = "workbench";
    state.historySwarmId = state.historyTeamId = null;
    state.activeTab = "detail";
    state.selectedTeamId = result.team.id;
    state.selectedSwarmId = result.swarm?.id ?? null;
    state.matchReason = "explicit_team";
    state.snapshot = mergeNativeWindow(result.snapshot);
    acceptSessionSnapshot(state.snapshot);
    switchedScope = true;
    // Reflect the new team immediately, before waiting for a host acknowledgement.
    state.historyDrawerOpen = false;
    void syncFocusToServer({ swarm_id: result.swarm?.id ?? null, tab: "detail" });
    render();
    if (result.handoff_context) {
      const canUpdate = Boolean(mcpApp?.getHostCapabilities()?.updateModelContext?.text);
      if (canUpdate && mcpApp) {
        try {
          await mcpApp.updateModelContext({
            content: [{ type: "text", text: result.handoff_context }],
          });
        } catch {
          if (state.conversationId === (result.snapshot.active_conversation_id || conversationId)) pendingHandoff = result.handoff_context;
        }
      } else pendingHandoff = result.handoff_context;
      if (pendingHandoff) state.historyDrawerOpen = true;
    }
    showToast(action === "new_wave" ? tr("已在同一团队创建新轮次。", "New wave created in this team.")
      : result.binding ? t("teamAttached") : tr("已在面板切换团队", "Team selected in this panel"));
  } catch (err) {
    showToast(String(err));
  } finally {
    teamBusy = false;
    render();
    resumeSchedulerAfterTransition(pollScheduler, switchedScope);
  }
}

function canManageCurrentTeam(snap: DashboardSnapshot): boolean {
  const team = snap.team;
  return Boolean(team && team.status !== "archived" && !state.historyBrowsingMode && (
    !snap.swarm || snap.swarm.id === team.active_swarm_id || snap.match_reason === "conversation_binding" ||
    snap.teams?.some((item) => item.team.id === team.id && item.is_bound_to_current)
  ));
}

async function renameCurrentTeam(id: string, name: string): Promise<void> {
  const snap = state.snapshot;
  if (teamBusy || !snap || snap.team?.id !== id || !canManageCurrentTeam(snap) || name === snap.team.name) return;
  teamBusy = true;
  try {
    const { team } = await callBackendTool<{ team: TeamRecord }>("app_team_action",
      { action: "rename", team_id: id, name }, { method: "POST", url: "/api/team-action" });
    if (state.snapshot?.team?.id === id) {
      state.snapshot = { ...state.snapshot, team, teams: state.snapshot.teams?.map((item) =>
        item.team.id === id ? { ...item, team } : item) };
      showToast(tr("已保存团队名称。", "Team name saved."));
    }
  } catch (err) {
    showToast(String(err));
  } finally {
    teamBusy = false;
    render();
  }
}

async function mutateArchiveAction(
  payload: Record<string, unknown>,
  toastMsg: string,
): Promise<boolean> {
  if (teamBusy) return false;
  teamBusy = true;
  render();
  try {
    const res = await callBackendTool<{ conversation_archives?: ConversationArchivesPayload }>(
      "app_team_action",
      {
        ...payload,
        ...(state.conversationId ? { conversation_id: state.conversationId } : {}),
      },
      { method: "POST", url: "/api/team-action" },
    );
    if (res.conversation_archives && state.snapshot) {
      state.snapshot.conversation_archives = res.conversation_archives;
    }
    showToast(toastMsg);
    return true;
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
    return false;
  } finally {
    teamBusy = false;
    render();
  }
}

const MAX_CATCHUP_BATCHES = 2;

function resetDetailSyncState(): void {
  workerDetailRequest += 1;
  turnEventsRequest += 1;
  lastSyncedDetailKey = null;
  lastTrackedWorkerState = null;
  turnEventsTurnId = null;
  turnFullLoadInFlightTurnId = null;
  pendingCatchUp = null;
  state.tracePage = null;
}

function isDetailPaneVisible(
  surf: "workbench" | "global" = currentSurface(),
  snap: DashboardSnapshot | null = state.snapshot,
): boolean {
  return Boolean(
    !isWorkbenchHidden() &&
      surf === "workbench" &&
      state.activeTab === "detail" &&
      (state.workerDetailOpen || wide.matches) &&
      Boolean(snap?.swarm) &&
      Boolean(state.selectedWorkerName),
  );
}

function hasPendingLiveTurnRecovery(): boolean {
  if (!isDetailPaneVisible() || state.historyBrowsingMode) return false;
  if (pendingCatchUp) return true;
  if (!state.selectedTurnId || !state.selectedWorkerName) return false;
  const worker = state.snapshot?.workers.find((w) => w.name === state.selectedWorkerName);
  return Boolean(
    worker?.latest_turn?.id === state.selectedTurnId && turnEventsTurnId !== state.selectedTurnId,
  );
}

function syncWorkbenchPollCadence(): void {
  if (!pollScheduler.isInFlight && (pollScheduler.hasTimer || hasPendingLiveTurnRecovery())) {
    pollScheduler.scheduleNext();
  }
}

function ensureWorkbenchPollArmed(): void {
  syncWorkbenchPollCadence();
}

function selectActiveWorker(
  workerName: string | null,
  opts: { openDetail?: boolean; keepDetailOpen?: boolean } = {},
): void {
  const changed = state.selectedWorkerName !== workerName;
  if (changed || workerName === null) {
    state.selectedWorkerName = workerName;
    state.workerDetail = null;
    state.selectedTurnId = null;
    state.turnEvents = [];
    clearChatEventCache(state.chatEventPages, chatEventCursors);
    state.showPatch = false;
    resetDetailSyncState();
  }
  if (opts.openDetail !== undefined) {
    state.workerDetailOpen = opts.openDetail;
  } else if (changed && !opts.keepDetailOpen && workerName === null) {
    state.workerDetailOpen = false;
  }
}

async function selectAndLoadTurn(turnId: string, detailViewMode?: "trace"): Promise<void> {
  if (detailViewMode) state.detailViewMode = detailViewMode;
  state.selectedTurnId = turnId;
  state.turnEvents = [];
  turnEventsTurnId = null;
  pendingCatchUp = null;
  turnFullLoadInFlightTurnId = turnId;
  state.tracePage = { turnId, loading: true, reachedEnd: false, windowed: false, cursorId: 0 };
  render();
  try {
    await refreshTurnEvents(turnId, false);
  } catch (err) {
    if (state.tracePage?.turnId === turnId) {
      state.tracePage = { ...state.tracePage, loading: false };
    }
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    ensureWorkbenchPollArmed();
  }
  render();
}

function isWorkbenchHidden(): boolean {
  if (workbenchDisposed) return true;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return true;
  if (isMcpMode && !embeddedSwarmId && typeof window !== "undefined" && (window.innerWidth === 0 || window.innerHeight === 0)) return true;
  if (embeddedSwarmId && document.getElementById(dashboardRootId)?.hidden) return true;
  return false;
}

function isSessionPollCurrent(expectedSessionEpoch: number, expectedPollEpoch: number): boolean {
  return (
    !workbenchDisposed &&
    expectedSessionEpoch === workbenchEpoch &&
    expectedPollEpoch === pollScheduler.currentEpoch
  );
}

function buildPollScheduler() {
  return createPollScheduler<{
    snap: DashboardSnapshot;
    surf: "workbench" | "global";
    request: number;
    sessionEpoch: number;
  }>({
    isHidden: isWorkbenchHidden,
    shouldDeferPoll,
    getDelay: () =>
      nextPollDelay(state.snapshot, {
        hidden: isWorkbenchHidden(),
        surface: currentSurface(),
        readOnlyArchive: state.historyBrowsingMode,
        hasPendingCatchUp: hasPendingLiveTurnRecovery(),
      }),
    fetch: async () => {
      const surf = currentSurface();
      const request = ++dashboardRequest;
      const sessionEpoch = workbenchEpoch;
      const scope =
        surf === "global" &&
        state.globalTab === "hr" &&
        state.selectedSwarmId;
      const target = dashboardTarget({
        surface: surf,
        swarmId: state.selectedSwarmId,
        teamId: state.selectedTeamId,
        conversationId: state.conversationId,
        repoRoot: state.repoRoot,
        historySwarmId: state.historySwarmId,
      });
      if (scope) {
        target.args.swarm_id = scope;
        delete target.args.conversation_id;
        delete target.args.repo_root;
      }
      const query = new URLSearchParams(
        Object.entries(target.args).map(([k, v]) => [k, typeof v === "boolean" ? (v ? "1" : "0") : v]),
      ).toString();
      const snap = await callBackendTool<DashboardSnapshot>(
        "app_get_dashboard",
        target.args,
        { method: "GET", url: `/api/dashboard?${query}` },
      );
      return { snap, surf, request, sessionEpoch };
    },
    isCurrent: ({ surf, request, sessionEpoch }) =>
      !workbenchDisposed &&
      sessionEpoch === workbenchEpoch &&
      request === dashboardRequest &&
      surf === currentSurface(),
    apply: async ({ snap, surf, request, sessionEpoch }, ctx) => {
      await applyDashboardPollResult(snap, surf, request, sessionEpoch, ctx);
    },
    onError: (err, ctx) => {
      if (!ctx.fromPoll) showToast(String(err));
    },
  });
}

let pollScheduler = buildPollScheduler();

async function refreshDashboard(fromPoll = false, forceDetail = false): Promise<void> {
  await pollScheduler.trigger({
    fromPoll,
    forceDetail,
    skipNoopRender: fromPoll,
  });
}

async function applyDashboardPollResult(
  snap: DashboardSnapshot,
  surf: "workbench" | "global",
  request: number,
  sessionEpoch: number,
  ctx: { epoch: number; fromPoll: boolean; forceDetail: boolean; skipNoopRender: boolean },
): Promise<void> {
  if (!isSessionPollCurrent(sessionEpoch, ctx.epoch) || request !== dashboardRequest) return;
  acceptSessionSnapshot(snap);
  void refreshDeliverableWorkflowRun();

  // Strict session isolation: only accept incoming focus updates belonging to THIS bound swarm_id.
  const incomingFocus = snap.ui_focus;
  let focusChangedWorker = false;
  if (
    !state.historyBrowsingMode &&
    surf === "workbench" &&
    state.selectedSwarmId &&
    incomingFocus &&
    incomingFocus.swarm_id === state.selectedSwarmId &&
    incomingFocus.seq > state.lastFocusSeq
  ) {
    state.lastFocusSeq = incomingFocus.seq;
    if (incomingFocus.tab) {
      applyTab(incomingFocus.tab);
    }
    if (incomingFocus.worker_name && incomingFocus.worker_name !== state.selectedWorkerName) {
      selectActiveWorker(incomingFocus.worker_name, {
        openDetail: incomingFocus.tab === "detail" ? true : undefined,
        keepDetailOpen: true,
      });
      focusChangedWorker = true;
    } else if (incomingFocus.worker_name && incomingFocus.tab === "detail") {
      state.workerDetailOpen = true;
    }
  }

  if (state.snapshot?.swarm?.id !== snap.swarm?.id) {
    state.finishBlockedItems = [];
    state.finishDiscardMode = false;
  }
  state.snapshot = mergeNativeWindow(snap, state.snapshot ?? undefined);
  reconcileAgySelection();

  const visibleWorkers = state.showKilledWorkers
    ? snap.workers
    : snap.workers.filter((w) => w.state !== "killed");
  const candidateWorkers = visibleWorkers.length > 0 ? visibleWorkers : snap.workers;

  if (!state.selectedWorkerName || !snap.workers.some((w) => w.name === state.selectedWorkerName)) {
    if (candidateWorkers.length > 0) {
      selectActiveWorker(candidateWorkers[0]!.name, { keepDetailOpen: true });
      focusChangedWorker = true;
    } else if (state.selectedWorkerName !== null) {
      selectActiveWorker(null, { keepDetailOpen: true });
    }
  }

  const detailVisible = isDetailPaneVisible(surf, snap);
  const selectedWorker = state.selectedWorkerName
    ? snap.workers.find((w) => w.name === state.selectedWorkerName) ?? null
    : null;
  const liveTurnId = selectedWorker?.latest_turn?.id ?? null;
  if (pendingCatchUp && (!selectedWorker || !liveTurnId || pendingCatchUp.turnId !== liveTurnId)) {
    pendingCatchUp = null;
  }
  const fallbackTailId =
    state.workerDetail?.turns[0]?.id === liveTurnId
      ? (state.workerDetail.latest_turn_events.at(-1)?.id ?? 0)
      : 0;
  const knownTurnEventTailId =
    liveTurnId && (!state.selectedTurnId || state.selectedTurnId === liveTurnId)
      ? (turnEventsTurnId === liveTurnId ? (state.turnEvents.at(-1)?.id ?? fallbackTailId) : fallbackTailId)
      : 0;

  const syncPlan = planWorkerDetailSync({
    snapshot: snap,
    selectedWorkerName: state.selectedWorkerName,
    detailVisible,
    currentDetail: state.workerDetail,
    currentSwarmId: state.selectedSwarmId,
    lastSyncedDetailKey,
    previousWorkerState: lastTrackedWorkerState,
    selectedTurnId: state.selectedTurnId,
    knownTurnEventTailId,
    forceDetail: ctx.forceDetail || focusChangedWorker,
    pendingCatchUp,
    turnEventsTurnId,
    turnFullLoadInFlightTurnId,
  });

  const paintBeforeDetail = shouldPaintBeforeDetail(ctx.fromPoll, computeRenderDigest(), state.lastRenderDigest);
  let paintedBeforeDetail = false;
  if (detailVisible && (syncPlan.fetchDetail || syncPlan.fetchTurnEvents)) {
    // Paint a changed approval state before the async detail fetch; skip it for no-op polls
    // so an unchanged detail DOM (and focused approval button) is left intact.
    if (paintBeforeDetail) {
      render();
      paintedBeforeDetail = true;
    }
    if (syncPlan.fetchDetail && snap.swarm && state.selectedWorkerName) {
      await refreshWorkerDetail(snap.swarm.id, state.selectedWorkerName, focusChangedWorker, false, {
        detailKey: syncPlan.detailKey,
        expectedEpoch: ctx.epoch,
        expectedSessionEpoch: sessionEpoch,
      });
    } else if (syncPlan.reloadTurnEvents && syncPlan.turnId && snap.swarm && state.selectedWorkerName) {
      await refreshTurnEvents(syncPlan.turnId, false, {
        expectedEpoch: ctx.epoch,
        expectedSessionEpoch: sessionEpoch,
        expectedSwarmId: snap.swarm.id,
        expectedWorkerName: state.selectedWorkerName,
        expectedWorkerState: syncPlan.nextWorkerState,
      });
    } else if (syncPlan.fetchTurnEvents && syncPlan.turnId && snap.swarm && state.selectedWorkerName) {
      await fetchLiveTurnEventsDelta(syncPlan.turnId, syncPlan.afterEventId, {
        isCatchUp: syncPlan.isCatchUp,
        expectedEpoch: ctx.epoch,
        expectedSessionEpoch: sessionEpoch,
        expectedSwarmId: snap.swarm.id,
        expectedWorkerName: state.selectedWorkerName,
        expectedWorkerState: syncPlan.nextWorkerState,
      });
    }
  } else if (detailVisible && syncPlan.nextWorkerState) {
    lastTrackedWorkerState = syncPlan.nextWorkerState;
  }

  if (surf === "global" && state.globalTab === "hr" && !state.modelsLoaded && !state.modelsLoading) {
    void loadBackendModels(false);
  }
  if (request !== dashboardRequest || !isSessionPollCurrent(sessionEpoch, ctx.epoch) || isWorkbenchHidden()) return;
  if (ctx.skipNoopRender && computeRenderDigest() === state.lastRenderDigest) return;
  if (paintedBeforeDetail && computeRenderDigest() === state.lastRenderDigest) return;
  render();
}

function makeWorkbenchCatchUpController(
  turnId: string,
  req: number,
  guard: { expectedEpoch: number; expectedSessionEpoch: number; expectedSwarmId: string; expectedWorkerName: string },
): TurnCatchUpController {
  return {
    getTurnEvents: () => state.turnEvents,
    setTurnEvents: (events) => {
      state.turnEvents = events;
    },
    getTurnEventsTurnId: () => turnEventsTurnId,
    setTurnEventsTurnId: (id) => {
      turnEventsTurnId = id;
    },
    getPendingCatchUp: () => pendingCatchUp,
    setPendingCatchUp: (next) => {
      pendingCatchUp = next;
    },
    isCurrent: () =>
      isSessionPollCurrent(guard.expectedSessionEpoch, guard.expectedEpoch) &&
      req === turnEventsRequest &&
      state.selectedSwarmId === guard.expectedSwarmId &&
      state.selectedWorkerName === guard.expectedWorkerName &&
      state.selectedTurnId === turnId &&
      turnFullLoadInFlightTurnId !== turnId,
    fetchTurnEvents,
    onTraceProgress: ({ turnId: targetTurnId, reachedEnd, windowed, cursorId }) => {
      const prev = state.tracePage?.turnId === targetTurnId ? state.tracePage : null;
      state.tracePage = {
        turnId: targetTurnId,
        loading: prev?.loading ?? false,
        reachedEnd,
        windowed: Boolean(prev?.windowed || windowed),
        cursorId,
      };
    },
  };
}

async function runBoundedTurnCatchUp(
  turnId: string,
  startAfterId: number,
  targetEventId: number | null,
  guard: { expectedEpoch: number; expectedSessionEpoch: number; expectedSwarmId: string; expectedWorkerName: string },
): Promise<void> {
  if (turnFullLoadInFlightTurnId === turnId) return;
  const req = ++turnEventsRequest;
  await executeBoundedTurnCatchUp(makeWorkbenchCatchUpController(turnId, req, guard), {
    turnId,
    startAfterId,
    targetEventId,
    maxBatches: MAX_CATCHUP_BATCHES,
    maxEvents: MAX_LIVE_TURN_EVENTS,
  });
}

async function fetchLiveTurnEventsDelta(
  turnId: string,
  afterEventId: number,
  opts: {
    isCatchUp: boolean;
    expectedEpoch: number;
    expectedSessionEpoch?: number;
    expectedSwarmId: string;
    expectedWorkerName: string;
    expectedWorkerState: WorkerState | null;
  },
): Promise<void> {
  if (turnFullLoadInFlightTurnId === turnId) return;
  const expectedSessionEpoch = opts.expectedSessionEpoch ?? workbenchEpoch;
  if (!opts.isCatchUp) {
    if (turnEventsTurnId !== turnId) return;
    const req = ++turnEventsRequest;
    const data = await fetchTurnEvents(turnId, afterEventId);
    if (
      !isSessionPollCurrent(expectedSessionEpoch, opts.expectedEpoch) ||
      req !== turnEventsRequest ||
      state.selectedSwarmId !== opts.expectedSwarmId ||
      state.selectedWorkerName !== opts.expectedWorkerName ||
      turnFullLoadInFlightTurnId === turnId ||
      turnEventsTurnId !== turnId
    ) {
      return;
    }
    if (state.selectedTurnId !== turnId && state.selectedTurnId !== null) return;
    if (state.selectedTurnId === null) state.selectedTurnId = turnId;
    const existingTail = state.turnEvents.at(-1)?.id ?? 0;
    const fresh = data.events.filter((ev) => ev.turn_id === turnId && ev.id > existingTail);
    const combined = fresh.length > 0 ? [...state.turnEvents, ...fresh] : state.turnEvents;
    if (fresh.length > 0) {
      state.turnEvents = combined.slice(-MAX_LIVE_TURN_EVENTS);
    }
    const prevTrace = state.tracePage?.turnId === turnId ? state.tracePage : null;
    state.tracePage = {
      turnId,
      loading: false,
      reachedEnd: data.events.length < DETAIL_EVENT_PAGE_SIZE,
      windowed: Boolean(prevTrace?.windowed || combined.length > MAX_LIVE_TURN_EVENTS),
      cursorId: Math.max(prevTrace?.cursorId ?? 0, state.turnEvents.at(-1)?.id ?? 0),
    };
    if (opts.expectedWorkerState) lastTrackedWorkerState = opts.expectedWorkerState;
    return;
  }

  const targetEventId = pendingCatchUp?.turnId === turnId ? pendingCatchUp.targetEventId : null;
  await runBoundedTurnCatchUp(turnId, afterEventId, targetEventId, {
    expectedEpoch: opts.expectedEpoch,
    expectedSessionEpoch,
    expectedSwarmId: opts.expectedSwarmId,
    expectedWorkerName: opts.expectedWorkerName,
  });
  if (
    isSessionPollCurrent(expectedSessionEpoch, opts.expectedEpoch) &&
    state.selectedSwarmId === opts.expectedSwarmId &&
    state.selectedWorkerName === opts.expectedWorkerName &&
    opts.expectedWorkerState
  ) {
    lastTrackedWorkerState = opts.expectedWorkerState;
  }
}

async function refreshWorkerDetail(
  swarmId: string,
  name: string,
  forceResetTurn = false,
  _explicitTrigger = false,
  syncMeta?: { detailKey?: string | null; expectedEpoch?: number; expectedSessionEpoch?: number },
): Promise<void> {
  const req = ++workerDetailRequest;
  const expectedEpoch = syncMeta?.expectedEpoch ?? pollScheduler.currentEpoch;
  const expectedSessionEpoch = syncMeta?.expectedSessionEpoch ?? workbenchEpoch;
  const prevState = lastTrackedWorkerState;
  const detail = await callBackendTool<WorkerDetailPayload>(
    "app_get_worker_detail",
    { swarm_id: swarmId, name },
    {
      method: "GET",
      url: `/api/worker?swarm_id=${encodeURIComponent(swarmId)}&name=${encodeURIComponent(name)}`,
    },
  );
  if (
    !isSessionPollCurrent(expectedSessionEpoch, expectedEpoch) ||
    req !== workerDetailRequest ||
    state.selectedSwarmId !== swarmId ||
    state.selectedWorkerName !== name
  ) {
    return;
  }
  const summaryWorker = state.snapshot?.workers.find((w) => w.name === name) ?? detail.worker;
  state.workerDetail = detail;
  lastSyncedDetailKey =
    syncMeta?.detailKey ?? (state.snapshot ? computeWorkerDetailKey(state.snapshot, summaryWorker) : null);
  lastTrackedWorkerState = summaryWorker.state;

  const shouldResetTurn =
    forceResetTurn ||
    !state.selectedTurnId ||
    !detail.turns.some((t) => t.id === state.selectedTurnId);
  if (shouldResetTurn) {
    state.selectedTurnId = detail.turns[0]?.id ?? null;
    if (pendingCatchUp && pendingCatchUp.turnId !== state.selectedTurnId) {
      pendingCatchUp = null;
    }
  }
  const selectedTurnId = state.selectedTurnId;
  if (selectedTurnId && turnFullLoadInFlightTurnId === selectedTurnId) {
    return;
  }

  if (!selectedTurnId) {
    await reconcilePostDetailTurnEvents(
      makeWorkbenchCatchUpController("", ++turnEventsRequest, {
        expectedEpoch,
        expectedSessionEpoch,
        expectedSwarmId: swarmId,
        expectedWorkerName: name,
      }),
      {
        worker: summaryWorker,
        detail,
        selectedTurnId: null,
        previousWorkerState: prevState,
        forceResetTurn: true,
        maxBatches: MAX_CATCHUP_BATCHES,
        maxEvents: MAX_LIVE_TURN_EVENTS,
      },
    );
    return;
  }

  const eventsReq = ++turnEventsRequest;
  await reconcilePostDetailTurnEvents(
    makeWorkbenchCatchUpController(selectedTurnId, eventsReq, {
      expectedEpoch,
      expectedSessionEpoch,
      expectedSwarmId: swarmId,
      expectedWorkerName: name,
    }),
    {
      worker: summaryWorker,
      detail,
      selectedTurnId,
      previousWorkerState: prevState,
      forceResetTurn: shouldResetTurn,
      maxBatches: MAX_CATCHUP_BATCHES,
      maxEvents: MAX_LIVE_TURN_EVENTS,
    },
  );
  ensureWorkbenchPollArmed();
}

function fetchTurnEvents(turnId: string, after: number): Promise<{ turn: TurnRecord | null; events: WorkerEvent[] }> {
  return callBackendTool(
    "app_get_turn_events",
    { turn_id: turnId, after_event_id: after },
    {
      method: "GET",
      url: `/api/turn-events?turn_id=${encodeURIComponent(turnId)}&after_event_id=${after}`,
    },
  );
}

async function refreshTurnEvents(
  turnId: string,
  incremental: boolean,
  recoveryOpts?: {
    expectedEpoch: number;
    expectedSessionEpoch?: number;
    expectedSwarmId: string;
    expectedWorkerName: string;
    expectedWorkerState: WorkerState | null;
  },
): Promise<void> {
  const req = ++turnEventsRequest;
  const expectedEpoch = recoveryOpts?.expectedEpoch ?? pollScheduler.currentEpoch;
  const expectedSessionEpoch = recoveryOpts?.expectedSessionEpoch ?? workbenchEpoch;
  const expectedSwarm = recoveryOpts?.expectedSwarmId ?? state.selectedSwarmId;
  const expectedWorker = recoveryOpts?.expectedWorkerName ?? state.selectedWorkerName;
  if (!incremental) {
    turnFullLoadInFlightTurnId = turnId;
  }
  const after = incremental && turnEventsTurnId === turnId ? state.turnEvents.at(-1)?.id ?? 0 : 0;
  let loadedCount = 0;
  let loadedTailId = 0;
  let completedFullLoad = false;
  try {
    const data = await fetchTurnEvents(turnId, after);
    if (
      !isSessionPollCurrent(expectedSessionEpoch, expectedEpoch) ||
      req !== turnEventsRequest ||
      state.selectedSwarmId !== expectedSwarm ||
      state.selectedWorkerName !== expectedWorker ||
      state.selectedTurnId !== turnId
    ) {
      return;
    }
    const turnOnly = data.events.filter((ev) => ev.turn_id === turnId);
    if (incremental && after > 0 && turnEventsTurnId === turnId) {
      const existingTail = state.turnEvents.at(-1)?.id ?? 0;
      const fresh = turnOnly.filter((ev) => ev.id > existingTail);
      const combined = fresh.length > 0 ? [...state.turnEvents, ...fresh] : state.turnEvents;
      if (fresh.length > 0) {
        state.turnEvents = combined.slice(-MAX_LIVE_TURN_EVENTS);
      }
      const prevTrace = state.tracePage?.turnId === turnId ? state.tracePage : null;
      state.tracePage = {
        turnId,
        loading: false,
        reachedEnd: data.events.length < DETAIL_EVENT_PAGE_SIZE,
        windowed: Boolean(prevTrace?.windowed || combined.length > MAX_LIVE_TURN_EVENTS),
        cursorId: Math.max(prevTrace?.cursorId ?? 0, state.turnEvents.at(-1)?.id ?? 0),
      };
    } else {
      state.turnEvents = turnOnly.slice(-MAX_LIVE_TURN_EVENTS);
      turnEventsTurnId = turnId;
      loadedCount = turnOnly.length;
      loadedTailId = state.turnEvents.at(-1)?.id ?? 0;
      completedFullLoad = true;
      state.tracePage = {
        turnId,
        loading: false,
        reachedEnd: data.events.length < DETAIL_EVENT_PAGE_SIZE,
        windowed: turnOnly.length > MAX_LIVE_TURN_EVENTS,
        cursorId: loadedTailId,
      };
      if (recoveryOpts?.expectedWorkerState) {
        lastTrackedWorkerState = recoveryOpts.expectedWorkerState;
      }
    }
  } finally {
    if (!incremental && req === turnEventsRequest && turnFullLoadInFlightTurnId === turnId) {
      turnFullLoadInFlightTurnId = null;
    }
    if (!incremental && state.tracePage?.turnId === turnId && state.tracePage.loading) {
      state.tracePage = { ...state.tracePage, loading: false };
    }
  }

  if (completedFullLoad && expectedSwarm && expectedWorker) {
    const summaryWorker =
      state.snapshot?.workers.find((w) => w.name === expectedWorker) ??
      (state.workerDetail?.worker.name === expectedWorker ? state.workerDetail.worker : null);
    const workerDetail =
      state.workerDetail?.worker.name === expectedWorker ? state.workerDetail : null;
    const gap = planPostFullLoadCatchUp({
      worker: summaryWorker,
      detail: workerDetail,
      turnId,
      loadedEventsCount: loadedCount,
      loadedTailId,
    });
    if (gap.catchUpAfterId !== null) {
      await runBoundedTurnCatchUp(turnId, gap.catchUpAfterId, gap.targetEventId, {
        expectedEpoch,
        expectedSessionEpoch,
        expectedSwarmId: expectedSwarm,
        expectedWorkerName: expectedWorker,
      });
    }
  }
}

async function loadTraceEvents(turnId: string): Promise<void> {
  const detail = state.workerDetail;
  const turn = detail?.turns.find((row) => row.id === turnId);
  if (!detail || !turn || detail.worker.name !== state.selectedWorkerName) return;
  if (turnFullLoadInFlightTurnId === turnId) return;
  state.selectedTurnId = turnId;
  const req = ++turnEventsRequest;
  const expectedSwarm = state.selectedSwarmId;
  const expectedEpoch = pollScheduler.currentEpoch;
  const expectedSessionEpoch = workbenchEpoch;
  const seeded =
    detail.events_by_turn?.[turnId] ??
    (detail.turns[0]?.id === turnId ? detail.latest_turn_events : []);
  await executeTraceEventsNextPage(
    {
      getTurnEvents: () => state.turnEvents,
      setTurnEvents: (events) => {
        state.turnEvents = events;
      },
      getTurnEventsTurnId: () => turnEventsTurnId,
      setTurnEventsTurnId: (id) => {
        turnEventsTurnId = id;
      },
      getTracePage: () => state.tracePage,
      setTracePage: (next) => {
        state.tracePage = next;
      },
      isCurrent: (page) =>
        isSessionPollCurrent(expectedSessionEpoch, expectedEpoch) &&
        req === turnEventsRequest &&
        state.selectedSwarmId === expectedSwarm &&
        state.selectedWorkerName === detail.worker.name &&
        state.selectedTurnId === turnId &&
        state.tracePage === page &&
        turnFullLoadInFlightTurnId !== turnId,
      fetchTurnEvents,
      onRender: render,
      onError: (msg) => showToast(msg),
    },
    { turnId, initialEvents: seeded },
  );
}

async function loadChatEvents(turnId: string): Promise<void> {
  const detail = state.workerDetail;
  const turn = detail?.turns.find((row) => row.id === turnId);
  if (!detail || !turn || detail.worker.name !== state.selectedWorkerName) return;
  const existingPage = state.chatEventPages.get(turnId);
  const initialEvents = existingPage ? existingPage.events : getChatEventsForTurn(state, detail, turn);
  const expectedSwarm = state.selectedSwarmId;
  const expectedEpoch = pollScheduler.currentEpoch;
  const expectedSessionEpoch = workbenchEpoch;
  await executeChatEventsLoad(
    {
      pages: state.chatEventPages,
      cursors: chatEventCursors,
      isCurrent: (page) =>
        isSessionPollCurrent(expectedSessionEpoch, expectedEpoch) &&
        state.selectedSwarmId === expectedSwarm &&
        state.chatEventPages.get(turnId) === page &&
        state.selectedWorkerName === detail.worker.name,
      fetchTurnEvents,
      onRender: render,
      onError: (msg) => showToast(msg),
    },
    turnId,
    initialEvents,
    { ...DEFAULT_CHAT_CACHE_LIMITS, pageSize: CHAT_EVENT_PAGE_SIZE },
  );
}

function getSavedBackendConfig(snap: DashboardSnapshot, id: RealBackendId): BackendConfigEntry {
  const fromSnap = snap.backend_configs?.[id];
  if (fromSnap) return fromSnap;
  const eff = snap.effective_defaults?.[id];
  return {
    enabled: true,
    ...(eff?.model ? { defaultModel: eff.model } : {}),
    ...(eff?.effort ? { defaultEffort: eff.effort } : {}),
  };
}

function getEffectiveDraft(snap: DashboardSnapshot, id: RealBackendId): BackendDraftState {
  const draft = state.configDrafts.get(id);
  if (draft) return draft;
  const saved = getSavedBackendConfig(snap, id);
  const models = state.backendModels[id] ?? [];
  const savedModel = saved.defaultModel ?? "";
  const inModels = !savedModel || models.some((m) => m.id === savedModel);
  return {
    enabled: saved.enabled,
    defaultModel: savedModel,
    defaultEffort: saved.defaultEffort ?? "",
    customMode: Boolean(savedModel && !inModels && state.modelsLoaded),
  };
}

function isBackendDraftDirty(snap: DashboardSnapshot, id: RealBackendId): boolean {
  const draft = state.configDrafts.get(id);
  if (!draft) return false;
  const saved = getSavedBackendConfig(snap, id);
  return (
    draft.enabled !== saved.enabled ||
    draft.defaultModel.trim() !== (saved.defaultModel ?? "") ||
    draft.defaultEffort.trim() !== (saved.defaultEffort ?? "")
  );
}

async function loadBackendModels(forceRefresh = false): Promise<void> {
  if (state.modelsLoading) return;
  state.modelsLoading = true;
  render();
  try {
    const res = await callBackendTool<{
      models: Partial<Record<RealBackendId, BackendModelOption[]>>;
    }>(
      "app_list_backend_models",
      { refresh: forceRefresh },
      { method: "GET", url: forceRefresh ? "/api/backend-models?refresh=1" : "/api/backend-models" },
    );
    state.backendModels = res.models ?? {};
    state.modelsLoaded = true;
  } catch (err) {
    showToast(`获取模型列表失败: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    state.modelsLoading = false;
    render();
  }
}

async function saveBackendUpdates(
  updates: Array<{
    backend: RealBackendId;
    enabled?: boolean;
    defaultModel?: string | null;
    defaultEffort?: string | null;
  }>,
  toastMsg: string,
): Promise<void> {
  if (state.historyBrowsingMode) {
    showToast("只读历史回看模式不可修改全局配置");
    return;
  }
  if (updates.length === 0) return;
  const surf = currentSurface();
  try {
    const res = await callBackendTool<{
      backend_configs: Partial<Record<RealBackendId, BackendConfigEntry>>;
      snapshot?: DashboardSnapshot;
    }>(
      "app_update_backend_config",
      {
        ...(state.selectedSwarmId ? { swarm_id: state.selectedSwarmId } : {}),
        surface: surf,
        updates,
      },
      { method: "POST", url: "/api/backend-config" },
    );

    if (res.snapshot) {
      state.snapshot = mergeNativeWindow(res.snapshot, state.snapshot ?? undefined);
    } else if (state.snapshot && res.backend_configs) {
      state.snapshot.backend_configs = res.backend_configs;
    }

    for (const u of updates) {
      const curDraft = state.configDrafts.get(u.backend);
      const savedCfg =
        res.backend_configs?.[u.backend] ??
        (state.snapshot ? getSavedBackendConfig(state.snapshot, u.backend) : undefined);
      if (curDraft && savedCfg) {
        const reconciled = reconcileDraftAfterSave(curDraft, savedCfg, {
          enabled: u.enabled,
          defaultModel: u.defaultModel,
          defaultEffort: u.defaultEffort,
        });
        if (reconciled) {
          state.configDrafts.set(u.backend, reconciled);
        } else {
          state.configDrafts.delete(u.backend);
        }
      } else {
        state.configDrafts.delete(u.backend);
      }
    }

    showToast(toastMsg);
  } catch (err) {
    showToast(`保存失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function savePolicyUpdate(params: {
  scope: "global_ui" | "project" | "session";
  patch?: DispatchPolicyLayerConfig | null;
  reset?: boolean;
  toastMsg: string;
}): Promise<void> {
  if (state.historyBrowsingMode) {
    showToast("只读历史回看模式不可修改权重策略");
    return;
  }
  const snap = state.snapshot;
  const surf = currentSurface();
  state.savingPolicy = true;
  render();
  try {
    const res = await callBackendTool<{
      dispatch_policy: ResolvedDispatchPolicy;
      snapshot?: DashboardSnapshot;
    }>(
      "app_update_dispatch_policy",
      {
        scope: params.scope,
        ...(snap?.swarm?.id ? { swarm_id: snap.swarm.id } : {}),
        ...(snap?.swarm?.repo_root || state.repoRoot ? { repo_root: snap?.swarm?.repo_root ?? state.repoRoot } : {}),
        surface: surf,
        ...(params.patch !== undefined ? { patch: params.patch } : {}),
        ...(params.reset ? { reset: true } : {}),
      },
      { method: "POST", url: "/api/policy" },
    );
    if (res.snapshot) {
      state.snapshot = mergeNativeWindow(res.snapshot, state.snapshot ?? undefined);
    } else if (state.snapshot && res.dispatch_policy) {
      state.snapshot.dispatch_policy = res.dispatch_policy;
    }
    showToast(params.toastMsg);
  } catch (err) {
    showToast(`策略保存失败: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    state.savingPolicy = false;
    render();
  }
}

async function runWorkerAction(payload: Record<string, unknown>): Promise<boolean> {
  if (state.actionInFlight) return false;
  if (payload.action !== "refresh_backends" && isReadOnly()) {
    showToast(t("readonly"));
    return false;
  }
  state.actionInFlight = true;
  try {
    const result = await callBackendTool<{ ok?: boolean; cancelled?: boolean; message?: string }>("app_worker_action", payload, {
      method: "POST", url: "/api/worker-action",
    });
    if (result.ok === false) {
      await refreshDashboard();
      showToast(result.message || "Merge failed");
      return false;
    }
    showToast(result.cancelled === false ? tr("没有正在执行的轮次", "No running turn") : t("actionComplete"));
    await refreshDashboard();
    return true;
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
    return false;
  } finally {
    state.actionInFlight = false;
    render();
  }
}

type FinishDiscardRequest = NonNullable<FinishSwarmOptions["discardUnmerged"]>;

async function runSwarmAction(
  action: "finish" | "gc",
  opts: { discard?: FinishDiscardRequest; summary?: string; skipGc?: boolean } = {},
): Promise<void> {
  const swarmId = state.snapshot?.swarm?.id;
  if (!swarmId || state.actionInFlight) return;
  if (isReadOnly() && !(action === "gc" && state.snapshot && canRetryClosedWaveGc(state.snapshot, canManageCurrentTeam(state.snapshot)))) {
    showToast(t("readonly"));
    return;
  }
  state.actionInFlight = true;
  const request = buildLifecycleActionRequest(action, swarmId, opts);
  try {
    const result = await callBackendTool<{
      ok?: boolean;
      finish_blocked?: FinishBlockItem[];
      status?: string;
      gc_status?: string;
      error?: string;
      message?: string;
    }>(request.tool, request.args, request.http);
    if (Array.isArray(result?.finish_blocked) && result.finish_blocked.length > 0) {
      state.finishBlockedItems = result.finish_blocked;
      showToast(getLanguage() === "en"
        ? "Close blocked by unmerged worktrees"
        : "关停被阻断，请先处理未合入工作区");
      return;
    }
    if (result?.ok === false) {
      throw new Error(result.message || result.error || "Action failed");
    }
    state.finishBlockedItems = [];
    state.finishDiscardMode = false;
    showToast((result?.gc_status ?? result?.status) === "pending_manual"
      ? (getLanguage() === "en" ? "Some workspaces were retained. Check blockers before retrying cleanup." : "部分工位已保留，请核对原因后重试安全清理。")
      : t("actionComplete"));
    await refreshDashboard();
  } catch (err) {
    const blocked = parseFinishBlockedError(err);
    state.finishBlockedItems = blocked;
    if (!blocked.length) state.finishDiscardMode = false;
    showToast(blocked.length
      ? (getLanguage() === "en"
        ? "Close blocked by unmerged worktrees"
        : "关停被阻断，请先处理未合入工作区")
      : err instanceof Error ? err.message : String(err));
  } finally {
    state.actionInFlight = false;
    render();
  }
}

/** Single-seat retire/discard via the shared app_worker_action contract (confirm before discard). */
async function runSeatLifecycleAction(action: "retire" | "discard", name: string): Promise<void> {
  const snap = state.snapshot;
  const swarmId = snap?.swarm?.id;
  const worker = snap?.workers.find((candidate) => candidate.name === name);
  if (!swarmId || !worker || state.actionInFlight) return;
  if (isReadOnly()) {
    showToast(t("readonly"));
    return;
  }
  const zh = getLanguage() !== "en";
  let reason = "";
  let expectedSha: string | null = null;
  if (action === "retire") {
    if (!window.confirm(zh
      ? `确认退役 @${name}？该席位将不再参与后续调度。`
      : `Retire @${name}? This seat will no longer be scheduled.`)) return;
    reason = zh ? "工作台手动退役" : "Retired from workbench";
  } else {
    const input = window.prompt(zh
      ? `废弃 @${name} 的未合入交付，请填写原因：`
      : `Discard @${name}'s unmerged deliverable. Reason:`, "");
    reason = input?.trim() ?? "";
    if (!reason) return;
    expectedSha = snap?.deliverables?.[name]?.head_sha ?? null;
    if (!window.confirm(zh
      ? `确认废弃 @${name} 的交付（${expectedSha ? expectedSha.slice(0, 10) : "无 SHA"}）？此操作不可恢复。`
      : `Discard @${name}'s deliverable at ${expectedSha ? expectedSha.slice(0, 10) : "no SHA"}? This cannot be undone.`)) return;
  }
  state.actionInFlight = true;
  const request = buildLifecycleActionRequest(action, swarmId, { name, reason, expectedSha });
  try {
    const result = await callBackendTool<{ ok?: boolean; error?: string; message?: string }>(
      request.tool, request.args, request.http,
    );
    if (result?.ok === false) throw new Error(result.message || result.error || "Action failed");
    showToast(t("actionComplete"));
    await refreshDashboard();
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    state.actionInFlight = false;
    render();
  }
}

async function openCandidates(name: string, intent: "switch" | "review"): Promise<void> {
  const snap = state.snapshot;
  const worker = snap?.workers.find((w) => w.name === name);
  if (!worker || !snap?.swarm || (intent === "switch" && isReadOnly())) return;
  const swarmId = snap.swarm.id;
  state.switchTargetWorker = name;
  state.candidateIntent = intent;
  state.candidates = [];
  state.candidateBackend = null;
  state.candidateError = null;
  state.candidatesLoading = true;
  const token = ++candidateRequest;
  render();
  const args = {
    swarm_id: swarmId,
    capability: intent === "review" ? "verifier" : worker.capability,
    role: intent === "review" ? "verifier" : worker.role,
    ...(intent === "switch" && worker.identity_id ? { identity_id: worker.identity_id } : {}),
    ...(intent === "review" ? { review_of: worker.name } : worker.review_of ? { review_of: worker.review_of } : {}),
  };
  try {
    const result = await callBackendTool<{ candidates: CandidateEvaluation[] }>("app_evaluate_candidates", args, {
      method: "GET", url: `/api/candidates?${new URLSearchParams(args)}`,
    });
    if (token !== candidateRequest) return;
    state.candidates = result.candidates;
    state.candidateBackend = result.candidates.find((c) => c.recommended && c.eligible)?.backend
      ?? result.candidates.find((c) => c.eligible)?.backend ?? null;
  } catch (err) {
    if (token === candidateRequest) state.candidateError = err instanceof Error ? err.message : String(err);
  } finally {
    if (token === candidateRequest) {
      state.candidatesLoading = false;
      render();
    }
  }
}

function resetWorkerSelection(): void {
  // Navigation precedes the new snapshot. Release the old action's poll lock
  // now; same-wave MCP refreshes only invalidate polls, not the selection.
  workbenchSelectionEpoch += 1;
  resetNativeDetail();
  state.developmentPlanBusy = false;
  stopGraphReplay(true);
  stopTimelineReplay();
  state.timeline = { filter: "all", actor: null, milestones: false, replayCount: null, playing: false, highlightedId: null };
  hoveredGraphTarget = null;
  state.selectedGraphNodeId = state.selectedGraphEdgeId = null;
  state.graphFitMode = true;
  state.graphZoom = 1;
  state.flowSection = "graph";
  selectActiveWorker(null, { openDetail: false });
  state.studioPeekWorker = null;
  state.boardChannelFilter = "main";
  state.boardTagFilter = "all";
  state.boardSenderFilter = null;
  state.boardSearchQuery = "";
  state.expandedBoardSeqs.clear();
  state.highlightedSeq = null;
  state.boardLocatedSeq = null;
  state.blackboardOpen = false;
  state.blackboardSection = "all";
  state.teamDockOpen = false;
  state.switchTargetWorker = null;
  candidateRequest += 1;
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showToast(t("copied"));
  } catch {
    window.prompt(t("copyManually"), text);
  }
}

async function openFileInHost(absPath: string): Promise<void> {
  if (!isMcpMode || !mcpApp) {
    showToast(`文件路径: ${absPath}`);
    return;
  }
  try {
    const uri = absPath.startsWith("file://") ? absPath : `file://${encodeURI(absPath)}`;
    const res = (await mcpApp.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      } as never,
      TOGGLE_AUX_PANE_RESULT_SCHEMA,
    )) as { isError?: boolean } | undefined;
    if (res?.isError) {
      showToast(`无法在侧栏打开文件: ${absPath}`);
    }
  } catch (err) {
    console.error("[poly-swarm ui] openFileInHost failed:", err);
    showToast(`侧栏打开失败 (${err instanceof Error ? err.message : absPath})`);
  }
}

function firstDispatchPreviewPrompt(): string {
  return tr("用 @Poly Swarm 只预览当前代码仓库的自动分配：如果要修一个小问题，能否配齐独立作者和跨厂商只读审校员？说明下一步，不要启动成员。",
    "Use @Poly Swarm to preview automatic assignment for the current repository. For a small fix, can you pair an isolated writer with a read-only reviewer from another vendor? Explain the next step without starting any workers.");
}

function renderSessionEmptyCard(snap: DashboardSnapshot): string {
  const teams = snap.teams ?? [];
  return `<div class="tab-scroll-pane"><section class="panel-card session-empty">
    <h2>${tr("先预览一次任务分配", "Preview your first assignment")}</h2>
    <p class="muted">${tr("把下面的指令粘贴到已启用 Poly Swarm 的主聊天。预览会检查能否配齐作者和独立审校员，不启动成员。", "Paste this request into a chat with Poly Swarm enabled. Preview checks whether a writer and an independent reviewer can be paired without starting workers.")}</p>
    <blockquote class="first-dispatch-prompt">${esc(firstDispatchPreviewPrompt())}</blockquote>
    <button ${buttonAttrs("copy-first-dispatch-preview", "btn btn-primary")}>${tr("复制预览指令", "Copy preview request")}</button>
    <div class="pill-row">
      <button ${buttonAttrs("go-global-hr", "btn")}>${esc(t("viewGlobalHr"))}</button>
      <button ${buttonAttrs("toggle-team-drawer", "btn")}>${esc(t("attachTeam"))}</button>
    </div>
    ${teams.length ? `<div class="project-history-grid">${renderTeamCards(teams.slice(0, 3), { busy: teamBusy, currentTeam: state.selectedTeamId, density: "rail", intent: "browse" })}</div>` : ""}
    <details><summary>${esc(t("historyProjects"))} (${esc(snap.swarms.length)})</summary>
      <div class="history-list">${snap.swarms.map((group) => `<button ${buttonAttrs("open-history-swarm", "history-item-btn")} data-swarm-id="${esc(group.id)}">${esc(group.title)} <span class="badge">${esc(group.status)}</span></button>`).join("") || esc(t("noRecords"))}</div>
    </details>
  </section></div>`;
}

let deliverableWorkflowEditGeneration = 0;
let deliverableWorkflowRequestGeneration = 0;
let deliverableWorkflowLastRefreshAt = 0;
let deliverableWorkflowRefreshInFlight = false;
const deliverableWorkflowStartRequests = new Map<string, string>();

function deliverableStartRequestId(swarmId: string, revision: number, fresh = false): string {
  const key = "poly-swarm:deliverable-start:" + swarmId + ":" + revision;
  if (fresh) {
    try { sessionStorage.removeItem(key); } catch { /* private host may disable storage */ }
    deliverableWorkflowStartRequests.delete(key);
  }
  let id: string | null = null;
  try { id = sessionStorage.getItem(key); } catch { /* fall back to this window's memory */ }
  id ??= deliverableWorkflowStartRequests.get(key) ?? crypto.randomUUID();
  deliverableWorkflowStartRequests.set(key, id);
  try { sessionStorage.setItem(key, id); } catch { /* retain the request ID in memory */ }
  return id;
}

function mutateDeliverableDraft(mutator: (draft: DeliverableWorkflowConfig) => void): void {
  const data = state.deliverableWorkflow;
  if (!data || isReadOnly() || state.historyBrowsingMode) return;
  const draft = structuredClone(data.draft);
  mutator(draft);
  state.deliverableWorkflow = { ...data, draft };
  state.deliverableWorkflowDirty = true;
  deliverableWorkflowEditGeneration += 1;
}

function updateDeliverableDraftInput(target: HTMLElement): boolean {
  const value = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement
    ? target.value
    : null;
  if (value === null) return false;
  const node = target as HTMLInputElement;
  if (node.dataset.evidenceStep && node.dataset.evidenceField) {
    const step = node.dataset.evidenceStep, field = node.dataset.evidenceField;
    if (isReadOnly() || state.historyBrowsingMode || state.deliverableWorkflowBusy ||
        !state.deliverableWorkflow?.draft.steps.some(s => s.id === step && s.enabled) ||
        !["files","personalSearch","literal","repo","commit","path","firstLine","text"].includes(field)) return false;
    state.stepMaterialDrafts[step] = {...state.stepMaterialDrafts[step], [field]:field === "personalSearch" ? node.checked : value};
    return false;
  }
  if (node.dataset.dwfField) {
    const key = node.dataset.dwfField;
    if (key === "title" || key === "objective" || key === "audience") {
      mutateDeliverableDraft((draft) => { draft[key] = value; });
      return true;
    }
  }
  if (node.dataset.dwfMaterialLabel !== undefined || node.dataset.dwfMaterialContent !== undefined) {
    const index = Number(node.dataset.dwfMaterialLabel ?? node.dataset.dwfMaterialContent);
    if (!Number.isInteger(index)) return false;
    mutateDeliverableDraft((draft) => {
      if (!draft.materials[index]) draft.materials[index] = { label: "", content: "" };
      if (node.dataset.dwfMaterialLabel !== undefined) draft.materials[index]!.label = value;
      else draft.materials[index]!.content = value;
    });
    return true;
  }
  if (node.matches("[data-dwf-acceptance]")) {
    mutateDeliverableDraft((draft) => { draft.acceptance = value.split("\\n").map((line) => line.trim()).filter(Boolean); });
    return true;
  }
  if (node.dataset.dwfStepAcceptance) {
    mutateDeliverableDraft((draft) => {
      const step = draft.steps.find((entry) => entry.id === node.dataset.dwfStepAcceptance);
      if (step) step.acceptance = value.split("\\n").map((line) => line.trim()).filter(Boolean);
    });
    return true;
  }
  if (node.dataset.dwfStepEnabled) {
    mutateDeliverableDraft((draft) => {
      const step = draft.steps.find((entry) => entry.id === node.dataset.dwfStepEnabled);
      if (step) step.enabled = node.checked;
    });
    return true;
  }
  if (node.dataset.dwfStepStaff) {
    mutateDeliverableDraft((draft) => {
      const step = draft.steps.find((entry) => entry.id === node.dataset.dwfStepStaff);
      if (step && step.staff_id !== (value || null)) {
        step.staff_id = value || null;
        if (state.stepMaterialDrafts[step.id]) {
          delete state.stepMaterialDrafts[step.id];
          state.deliverableWorkflowError = tr("负责人已更换，请为新席位重新选择私有材料。", "The assignee changed. Select private materials for the new assignee.");
        }
      }
    });
    return true;
  }
  if (node.dataset.dwfRunAssignee) {
    state.deliverableWorkflowAssignees = { ...state.deliverableWorkflowAssignees, [node.dataset.dwfRunAssignee]: value };
    return true;
  }
  if (node.matches("[data-dwf-return-reason]")) {
    state.deliverableWorkflowReturnReason = value;
    return false;
  }
  return false;
}

async function callDeliverableWorkflow(
  op: "get" | "save_draft" | "start" | "reassign" | "return",
  extra: Record<string, unknown> = {},
): Promise<DeliverableWorkflowData> {
  const snap = state.snapshot;
  const swarmId = snap?.swarm?.id;
  if (!swarmId) throw new Error(tr("请先打开一个任务。", "Open a task first."));
  const conversationId = snap.active_conversation_id || state.conversationId || undefined;
  const payload: Record<string, unknown> = {
    op, swarm_id: swarmId, ...(conversationId ? { conversation_id: conversationId } : {}), ...extra,
  };
  return callBackendTool<DeliverableWorkflowData>(
    "poly_deliverable_workflow",
    payload,
    { method: "POST", url: "/api/deliverable-workflow" },
  );
}

async function loadDeliverableWorkflow(): Promise<void> {
  const swarmId = state.snapshot?.swarm?.id;
  if (!swarmId || state.deliverableWorkflowLoading) return;
  state.deliverableWorkflowLoading = true;
  const requestGeneration = deliverableWorkflowRequestGeneration;
  state.deliverableWorkflowError = null;
  render();
  try {
    const data = await callDeliverableWorkflow("get");
    if (state.snapshot?.swarm?.id !== swarmId || requestGeneration !== deliverableWorkflowRequestGeneration) return;
    if (!state.deliverableWorkflowDirty) {
      if (state.deliverableWorkflow && (state.deliverableWorkflow.revision !== data.revision ||
        state.deliverableWorkflow.draft.template_id !== data.draft.template_id)) state.stepMaterialDrafts = {};
      state.deliverableWorkflow = data;
    }
    else if (state.deliverableWorkflow) {
      state.deliverableWorkflow = { ...state.deliverableWorkflow, templates: data.templates, run: data.run, seats: data.seats };
    }
  } catch (err) {
    if (state.snapshot?.swarm?.id === swarmId) state.deliverableWorkflowError = err instanceof Error ? err.message : String(err);
  } finally {
    if (state.snapshot?.swarm?.id === swarmId) {
      state.deliverableWorkflowLoading = false;
      render();
    }
  }
}

function developmentPlanContextKey(conversationId: string, swarmId: string | null | undefined): string {
  return `${conversationId}:${swarmId ?? "no-swarm"}`;
}

function developmentPlanConversationId(): string | null {
  const snap = state.snapshot;
  return snap?.active_conversation_id || state.conversationId ||
    (!isMcpMode && !isReadOnly() ? snap?.development_conversation_id : null) || null;
}

function developmentPlanInitialDraft(): DevelopmentPlanDraft {
  const snap = state.snapshot;
  const route = state.deliverableWorkflow?.route;
  const goal = snap?.plan?.goal.line?.trim() || route?.reason || route?.deliverable || "";
  const acceptance = route?.deliverable?.trim()
    ? [route.deliverable.trim()]
    : [tr("完成隔离实现、测试与独立审校。", "Complete isolated implementation, tests, and independent review.")];
  return newDevelopmentPlan(
    snap?.swarm?.title?.trim() || tr("本次研发需求", "Software request"),
    goal,
    acceptance,
  );
}

async function callDevelopmentPlan(
  op: "suggest" | "preview" | "start" | "status" | "advance" | "verify" | "confirm",
  extra: Record<string, unknown> = {},
): Promise<DevelopmentPlanReceipt> {
  const snap = state.snapshot;
  const conversationId = developmentPlanConversationId();
  if (!snap || !conversationId) throw new Error(tr("找不到当前会话，无法读取研发分工。", "The current conversation is unavailable."));
  const swarmId = state.developmentPlanReceipt?.swarm_id || snap.swarm?.id;
  const payload: Record<string, unknown> = {
    op,
    conversation_id: conversationId,
    ...(swarmId ? { swarm_id: swarmId } : {}),
    ...(["advance", "verify", "confirm"].includes(op) && state.developmentPlanReceipt?.run_id ? { run_id: state.developmentPlanReceipt.run_id } : {}),
    ...extra,
  };
  return callBackendTool<DevelopmentPlanReceipt>(
    "app_development_plan",
    op === "verify" || op === "confirm" || extra.inspected_trigger != null ? { ...payload, action_token: snap.ui_action_token } : payload,
    { method: "POST", url: "/api/development-plan", body: payload },
  );
}

async function loadDevelopmentPlanStatus(initializeDraft = false, force = false): Promise<void> {
  const conversationId = developmentPlanConversationId();
  const snap = state.snapshot;
  if (!conversationId || !snap) return;
  const key = developmentPlanContextKey(conversationId, snap.swarm?.id);
  if (initializeDraft && !state.developmentPlanDraft && !state.developmentPlanReceipt) {
    state.developmentPlanDraft = developmentPlanInitialDraft();
    state.developmentPlanDirty = false;
    state.developmentPlanRequestId = crypto.randomUUID();
    state.developmentPlanPreviewId = null;
  }
  if (state.developmentPlanLoading || state.developmentPlanBusy) return;
  if (!force && state.developmentPlanLoadedFor === key) {
    return;
  }
  state.developmentPlanLoading = true;
  state.developmentPlanError = null;
  render();
  try {
    const receipt = await callDevelopmentPlan("status");
    if (developmentPlanConversationId() !== conversationId || state.snapshot?.swarm?.id !== snap.swarm?.id) return;
    state.developmentPlanLoadedFor = key;
    if (receipt.candidate_sha !== state.developmentPlanReceipt?.candidate_sha) state.developmentPlanEvidence = "";
    state.developmentPlanReceipt = receipt.state === "idle" ? null : receipt;
    if (receipt.run_id) {
      state.developmentPlanMode = "multi";
      state.developmentPlanDraft = null;
      state.developmentPlanDirty = false;
      state.developmentPlanPreviewId = null;
    }
  } catch (err) {
    if (developmentPlanConversationId() === conversationId && state.snapshot?.swarm?.id === snap.swarm?.id) {
      state.developmentPlanError = err instanceof Error ? err.message : String(err);
    }
  } finally {
    if (developmentPlanConversationId() === conversationId && state.snapshot?.swarm?.id === snap.swarm?.id) {
      state.developmentPlanLoading = false;
      render();
    }
  }
}

function developmentPlanPayload(draft: DevelopmentPlanDraft): Record<string, unknown> {
  return {
    title: draft.title.trim(),
    goal: draft.goal.trim(),
    acceptance: draft.acceptance.map((item) => item.trim()).filter(Boolean),
    tasks: draft.tasks.map((task) => ({
      id: task.id,
      title: task.title.trim(),
      objective: task.objective.trim(),
      paths: task.paths.map((item) => item.trim()).filter(Boolean),
      depends_on: [...task.depends_on],
      ...(task.author_staff_id ? { author_staff_id: task.author_staff_id } : {}),
      ...(developmentPlanSeatInputs(`task:${task.id}`,task.materials,task.inputs_json)
        ? { inputs: developmentPlanSeatInputs(`task:${task.id}`,task.materials,task.inputs_json) } : {}),
      reviews: task.reviews.map((review) => ({
        id: review.id,
        ...(review.staff_id ? { staff_id: review.staff_id } : {}),
        ...(review.scope.trim() ? { scope: review.scope.trim() } : {}),
        required: review.required,
        ...(developmentPlanSeatInputs(`review:${review.id}`,review.materials,review.inputs_json)
          ? { inputs: developmentPlanSeatInputs(`review:${review.id}`,review.materials,review.inputs_json) } : {}),
      })),
    })),
    integration_reviews: draft.integration_reviews.map((review) => ({
      id: review.id,
      ...(review.staff_id ? { staff_id: review.staff_id } : {}),
      ...(review.scope.trim() ? { scope: review.scope.trim() } : {}),
      required: review.required,
      ...(developmentPlanSeatInputs(`review:${review.id}`,review.materials,review.inputs_json)
        ? { inputs: developmentPlanSeatInputs(`review:${review.id}`,review.materials,review.inputs_json) } : {}),
    })),
  };
}

function updateDevelopmentPlanDraftInput(input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): void {
  if (input.dataset.devPlanReplacementReview) return;
  const draft = state.developmentPlanDraft;
  if (!draft || isReadOnly() || state.historyBrowsingMode || state.developmentPlanBusy || !input.dataset.devPlanField) return;
  const next = structuredClone(draft);
  const field = input.dataset.devPlanField;
  const value = input instanceof HTMLSelectElement && input.multiple
    ? Array.from(input.selectedOptions).map((option) => option.value)
    : input instanceof HTMLInputElement && input.type === "checkbox" ? input.checked : input.value;
  if (field === "title" || field === "goal") {
    next[field] = String(value);
  } else if (field === "acceptance") {
    next.acceptance = String(value).split("\n").map((line) => line.trim()).filter(Boolean);
  } else if (field.startsWith("task-") && input.dataset.index) {
    const task = next.tasks.find((item) => item.id === input.dataset.index);
    if (!task) return;
    if (field === "task-title") task.title = String(value);
    else if (field === "task-objective") task.objective = String(value);
    else if (field === "task-paths") task.paths = String(value).split("\n").map((line) => line.trim()).filter(Boolean);
    else if (field === "task-author") task.author_staff_id = String(value);
    else if (field === "task-inputs") task.inputs_json = String(value);
    else if (field === "task-deps") task.depends_on = value as string[];
  } else if (field === "review-staff" || field === "review-scope" || field === "review-required" || field === "review-inputs") {
    const [kind, taskId, reviewId] = (input.dataset.index ?? "").split(":");
    const reviews = kind === "integration"
      ? next.integration_reviews
      : next.tasks.find((task) => task.id === taskId)?.reviews;
    const review = reviews?.find((item) => item.id === reviewId);
    if (!review) return;
    if (field === "review-staff") review.staff_id = String(value);
    else if (field === "review-scope") review.scope = String(value);
    else if (field === "review-inputs") review.inputs_json = String(value);
    else review.required = Boolean(value);
  } else return;
  applyDevelopmentDraftEdit(next, input);
}

function updateDevelopmentPlanMaterialInput(input: HTMLInputElement | HTMLTextAreaElement): void {
  const draft = state.developmentPlanDraft;
  const step = input.dataset.devPlanMaterialStep;
  const field = input.dataset.devPlanMaterialField as keyof StepMaterialDraft | undefined;
  if (!draft || !step || !field || isReadOnly() || state.historyBrowsingMode || state.developmentPlanBusy) return;
  const next = structuredClone(draft);
  const value = input instanceof HTMLInputElement && input.type === "checkbox" ? input.checked : input.value;
  if (step.startsWith("task:")) {
    const task = next.tasks.find(entry => entry.id === step.slice("task:".length));
    if (!task) return;
    task.materials = {...task.materials, [field]: value};
  } else if (step.startsWith("review:")) {
    const id = step.slice("review:".length);
    const review = [...next.integration_reviews, ...next.tasks.flatMap(task => task.reviews)].find(entry => entry.id === id);
    if (!review) return;
    review.materials = {...review.materials, [field]: value};
  } else return;
  applyDevelopmentDraftEdit(next, input);
}

function applyDevelopmentDraftEdit(next: DevelopmentPlanDraft, input?: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): void {
  state.developmentPlanDraft = next;
  state.developmentPlanDirty = true;
  state.developmentPlanPreviewId = null;
  state.developmentPlanReceipt = null;
  state.developmentPlanRequestId = crypto.randomUUID();
  state.developmentPlanError = null;
  const panel = input?.closest<HTMLElement>(".dev-plan-panel");
  if (panel && input?.matches('textarea, input:not([type]), input[type="text"]')) refreshDevelopmentDraftControls(panel, next);
  else render();
}

function mutateDevelopmentPlan(mutator: (draft: DevelopmentPlanDraft) => void): void {
  const current = state.developmentPlanDraft;
  if (!current || isReadOnly() || state.historyBrowsingMode || state.developmentPlanBusy) return;
  const draft = structuredClone(current);
  mutator(draft);
  applyDevelopmentDraftEdit(draft);
}

function requiredDevelopmentReviewsPassed(receipt: DevelopmentPlanReceipt | null): boolean {
  const reviews = [
    ...(receipt?.tasks ?? []).flatMap((task) => task.reviews),
    ...(receipt?.integration_reviews ?? []),
  ];
  return reviews.filter((review) => review.required).every((review) => review.state === "passed");
}

async function runDevelopmentPlanAction(
  op: "suggest" | "preview" | "start" | "advance" | "verify" | "confirm",
  extra: Record<string, unknown> = {},
): Promise<void> {
  if (state.developmentPlanBusy || state.developmentPlanLoading || isReadOnly() || state.historyBrowsingMode) return;
  const conversation = developmentPlanConversationId();
  const swarmId = state.snapshot?.swarm?.id;
  if (state.selectedSwarmId !== (swarmId ?? null)) return;
  const selection = workbenchSelectionEpoch;
  const current = () => selection === workbenchSelectionEpoch &&
    conversation === developmentPlanConversationId() && swarmId === state.snapshot?.swarm?.id;
  const draft = state.developmentPlanDraft;
  if ((op === "suggest" || op === "preview" || op === "start") && !draft) return;
  if (op === "start" && (!state.developmentPlanPreviewId || state.developmentPlanDirty)) return;
  const expectedSha = state.developmentPlanReceipt?.candidate_sha ?? undefined;
  if (op === "verify" && (!expectedSha || !state.developmentPlanEvidence.trim() || !requiredDevelopmentReviewsPassed(state.developmentPlanReceipt))) return;
  if (op === "confirm") {
    if (!expectedSha || !state.developmentPlanReceipt?.verified || state.developmentPlanReceipt.state !== "ready" ||
        !requiredDevelopmentReviewsPassed(state.developmentPlanReceipt)) return;
    if (!window.confirm(tr(`确认将已验收的 SHA ${expectedSha} 合入目标分支？`, `Confirm merging verified SHA ${expectedSha} to the target branch?`))) return;
  }

  state.developmentPlanBusy = true;
  state.developmentPlanError = null;
  let startedWave: string | undefined;
  render();
  try {
    const details: Record<string, unknown> = { ...extra };
    if (op === "preview" || op === "suggest") details.plan = developmentPlanPayload(draft!);
    if (op === "start") {
      details.plan = developmentPlanPayload(draft!);
      details.preview_id = state.developmentPlanPreviewId;
      details.request_id = state.developmentPlanRequestId;
    }
    if ((op === "verify" || op === "confirm") && expectedSha) details.expected_sha = expectedSha;
    if (op === "verify") details.evidence = state.developmentPlanEvidence.trim();
    const receipt = await callDevelopmentPlan(op, details);
    if (!current()) return;
    if (op === "suggest") {
      state.developmentPlanDraft = applyDevelopmentSuggestion(draft!, receipt);
      state.developmentPlanPreviewId = null;
      state.developmentPlanRequestId = crypto.randomUUID();
      state.developmentPlanDirty = true;
    }
    if (receipt.candidate_sha !== expectedSha) state.developmentPlanEvidence = "";
    state.developmentPlanReceipt = receipt;
    if (op === "preview") {
      state.developmentPlanPreviewId = receipt.preview_id ?? null;
      state.developmentPlanDirty = false;
    } else if (op === "start") {
      startedWave = receipt.swarm_id;
      state.developmentPlanMode = "multi";
      state.developmentPlanPreviewId = null;
      state.developmentPlanDirty = false;
      const conversationId = developmentPlanConversationId();
      if (conversationId) state.developmentPlanLoadedFor = developmentPlanContextKey(conversationId, receipt.swarm_id);
      state.developmentPlanDraft = null;
    }
  } catch (err) {
    if (!current()) return;
    state.developmentPlanError = err instanceof Error ? err.message : String(err);
    if (op === "suggest" || op === "preview" || op === "start") state.developmentPlanPreviewId = null;
  } finally {
    if (current()) {
      state.developmentPlanBusy = false;
      render();
    }
  }
  // Starting a plan creates a new wave. Polling the explicitly selected old
  // wave would keep the plan beside the wrong roster and pending approvals.
  if (startedWave && current() && currentSurface() === "workbench" && !state.historyBrowsingMode) {
    await enterWorkbench(startedWave, state.selectedTeamId, "workflow");
  }
}

async function refreshDeliverableWorkflowRun(): Promise<void> {
  const swarmId = state.snapshot?.swarm?.id;
  const plan = state.developmentPlanReceipt;
  if (currentSurface() !== "workbench" || state.activeTab !== "graph" || state.flowSection !== "workflow" ||
      !swarmId || !state.deliverableWorkflowOpen || state.deliverableWorkflowBusy ||
      state.deliverableWorkflowDirty || deliverableWorkflowRefreshInFlight || state.developmentPlanBusy || state.developmentPlanLoading ||
      Date.now() - deliverableWorkflowLastRefreshAt < 5000) return;
  deliverableWorkflowLastRefreshAt = Date.now();
  deliverableWorkflowRefreshInFlight = true;
  const requestGeneration = deliverableWorkflowRequestGeneration;
  const editGeneration = deliverableWorkflowEditGeneration;
  try {
    if (plan?.run_id) {
      if (plan.swarm_id !== swarmId || plan.state === "merged" || plan.state === "failed" || state.historyBrowsingMode) return;
      const updated = await callDevelopmentPlan("status", { run_id: plan.run_id });
      if (state.snapshot?.swarm?.id !== swarmId || state.developmentPlanReceipt !== plan ||
          state.developmentPlanBusy || state.developmentPlanLoading || updated.run_id !== plan.run_id) return;
      if (updated.candidate_sha !== plan.candidate_sha) state.developmentPlanEvidence = "";
      if (JSON.stringify(plan) !== JSON.stringify(updated)) {
        state.developmentPlanReceipt = updated;
        render();
      }
      return;
    }
    const latest = await callDeliverableWorkflow("get");
    if (state.snapshot?.swarm?.id !== swarmId || state.deliverableWorkflowDirty || state.deliverableWorkflowBusy ||
        !state.deliverableWorkflow || requestGeneration !== deliverableWorkflowRequestGeneration ||
        editGeneration !== deliverableWorkflowEditGeneration) return;
    const current = state.deliverableWorkflow;
    const changed = current.revision !== latest.revision ||
      current.run?.revision !== latest.run?.revision ||
      JSON.stringify(current.seats) !== JSON.stringify(latest.seats) ||
      JSON.stringify(current.templates) !== JSON.stringify(latest.templates);
    if (!changed) return;
    state.deliverableWorkflow = latest;
    render();
  } catch (err) {
    if (state.snapshot?.swarm?.id === swarmId) {
      if (plan?.run_id && state.developmentPlanReceipt === plan) state.developmentPlanError = err instanceof Error ? err.message : String(err);
      else state.deliverableWorkflowError = err instanceof Error ? err.message : String(err);
      render();
    }
  } finally {
    deliverableWorkflowRefreshInFlight = false;
  }
}

async function mutateDeliverableWorkflow(
  op: "save_draft" | "start" | "reassign" | "return",
  extra: Record<string, unknown> = {},
): Promise<void> {
  const data = state.deliverableWorkflow;
  if (!data || state.deliverableWorkflowBusy || isReadOnly() || state.historyBrowsingMode) return;
  if (op === "start" && state.deliverableWorkflowDirty) {
    state.deliverableWorkflowError = tr("请先保存草案，再启动流程。", "Save the draft before starting.");
    render();
    return;
  }
  if (op === "return" && !state.deliverableWorkflowReturnReason.trim()) {
    state.deliverableWorkflowError = tr("请先填写退回原因。", "Add a return reason first.");
    render();
    return;
  }
  const swarmId = state.snapshot?.swarm?.id;
  const generation = deliverableWorkflowEditGeneration;
  const requestGeneration = ++deliverableWorkflowRequestGeneration;
  state.deliverableWorkflowBusy = true;
  state.deliverableWorkflowError = null;
  render();
  try {
    const { force_new_request, ...requestExtra } = extra;
    const payload: Record<string, unknown> = {
      expected_revision: data.revision,
      ...(op === "save_draft" ? { draft: data.draft } : {}),
      ...(op === "start" && Object.keys(state.stepMaterialDrafts).length ? {step_inputs: stepMaterialInputs(state.stepMaterialDrafts, data.draft.steps.filter(s => s.enabled).map(s => s.id))} : {}),
      ...(op === "start" ? { request_id: deliverableStartRequestId(swarmId ?? "", data.revision, force_new_request === true) } : {}),
      ...(op === "reassign" || op === "return" ? { run_revision: data.run?.revision } : {}),
      ...(op === "return" ? { reason: state.deliverableWorkflowReturnReason.trim() } : {}),
      ...requestExtra,
    };
    const result = await callDeliverableWorkflow(op, payload);
    if (state.snapshot?.swarm?.id !== swarmId || requestGeneration !== deliverableWorkflowRequestGeneration) return;
    if (generation === deliverableWorkflowEditGeneration) {
      state.deliverableWorkflow = result;
      state.deliverableWorkflowDirty = false;
    } else {
      state.deliverableWorkflow = { ...result, draft: state.deliverableWorkflow?.draft ?? result.draft };
      state.deliverableWorkflowDirty = true;
    }
    if (op === "start") state.stepMaterialDrafts = {};
    if (op === "return") state.deliverableWorkflowReturnReason = "";
    state.deliverableWorkflowError = null;
  } catch (err) {
    if (state.snapshot?.swarm?.id === swarmId) state.deliverableWorkflowError = err instanceof Error ? err.message : String(err);
  } finally {
    if (state.snapshot?.swarm?.id === swarmId) {
      state.deliverableWorkflowBusy = false;
      render();
    }
  }
}

function renderDetail(snap: DashboardSnapshot): string {
  if (!snap.swarm) return renderSessionEmptyCard(snap);
  const prefs = getPreferences();
  const employee = state.workerDetailOpen || wide.matches ? snap.workers.find((w) => w.name === state.selectedWorkerName) : null;
  return `<div class="workbench-grid ${employee ? "has-detail" : ""}">${renderCompanyOverview(snap, {
      filter: state.workbenchFilter, officeExpanded: state.officeBannerExpanded,
      showOffice: prefs.showOfficeBanner, animated: prefs.animatedAvatars,
      selectedName: employee?.name ?? null, studioPeekWorker: state.studioPeekWorker, readOnly: isReadOnly(),
      reviewTab: state.reviewTab, finishBlocked: state.finishBlockedItems,
      finishDiscardMode: state.finishDiscardMode, canManageTeam: canManageCurrentTeam(snap),
    })}
    ${employee ? renderEmployeeDetail({ ...state, readOnly: isReadOnly(), busyApprovalIds: state.approvalBusy }, employee, snap) : ""}</div>`;
}

function renderCandidateDrawer(): string {
  const name = state.switchTargetWorker;
  if (!name) return "";
  const review = state.candidateIntent === "review";
  const picked = state.candidates.find((c) => c.backend === state.candidateBackend && c.eligible);
  const targetLabel = state.snapshot ? actorDisplayName(name, state.snapshot) : `@${name}`;
  return `<div class="drawer-scrim"><section class="panel-card candidate-drawer" role="dialog" aria-modal="true" aria-labelledby="candidate-title">
    <div class="section-head"><h2 id="candidate-title" class="section-title">${esc(t(review ? "independentReview" : "reassign"))} · ${esc(targetLabel)}</h2><button ${buttonAttrs("cancel-switch", "btn")}>${esc(t("cancel"))}</button></div>
    ${review ? "" : `<p class="muted">${esc(t("switchWarning"))}</p>`}
    ${state.candidatesLoading ? `<p>${tr("检查门禁中…", "Checking gates…")}</p>` : ""}
    ${state.candidateError ? `<p class="status-risk" role="alert">${esc(state.candidateError)}</p>` : ""}
    ${!state.candidatesLoading && !state.candidateError && !state.candidates.length ? `<p>${esc(t("noCandidates"))}</p>` : ""}
    <div class="candidate-list">${state.candidates.map((c) => `<article class="candidate-row ${picked?.backend === c.backend ? "is-picked" : ""}">
      ${renderEmployeeAvatarSvg({ backend: c.backend, model: c.model, size: 38 })}
      <div><strong>${esc(c.backend)}</strong> · ${esc(c.vendor_family)}
      <div class="muted">${esc(c.model ?? "CLI")} · ${esc(c.effort ?? "—")}</div>
      <div class="${c.eligible ? "status-ok" : "status-risk"}">${c.eligible ? "✓" : "✕"} ${esc(t(c.eligible ? "eligible" : "rejected"))}${c.recommended ? ` · ${tr("推荐", "Recommended")}` : ""}</div>
      ${c.gate_failures.map((g) => `<small class="gate-reason">${esc(g.gate)} · ${esc(g.reason)}</small>`).join("")}</div>
      ${!review && c.eligible ? `<button ${buttonAttrs("pick-candidate")} data-backend="${esc(c.backend)}" aria-pressed="${picked?.backend === c.backend}">${tr("选择", "Select")}</button>` : ""}
      </article>`).join("")}</div>
    ${review && !state.candidatesLoading && !state.candidateError && !state.candidates.some((c) => c.eligible) ? `<p class="status-risk">${esc(t("noIndependent"))}</p><button ${buttonAttrs("copy-review-diagnostics", "btn")}>${tr("复制排查说明", "Copy review diagnostics")}</button>` : ""}
    ${!review && picked ? `<div class="candidate-form">
      <label>Model<input id="candidate-model" class="input-sm" value="${esc(picked.model ?? "")}"></label>
      <label>Effort<input id="candidate-effort" class="input-sm" value="${esc(picked.effort ?? "")}"></label>
      <label>${esc(t("handoffSummary"))}<input id="candidate-reason" class="input-sm"></label>
      <label>${esc(t("resumePrompt"))}<textarea id="candidate-resume" class="input-sm" rows="2"></textarea></label>
      <button ${buttonAttrs("confirm-switch", "btn btn-primary")} data-worker="${esc(name)}" ${isReadOnly() || state.actionInFlight ? "disabled" : ""}>${esc(t("confirmReassign"))}</button>
    </div>` : ""}
  </section></div>`;
}

const boardImageCache = new Map<string, string | "error">();
const boardImageInflight = new Map<string, Promise<void>>();

function encodeMediaQueryVal(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function hydrateBoardImages(swarmId: string | null | undefined): void {
  if (!swarmId || !isMcpMode || !mcpApp) return;
  const cards = [
    ...document.querySelectorAll<HTMLElement>(".board-img-card[data-board-img-path]"),
  ];
  for (const card of cards) {
    const rawPath = card.dataset.boardImgPath;
    if (!rawPath || !isSafeWorkspaceImageRef(rawPath)) continue;
    const cacheKey = `${swarmId}::${rawPath}`;
    const cached = boardImageCache.get(cacheKey);
    if (cached && cached !== "error" && isSafeRenderedImageUrl(cached)) {
      const caption = card.textContent?.trim() || rawPath.split("/").pop() || rawPath;
      card.classList.remove("is-loading");
      card.removeAttribute("data-board-img-path");
      card.innerHTML = `<img class="board-img" src="${esc(cached)}" alt="${esc(caption)}" loading="lazy" /><figcaption>${esc(caption)}</figcaption>`;
      continue;
    }
    if (cached === "error" || boardImageInflight.has(cacheKey)) continue;
    const req = callBackendTool<{ data_uri?: string }>(
      "app_read_board_image",
      { swarm_id: swarmId, path: rawPath },
      {
        method: "GET",
        url: `/api/swarm-media?swarm_id=${encodeMediaQueryVal(swarmId)}&path=${encodeMediaQueryVal(rawPath)}`,
      },
    )
      .then((res) => {
        const uri = res?.data_uri?.trim() || "";
        if (isSafeRenderedImageUrl(uri)) {
          boardImageCache.set(cacheKey, uri);
          if (state.snapshot?.swarm?.id === swarmId) render();
        } else {
          boardImageCache.set(cacheKey, "error");
        }
      })
      .catch(() => {
        boardImageCache.set(cacheKey, "error");
      })
      .finally(() => {
        boardImageInflight.delete(cacheKey);
      });
    boardImageInflight.set(cacheKey, req);
  }
}

function findMentionedWorkingWorkers(text: string, snap: DashboardSnapshot | null): WorkerSummary[] {
  if (!snap || !text.trim()) return [];
  const names = new Set<string>();
  const re = /(?:^|[^a-zA-Z0-9._-])@([a-z0-9][a-z0-9_-]{0,31})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1]) names.add(m[1].toLowerCase());
  }
  if (names.size === 0) return [];
  const hasAll = names.has("all");
  return snap.workers.filter(
    (w) => w.state === "working" && (hasAll || names.has(w.name.toLowerCase())),
  );
}

function updateComposerWorkingHint(): void {
  const hintEl = document.getElementById("composer-working-hint");
  if (!hintEl) return;
  const inp = document.getElementById("board-input") as
    | HTMLInputElement
    | HTMLTextAreaElement
    | null;
  const snap = state.snapshot;
  if (!inp || !snap || isReadOnly() || state.silentPost) {
    hintEl.classList.add("hidden");
    hintEl.innerHTML = "";
    return;
  }
  const working = findMentionedWorkingWorkers(inp.value, snap);
  if (working.length === 0) {
    hintEl.classList.add("hidden");
    hintEl.innerHTML = "";
    return;
  }
  const names = working.map((w) => `@${actorDisplayName(w.name, snap)}`).join(" · ");
  hintEl.classList.remove("hidden");
  hintEl.innerHTML = `<span>⏳ ${esc(names)} ${esc(tr("正在执行当前轮；直接发送将排队，或点击「中止并发送」", "is busy on the current turn; send queues it, or interrupt & send"))}</span><button type="button" class="btn btn-sm-pad btn-warn" data-action="post-board-interrupt">${esc(tr("中止并发送", "Interrupt & send"))}</button>`;
}

function resetNativeDetail(): void {
  // Host navigation can precede the new snapshot, or the next poll can fail.
  // Drop both the in-memory page and the previous dialog immediately.
  if (nativeDetail) document.querySelector(".native-detail-scrim")?.remove();
  nativeDetail = null;
  nativePageRequest = null;
}

function closeNativeDetail(): void {
  const id = nativeDetail?.id;
  nativeDetail = null;
  render();
  [...document.querySelectorAll<HTMLElement>('[data-action="open-native-detail"]')]
    .find((el) => el.dataset.nativeId === id && el.getClientRects().length)?.focus({ preventScroll: true });
}

async function loadNativeMessages(detail: NonNullable<typeof nativeDetail>, count: number, before?: number): Promise<void> {
  if (detail.loading) return;
  detail.loading = true;
  detail.failed = false;
  detail.retryBefore = before;
  const epoch = workbenchEpoch;
  const current = () => nativeDetail === detail && state.snapshot?.swarm?.id === detail.wave && !workbenchDisposed && workbenchEpoch === epoch;
  try {
    const args = { swarm_id: detail.wave, execution_id: detail.id, ...(before ? { before } : {}) };
    const page = await callBackendTool<NativeMessagePage>("app_native_messages", args, { method: "POST", url: "/api/native-messages" });
    if (!current()) return;
    detail.page = mergeNativeMessages(detail.page, page, before);
    if (before == null) detail.loadedCount = count;
  } catch {
    // A failed or stale read is not evidence that no text was collected. Only retry on demand.
    if (current()) detail.failed = true;
  } finally {
    detail.loading = false;
    if (current()) render();
  }
}

async function loadOlderNativeEvents(id: string): Promise<void> {
  const wave = state.snapshot?.swarm?.id;
  const before = state.snapshot?.native?.executions.find((x) => x.id === id)?.next_before;
  if (!wave || !before || nativePageRequest) return;
  const request = nativePageRequest = { wave, id, before };
  stopGraphReplay(true);
  stopTimelineReplay();
  render();
  try {
    const args = { swarm_id: wave, execution_id: id, before };
    const query = new URLSearchParams({ ...args, before: String(before) });
    const page = await callBackendTool<NativeEventPage>("app_native_events", args, { method: "GET", url: `/api/native-events?${query}` });
    if (nativePageRequest !== request || state.snapshot?.swarm?.id !== wave) return;
    const merged = mergeNativeWindow(state.snapshot, undefined, { id, before, page });
    if (merged === state.snapshot) throw new Error(tr("轨迹已变化，请重新加载。", "History changed. Load again."));
    state.snapshot = merged;
  } catch (err) {
    if (nativePageRequest === request) showToast(err instanceof Error ? err.message : tr("轨迹读取失败", "Could not read history"));
  } finally {
    if (nativePageRequest === request) {
      nativePageRequest = null;
      render();
    }
  }
}

function renderBoard(snap: DashboardSnapshot): string {
  if (!snap.swarm) return renderSessionEmptyCard(snap);
  const channels = ["main", ...snap.channels.map((c) => c.name).filter((c) => c !== "main"), "*"];
  const query = state.boardSearchQuery.trim().toLowerCase();
  const extra = state.boardLocatedSeq == null ? [] : projectBlackboard(snap).filter((m) => m.seq === state.boardLocatedSeq && !snap.board_tail.some((row) => row.seq === m.seq));
  const workers = new Map(snap.workers.map((w) => [w.name, w]));
  const dups = duplicateWorkerDisplayNames(snap.workers, snap.staff_roster);
  const mentionLabels = buildMentionLabelMap(snap.workers, snap.staff_roster);
  const msgs = [...extra, ...snap.board_tail].sort((a, b) => a.seq - b.seq).filter((m) => {
    if (state.boardChannelFilter !== "*" && state.boardChannelFilter !== m.channel) return false;
    if (state.boardSenderFilter && m.sender !== state.boardSenderFilter) return false;
    if (state.boardTagFilter === "result" && !["done", "review_pass"].includes(m.tag)) return false;
    if (state.boardTagFilter === "alert" && !["blocked", "review_fail", "stall"].includes(m.tag)) return false;
    if (state.boardTagFilter === "brief" && m.tag !== "brief") return false;
    const senderWorker = workers.get(m.sender);
    const senderDisplay = senderWorker ? workerDisplayName(senderWorker, snap.staff_roster) : "";
    return !query || `${m.sender} ${senderDisplay} ${m.channel} #${m.seq} ${m.text}`.toLowerCase().includes(query);
  });
  const children = nativeMembers(snap);
  const online = snap.swarm.status === "active" ? snap.workers.filter((w) => w.state === "working" || w.state === "waiting").length
    + runningNativeMembers(snap).length : 0;
  const readOnly = isReadOnly();
  const disabled = readOnly ? "disabled" : "";
  const sendToChat = state.canSendMessage && !readOnly;
  const groups = groupBlackboard(snap);
  const importantCount = groups.risks.length + groups.results.length + groups.briefs.length;
  const staffAvatar = (w: WorkerSummary, size: number) => {
    const disp = workerDisplayName(w, snap.staff_roster);
    const initials = disp.replace(/^@/, "").split(/[-_\s]+/).filter(Boolean);
    const mark = (initials.length > 1 ? initials.slice(0, 2).map((part) => part[0]).join("") : disp.replace(/^@/, "").slice(0, 2)).toUpperCase();
    return `<span class="chat-member-avatar" aria-hidden="true">${renderEmployeeAvatarSvg({ backend: w.backend, avatar: workerAvatarId(w, snap.staff_roster), model: w.model, name: disp, role: w.role, size })}<b>${esc(mark)}</b></span>`;
  };
  const senderRail = (name: string, icon: string, heading: string, caption: string, accent: string, titleText?: string) =>
    `<button type="button" class="chat-person" style="--speaker:${esc(accent)}" data-action="filter-board-sender" data-sender="${esc(name)}" aria-pressed="${state.boardSenderFilter === name}" title="${titleText ?? caption}">
      ${icon}<span class="chat-person-copy"><strong>${heading}</strong><small>${caption}</small></span></button>`;
  const roster = [
    senderRail("coordinator", renderChatIdentityAvatar("coordinator", 27), boardSenderLabel("coordinator", snap),
      tr("派发与决策", "Assignments and decisions"), "var(--accent-hi)"),
    senderRail("user", renderChatIdentityAvatar("user", 27), boardSenderLabel("user", snap),
      tr("我的发言", "My messages"), "var(--ok)"),
    ...snap.workers.map((w) => {
      const heading = esc(workerHeadingLabel(w, snap.staff_roster, dups));
      const caption = esc(getLanguage() === "en" ? w.latest_turn?.output_text?.trim().slice(0, 88) || w.latest_event?.title || t(w.state) : formatWorkerActivity(w));
      return senderRail(w.name, staffAvatar(w, 27), heading, caption,
        BACKEND_COLORS[w.backend] ?? BACKEND_COLORS.mock!,
        esc(`${workerTitleWithSeat(w, snap.staff_roster)} · ${w.backend}`));
    }),
    ...children.map((x) => senderRail(`native:${x.id}`,
      renderEmployeeAvatarSvg({ backend: x.host === "antigravity" || x.host === "gemini-app" ? "agy" : x.host, model: x.actual_model ?? x.requested_model, name: x.name, size: 27 }),
      esc(x.name), `${tr("原生", "Native")} · ${esc(nativeHostLabel(x.host))} · ${nativeStateLabel(x.state)}`, "var(--info)", esc(x.name))),
  ].join("");
  const swarmIdVal = snap.swarm.id;
  const resolveImageUrl = (rawSrc: string): string | null => {
    if (!isSafeWorkspaceImageRef(rawSrc)) return null;
    if (!isMcpMode) {
      return `/api/swarm-media?swarm_id=${encodeMediaQueryVal(swarmIdVal)}&path=${encodeMediaQueryVal(rawSrc)}`;
    }
    const cached = boardImageCache.get(`${swarmIdVal}::${rawSrc}`);
    return cached && cached !== "error" && isSafeRenderedImageUrl(cached) ? cached : null;
  };
  const isLazyImagePath = (rawSrc: string): boolean => isMcpMode && isSafeWorkspaceImageRef(rawSrc);
  const activity = ["main", "*"].includes(state.boardChannelFilter) ? nativeBoardActivity(snap).filter((item) =>
    (!state.boardSenderFilter || item.sender === state.boardSenderFilter) &&
    (state.boardTagFilter === "all" || item.category === state.boardTagFilter) &&
    (!query || `${item.execution.name} ${item.execution.host} ${item.text}`.toLowerCase().includes(query))) : [];
  const feed = activity.length ? [...msgs, ...activity].sort((a, b) => a.created_at - b.created_at) : msgs;
  const list = feed.map((m, index) => {
    if ("execution" in m) {
      const x = m.execution;
      return `<article class="board-item chat-message is-employee native-activity" style="--speaker:var(--info)">
        <div class="chat-avatar-slot">${renderEmployeeAvatarSvg({ backend: x.host === "antigravity" || x.host === "gemini-app" ? "agy" : x.host, model: x.actual_model ?? x.requested_model, name: x.name, size: 34 })}</div>
        <div class="message-main"><div class="board-meta">
          <button ${buttonAttrs("open-native-detail", "sender-link")} data-native-id="${esc(x.id)}">${esc(x.name)}</button>
          <span class="badge">${tr("原生活动摘要", "Native activity")} · ${esc(nativeHostLabel(x.host))}</span>
        </div><div class="board-text">${esc(m.text)}</div>
        <footer class="message-foot"><time>${esc(fmtTime(m.created_at))}</time>
          <button ${buttonAttrs("open-native-detail", "link-btn")} data-native-id="${esc(x.id)}">${tr("查看会话", "Conversation")} ›</button>
          <button ${buttonAttrs("open-native-detail", "link-btn")} data-native-id="${esc(x.id)}" data-mode="trace">${tr("查看轨迹", "View trace")} ›</button>
        </footer></div></article>`;
    }
    const sender = workers.get(m.sender);
    const mine = !sender && (m.sender === "user" || m.sender === "coordinator");
    const system = m.tag === "system" && !sender && !mine;
    const prev = feed[index - 1];
    const continues = !system && prev && "seq" in prev && prev.sender === m.sender && prev.channel === m.channel && prev.tag === m.tag
      && m.created_at - prev.created_at < 120_000;
    const expanded = state.expandedBoardSeqs.has(m.seq);
    const long = m.text.length > 420 || m.text.split("\n").length > 8;
    const tag = mine && m.sender === "user" && m.tag === "update" ? { label: tr("发言", "Message"), tone: "" } : boardMessageLabel(m.tag);
    const name = sender ? esc(workerHeadingLabel(sender, snap.staff_roster, dups)) : boardSenderLabel(m.sender, snap);
    const accent = mine ? m.sender === "user" ? "var(--ok)" : "var(--accent-hi)" : sender ? BACKEND_COLORS[sender.backend] ?? BACKEND_COLORS.mock! : "var(--tx-3)";
    const speaker = mine ? renderChatIdentityAvatar(m.sender === "user" ? "user" : "coordinator") : sender ? staffAvatar(sender, 34) :
      `<span class="chat-fallback-avatar" aria-hidden="true">${esc(m.sender.slice(0, 2).toUpperCase())}</span>`;
    const mentions = m.sender === "user" && !readOnly ? parseMentions(m) : [];
    const hasAllMention = mentions.includes("all");
    const queuedWorkers = mentions.length > 0
      ? snap.workers.filter((w) => {
          if (w.state !== "working") return false;
          if (!hasAllMention && !mentions.includes(w.name.toLowerCase())) return false;
          if (w.pending_dispatch_seq == null) return false;
          if (w.latest_turn?.trigger_seq === m.seq) return false;
          return w.pending_dispatch_seq === m.seq || (
            w.latest_turn?.trigger_seq != null &&
            m.seq > w.latest_turn.trigger_seq &&
            w.pending_dispatch_seq >= m.seq
          );
        })
      : [];
    const queueBarHtml = queuedWorkers
      .map((w) => `<div class="board-queue-bar"><span class="badge badge-warn">⏳ ${esc(tr(`已排队 · @${actorDisplayName(w.name, snap)} 当前轮结束后送达`, `Queued · delivers after @${actorDisplayName(w.name, snap)} finishes current turn`))}</span><button type="button" class="btn btn-sm-pad" data-action="interrupt-redirect" data-worker="${esc(w.name)}" data-seq="${esc(m.seq)}">${esc(tr("立即中止旧轮并改派", "Interrupt & redirect"))}</button></div>`)
      .join("");
    return `<article class="board-item chat-message ${mine ? "is-user" : system ? "is-system" : "is-employee"}${continues ? " is-continuation" : ""}${state.highlightedSeq === m.seq ? " is-highlight" : ""}" data-seq="${esc(m.seq)}" tabindex="-1" aria-label="${name} · ${tag.label}" style="--speaker:${esc(accent)}">
      ${system ? "" : `<div class="chat-avatar-slot">${continues ? "" : speaker}</div>`}
      <div class="message-main">${continues ? "" : `<div class="board-meta">
        ${sender ? `<button ${buttonAttrs("open-worker-detail", "sender-link")} data-worker="${esc(m.sender)}" title="${esc(workerTitleWithSeat(sender, snap.staff_roster))}">${name}</button>
          <span class="chat-identity">${esc(roleLabel(sender.role, sender.capability))} · ${esc(sender.backend)}</span>` : `<strong>${name}</strong>`}
        <span class="badge ${tag.tone ? `badge-${tag.tone}` : ""}">${tag.label}</span>
        ${isBoardRiskResolved(m, snap) ? `<span class="badge badge-resolved">${tr("已解决", "Resolved")}</span>` : ""}
        ${state.boardChannelFilter === "*" ? `<span class="badge">#${esc(m.channel)}</span>` : ""}
      </div>`}
      ${extra.some((item) => item.seq === m.seq) ? `<span class="chat-archived-source">${tr("从黑板定位 · 不在近期聊天窗口内", "From the coordination board · Outside the recent chat window")}</span>` : ""}
      <div class="board-text md-body">${renderMarkdown(long && !expanded ? `${m.text.split("\n").slice(0, 8).join("\n").slice(0, 420)}…` : m.text, { mentionLabels, resolveImageUrl, isLazyImagePath })}</div>
      ${long ? `<button ${buttonAttrs("toggle-board-more", "link-btn")} data-seq="${esc(m.seq)}">${expanded ? tr("收起", "Collapse") : tr("展开全文", "Read more")}</button>` : ""}
      ${queueBarHtml}
      <footer class="message-foot"><time>${esc(fmtTime(m.created_at))}</time><span>#${esc(m.seq)}</span>
        ${readOnly || system ? "" : `<button class="link-btn" type="button" data-action="quote-seq" data-seq="${esc(m.seq)}">${tr("引用", "Quote")}</button>`}
        ${sendToChat ? `<button ${buttonAttrs("send-to-chat", "link-btn")} data-seq="${esc(m.seq)}">${esc(t("backToChat"))}</button>` : ""}</footer></div>
    </article>`;
  }).join("");
  return `<div class="group-chat-grid${state.blackboardOpen ? " has-blackboard" : ""}">
    <section class="panel-card board-stage">
      <header class="board-toolbar">
        <select id="board-channel-select" class="select-sm" aria-label="${esc(t("channel"))}">${channels.map((c) => `<option value="${esc(c)}" ${c === state.boardChannelFilter ? "selected" : ""}>${c === "*" ? esc(t("all")) : `# ${esc(c)}`}</option>`).join("")}</select>
        <span class="board-online"><i></i>${children.length ? `${snap.workers.length + children.length} ${tr("位成员", "members")} · ` : ""}${esc(online)} ${esc(t("online"))}</span>
        <div class="board-tools"><button ${buttonAttrs("toggle-board-search", "btn btn-icon")} aria-label="${esc(t("searchMessages"))}" aria-expanded="${state.boardSearchOpen}">⌕</button>
        <button ${buttonAttrs("toggle-board-filters", "btn btn-icon")} aria-label="${tr("标签筛选", "Filter by tag")}" aria-expanded="${state.boardFiltersOpen}">☷</button>
        <button ${buttonAttrs("toggle-blackboard", "blackboard-toggle btn")} aria-controls="coordination-board" aria-expanded="${state.blackboardOpen}"><span aria-hidden="true">▤</span> ${tr("协作黑板", "Board")} <b>${esc(importantCount)}</b></button></div>
      </header>
      <div class="chat-people" aria-label="${tr("按发言人筛选", "Filter by speaker")}">${roster}</div>
      ${state.boardSenderFilter ? `<div class="chat-filter-notice"><span>${tr("仅看", "Only")} ${boardSenderLabel(state.boardSenderFilter, snap)}</span><button ${buttonAttrs("filter-board-sender", "link-btn")}>${tr("显示全部发言", "Show all speakers")}</button></div>` : ""}
      ${state.boardSearchOpen || state.boardFiltersOpen ? `<div class="board-filter-bar">
        ${state.boardSearchOpen ? `<input id="board-search-input" class="input-sm board-search-input" autocomplete="off" aria-label="${esc(t("searchMessages"))}" placeholder="${esc(t("searchMessages"))}" value="${esc(state.boardSearchQuery)}">` : ""}
        ${state.boardFiltersOpen ? `<select id="board-tags" class="select-sm" aria-label="${tr("标签", "Tags")}">${([["all",esc(t("all"))],["result",tr("结论","Results")],["alert",esc(t("risk"))],["brief",tr("派发","Dispatch")]] as const).map(([id, label]) => `<option value="${id}" ${id === state.boardTagFilter ? "selected" : ""}>${label}</option>`).join("")}</select>` : ""}
      </div>` : ""}
      <div class="board-list" aria-label="${tr("群聊消息", "Chat messages")}" tabindex="0">${list || `<p class="chat-empty">${tr("当前筛选下没有消息", "No messages match these filters")}</p>`}</div>
      <div class="composer-wrap">
        <div class="segmented composer-modes" data-silent="${state.silentPost}" role="group" aria-label="${tr("发送方式", "Posting mode")}">${([["silent",true],["notify",false]] as const).map(([label, silent]) => `<button type="button" aria-pressed="${state.silentPost === silent}" data-action="set-post-mode" data-silent="${silent}" ${disabled}>${esc(t(label))}</button>`).join("")}</div>
        <div id="composer-working-hint" class="composer-working-hint hidden" role="status"></div>
        <div id="mention-popover" class="mention-popover hidden" role="listbox"></div>
        <div class="composer">
          <button ${buttonAttrs("insert-at", "btn btn-icon")} ${disabled}>@</button>
          <textarea id="board-input" class="input-sm composer-textarea" rows="1" ${disabled} placeholder="${esc(t(readOnly ? "readonly" : "messagePlaceholder"))}"></textarea>
          <button ${buttonAttrs("post-board", "btn btn-primary send-btn")} ${disabled}>${esc(t("send"))}</button>
        </div>
      </div>
    </section>
    ${state.blackboardOpen ? `<div class="blackboard-container">${renderBlackboardPanel(snap, state.blackboardSection)}</div>` : ""}
  </div>`;
}

function renderTaskWorkflow(): string {
  const snap = state.snapshot;
  const route = state.deliverableWorkflow?.route;
  const isTechnicalRequest = route?.workflow_id === "reviewed_change";
  const hasDevelopmentRun = Boolean(state.developmentPlanReceipt?.run_id);
  const hasGitWorkspace = Boolean(snap?.swarm?.repo_root || state.repoRoot);
  const isKnownNonDevelopmentRoute = Boolean(route && route.workflow_id !== "reviewed_change");
  const canOfferMultiSeatPlan = Boolean(!isKnownNonDevelopmentRoute && hasGitWorkspace && developmentPlanConversationId());
  if ((state.developmentPlanMode === "multi" && (!isKnownNonDevelopmentRoute || hasDevelopmentRun)) || hasDevelopmentRun) {
    const profile = snap ? effectiveTeamFlowProfile(snap) : null;
    const config = profile?.enabled && profile ? profile.modes[profile.active_mode] : null;
    const priorityIds = (slots: TeamFlowSlotRef[] | undefined): string[] => {
      if (!slots || !snap?.staff_roster) return [];
      const ids: string[] = [];
      for (const slot of slots) {
        const matches = slot.staff_id
          ? snap.staff_roster.filter((member) => member.id === slot.staff_id)
          : snap.staff_roster.filter((member) => member.backend === slot.backend && (!slot.company_id || member.company_id === slot.company_id));
        for (const member of matches) if (!ids.includes(member.id)) ids.push(member.id);
      }
      return ids;
    };
    const returnToExisting = !hasDevelopmentRun ? `<button type="button" class="btn dwf-secondary-action" data-action="dev-plan-use-legacy" ${isReadOnly() || state.historyBrowsingMode ? "disabled" : ""}>${tr("返回现有技术协作流程", "Return to existing technical workflow")}</button>` : "";
    const routeContext = route ? `<section class="dev-plan-route-context"><strong>${isTechnicalRequest ? tr("本次需求已判定为研发变更", "This request is classified as a software change") : tr("当前需求流程", "Current request workflow")}</strong><p>${tr("判断依据", "Reason")}: ${esc(route.reason)}</p><p>${tr("预期交付", "Expected deliverable")}: ${esc(route.deliverable)}</p></section>`
      : `<section class="dev-plan-route-context"><strong>${tr("本次研发分工", "Development plan for this request")}</strong><p>${tr("当前尚无已确定的分析、写作或视频流程；请根据本次需求目标填写研发分工。", "No research, writing, or video workflow has been selected. Describe the software request and assign its development tasks.")}</p></section>`;
    return `<div class="dev-plan-workflow">${routeContext}<div class="dev-plan-mode-toolbar">${returnToExisting}</div>${renderDevelopmentPlan({
      draft: state.developmentPlanDraft,
      receipt: state.developmentPlanReceipt,
      wave: snap?.swarm,
      staff: snap?.staff_roster ?? [],
      loading: state.developmentPlanLoading,
      busy: state.developmentPlanBusy,
      dirty: state.developmentPlanDirty,
      readOnly: isReadOnly() || state.historyBrowsingMode,
      error: state.developmentPlanError,
      requestId: state.developmentPlanRequestId,
      previewId: state.developmentPlanPreviewId,
      evidence: state.developmentPlanEvidence,
      routeTitle: route?.deliverable,
      authorPriorityIds: priorityIds(config?.execute_slots),
      reviewerPriorityIds: priorityIds(config?.review_slots),
    })}</div>`;
  }

  const existingWorkflow = renderDeliverableWorkflowPanel({
    data: state.deliverableWorkflow,
    open: state.deliverableWorkflowOpen,
    loading: state.deliverableWorkflowLoading,
    busy: state.deliverableWorkflowBusy,
    dirty: state.deliverableWorkflowDirty,
    readOnly: isReadOnly() || state.historyBrowsingMode,
    error: state.deliverableWorkflowError,
    pendingAssignees: state.deliverableWorkflowAssignees,
    privateMaterials: state.stepMaterialDrafts,
    pendingReturnReason: state.deliverableWorkflowReturnReason,
    showRerun: Boolean(state.deliverableWorkflow?.run && state.deliverableWorkflow.run.status !== "running"),
    selectedStepId: state.deliverableWorkflowSelectedStep,
    contextOpen: state.deliverableWorkflowContextOpen,
    route: state.deliverableWorkflow?.route,
  });
  const multiSeatEntry = canOfferMultiSeatPlan ? `<section class="panel-card dev-plan-entry" aria-labelledby="dev-plan-entry-title">
    <header><div><h3 id="dev-plan-entry-title">${tr("本次需求可配置多人研发分工", "Configure multiple development seats")}</h3>
      <p class="muted">${tr("要求必须包含 Git 工作区。有 Git 工作区且未确定为调研、文章或视频流程时，可按本次需求拆分执行项并分别指定执行员工和审核员。团队架构中的常设席位仅用于候选排序，不会被改写。", "Requires a Git workspace. While the request is not routed to research, article, or video work, split it into execution tasks and assign executors and reviewers. Standing Team Architecture seats only affect candidate order; they are not changed.")}</p></div>
      <button type="button" class="btn btn-primary" data-action="dev-plan-open" ${isReadOnly() || state.historyBrowsingMode ? "disabled" : ""}>${tr("配置多人执行与审核", "Configure multiple executors and reviewers")}</button>
    </header>
  </section>` : "";
  return `${existingWorkflow}${multiSeatEntry}`;
}

function renderFlow(snap: DashboardSnapshot): string {
  if (!snap.swarm) return renderSessionEmptyCard(snap);
  const sections = [["graph", tr("协同脉络", "Collaboration")], ["timeline", esc(t("timeline"))], ["deliverables", esc(t("deliverables"))], ["workflow", tr("本次交付", "Task workflow")]] as const;
  const goal = snap.plan?.goal.line || snap.team?.goal;
  const more = nativeMembers(snap).filter((x) => x.next_before != null);
  const missing = more.reduce((n, x) => n + (x.event_count ?? x.events.length) - x.events.length, 0);
  return `<div class="tab-scroll-pane flow-pane">
    <nav class="segmented flow-tabs" aria-label="${esc(t("flow"))}">${sections.map(([section, label]) => `<button type="button" data-action="set-flow-section" data-section="${section}" aria-pressed="${state.flowSection === section}">${label}</button>`).join("")}</nav>
    ${state.flowSection === "workflow" && !state.historyBrowsingMode ? renderWorkflowAttention(snap, state.developmentPlanReceipt, state.deliverableWorkflow?.run) : ""}
    ${snap.native?.truncated && !more.length && nativeMembers(snap).some((x) => x.event_count == null) && (state.flowSection === "timeline" || state.flowSection === "graph")
      ? `<p class="muted">${tr("旧服务仅返回近期记录，重载服务后可翻阅完整轨迹。", "Only recent history is available until the service reloads.")}</p>` : ""}
    ${more.length && (state.flowSection === "timeline" || state.flowSection === "graph") ? `<div class="native-more-events">
      <span>${tr(`还有 ${missing} 条原生事件未载入`, `${missing} older native events not loaded`)}</span>
      ${more.map((x) => `<button ${buttonAttrs("older-native-events", "link-btn")} data-native-id="${esc(x.id)}" ${nativePageRequest ? "disabled" : ""}>${tr("加载更早记录", "Load older")} · ${esc(x.name)}</button>`).join("")}</div>` : ""}
    ${state.flowSection === "graph" ? renderGraph(snap) : state.flowSection === "timeline" ? renderFlowTimeline(snap, state.timeline, isReadOnly()) : state.flowSection === "workflow" ? renderTaskWorkflow() : renderDeliverablesPanel(snap, isReadOnly())}
    ${snap.plan || goal ? `<details class="flow-goal"><summary><strong>${tr("任务目标与分解", "Objective and plan")}</strong>${goal ? `<span>${esc(goal)}</span>` : ""}</summary>
      ${snap.plan ? renderOkrPanel(snap) : ""}</details>` : ""}</div>`;
}

function stopTimelineReplay(): void {
  if (timelineReplayTimer !== null) window.clearInterval(timelineReplayTimer);
  timelineReplayTimer = null;
  state.timeline.playing = false;
  state.timeline.replayCount = null;
}

function timelineSelection() {
  return selectTimelineEvents(state.snapshot?.dispatch_graph?.timeline ?? [], state.timeline).selected;
}

function scrollToTimelineEvent(id: number, focus = false): void {
  window.requestAnimationFrame(() => {
    const row = document.querySelector<HTMLElement>(`[data-timeline-event="${id}"]`);
    if (focus) row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: focus ? "center" : "nearest", inline: "nearest" });
  });
}

function advanceTimelineReplay(): void {
  if (state.activeTab !== "graph" || state.flowSection !== "timeline" || currentSurface() !== "workbench") {
    stopTimelineReplay();
    return;
  }
  const selected = timelineSelection();
  const next = (state.timeline.replayCount ?? 0) + 1;
  if (next >= selected.length) {
    stopTimelineReplay();
    state.timeline.highlightedId = selected.at(-1)?.event.id ?? null;
  } else {
    state.timeline.replayCount = next;
  }
  render();
  const id = selected[Math.min(next, selected.length) - 1]?.event.id;
  if (id !== undefined) scrollToTimelineEvent(id);
}

function stopGraphReplay(exit = false): void {
  if (graphReplayTimer !== null) window.clearInterval(graphReplayTimer);
  graphReplayTimer = null;
  if (exit) state.graphReplayCount = null;
}

function renderGraphControlChange(): void {
  const active = document.activeElement;
  const action = active instanceof HTMLButtonElement && active.dataset.action?.startsWith("graph-") ? active.dataset.action : null;
  render();
  if (action) document.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)?.focus({ preventScroll: true });
}

function advanceGraphReplay(): void {
  const total = state.snapshot?.dispatch_graph?.timeline.length ?? 0;
  if (state.graphReplayCount === null || state.activeTab !== "graph" || state.flowSection !== "graph" || currentSurface() !== "workbench") {
    stopGraphReplay(true);
    return;
  }
  state.graphReplayCount = Math.min(state.graphReplayCount + 1, total);
  if (state.graphReplayCount >= total) stopGraphReplay();
  renderGraphControlChange();
}

function buildGraphEntryTags(
  snap: DashboardSnapshot,
  graph: NonNullable<DashboardSnapshot["dispatch_graph"]>,
  replaying: boolean,
): GraphEntryTag[] {
  const tags: GraphEntryTag[] = [];
  if (!snap.swarm) return tags;
  if (replaying) {
    tags.push({
      id: "entry-mode",
      label: "REPLAY",
      detail: getLanguage() === "en" ? "Event replay mode" : "事件回放模式",
      tone: "light",
    });
  } else if (graph.backfilled) {
    tags.push({
      id: "entry-mode",
      label: "HISTORY",
      detail: getLanguage() === "en" ? "Reconstructed from history" : "历史轨迹重建",
      tone: "dark",
    });
  } else if (snap.swarm.status === "done") {
    tags.push({
      id: "entry-mode",
      label: "DONE",
      detail: snap.swarm.title,
      tone: "light",
    });
  } else {
    tags.push({
      id: "entry-mode",
      label: "ON START",
      detail: snap.swarm.title,
      tone: "light",
    });
  }

  const goalLine = snap.plan?.goal.line || snap.swarm.title;
  if (goalLine) {
    tags.push({
      id: "entry-task",
      label: "TASK",
      detail: goalLine,
      tone: "dark",
    });
  }

  const policy = snap.dispatch_policy;
  if (policy) {
    const customLayerOverrides = policy.layers
      .filter((l) => l.layer !== "builtin")
      .reduce((sum, l) => sum + l.override_count, 0);
    if (customLayerOverrides > 0 || policy.topology.length > 0) {
      tags.push({
        id: "entry-policy",
        label: "POLICY",
        detail: `${customLayerOverrides} overrides · ${policy.topology.length} links`,
        tone: "light",
      });
    }
  }

  if (snap.swarm.base_branch) {
    tags.push({
      id: "entry-branch",
      label: snap.swarm.base_branch.toUpperCase(),
      detail: `base: ${snap.swarm.base_branch}`,
      tone: "dark",
    });
  }
  return tags;
}

function buildGraphWorkerActivities(
  snap: DashboardSnapshot,
  replaying: boolean,
): Map<string, string> {
  const out = new Map<string, string>();
  if (replaying) return out;
  for (const w of snap.workers) {
    if (w.state !== "working" || !w.latest_event) continue;
    const label = w.latest_event.kind === "tool_call" && w.latest_event.title
      ? w.latest_event.title
      : formatWorkerActivity(w);
    if (label) out.set(w.name, label);
  }
  for (const x of runningNativeMembers(snap)) {
    const latest = x.events.at(-1);
    out.set(`native:${x.id}`, latest?.tool || nativeStateLabel(x.state));
  }
  return out;
}

function computeGraphStageProgress(
  snap: DashboardSnapshot,
  graph: NonNullable<DashboardSnapshot["dispatch_graph"]>,
  source: NonNullable<DashboardSnapshot["dispatch_graph"]>,
  replaying: boolean,
): { label: string; pct: number } {
  const total = source.timeline.length;
  if (replaying) {
    const pct = total > 0 ? Math.round((graph.timeline.length / total) * 100) : 0;
    return { label: `REPLAY ${graph.timeline.length}/${total}`, pct };
  }
  const s = source.summary;
  const activeCount = snap.swarm?.status === "active" ? snap.workers.filter((w) => w.state === "working").length + runningNativeMembers(snap).length : 0;
  const memberCount = s.worker_count + nativeMembers(snap).length;
  if (memberCount === 0) {
    return { label: tr("01 调度就绪", "01 READY"), pct: 0 };
  }
  if (snap.swarm?.status !== "active" && nativeMembers(snap).length) return { label: tr("本轮已结束", "WAVE ENDED"), pct: 100 };
  if (
    snap.swarm?.status === "done" ||
    (s.merge_count > 0 && activeCount === 0 && s.pending_review_count === 0 && s.review_fail_count === 0)
  ) {
    return { label: tr("03 验收集结", "03 CONVERGED"), pct: 100 };
  }
  const convergedCount = graph.nodes.filter(
    (n) => (n.kind === "worker" || n.kind === "native") && (n.state === "merged" || n.review_status === "pass" || n.state === "completed"),
  ).length;
  const pct = Math.min(100, Math.round((convergedCount / Math.max(1, memberCount)) * 100));
  if (activeCount > 0) {
    return { label: tr("02 并行执行", "02 EXECUTING"), pct };
  }
  if (s.pending_review_count > 0 || s.review_pass_count > 0 || s.review_fail_count > 0) {
    return { label: tr("03 审校收敛", "03 VERIFYING"), pct };
  }
  return { label: tr("01 派发协同", "01 DISPATCHED"), pct };
}

function renderGraphEventTickerHtml(
  graph: NonNullable<DashboardSnapshot["dispatch_graph"]>,
  snap: DashboardSnapshot,
  replaying: boolean,
  total: number,
): string {
  const recent = graph.timeline.slice(-3);
  if (recent.length === 0) {
    const emptyMsg = replaying
      ? tr("回放起点 · 拖动进度条或点击「下一步」演进真实事件脉络", "Replay start · scrub or click Step to step through events")
      : tr("暂无派发与协同事件记录", "No dispatch or collaboration events recorded yet");
    return `<div class="graph-event-ticker is-empty" aria-label="${tr("近期事件带", "Recent events")}"><span class="muted">${emptyMsg}</span></div>`;
  }
  const workersByName = new Map(snap.workers.map((w) => [w.name, w]));
  const rowsHtml = recent
    .map((ev) => {
      const actorWorker = workersByName.get(ev.from_node) ?? workersByName.get(ev.to_node);
      const actorColor = actorWorker?.backend ? BACKEND_COLORS[actorWorker.backend] ?? "var(--info)" : "var(--tx-1)";
      if (ev.native_kind) return `<div class="graph-ticker-row">
        <time class="graph-ticker-time">${esc(fmtTime(ev.created_at))}</time>
        <span class="graph-ticker-kind badge">${tr("原生", "Native")}</span>
        <span class="graph-ticker-msg" title="${esc(nativeEventLabel(ev))}"><strong>${esc(actorDisplayName(ev.to_node, snap))}</strong> · ${esc(nativeEventLabel(ev))}</span>
        <span class="graph-ticker-meta"><button ${buttonAttrs("open-native-detail", "link-btn")} data-native-id="${esc(ev.native_execution_id)}">${tr("详情", "Details")}</button></span>
      </div>`;
      const kindLabel = getLanguage() === "en" ? ev.kind.replaceAll("_", " ") : graphEdgeKindLabel(ev.kind);
      const fromLabel = actorDisplayName(ev.from_node, snap);
      const toLabel = actorDisplayName(ev.to_node, snap);
      const routeText = `${fromLabel} → ${toLabel}`;
      const msgText = ev.label ? `${routeText} · ${ev.label}` : routeText;
      const edgeId = `actual::${ev.from_node}::${ev.to_node}::${ev.kind}`;
      const hasEdge = graph.edges.some((e) => e.id === edgeId);
      return `<div class="graph-ticker-row">
        <time class="graph-ticker-time">${esc(fmtTime(ev.created_at))}</time>
        <span class="graph-ticker-kind badge ${edgeKindCssClass(ev.kind)}">${esc(kindLabel)}</span>
        <span class="graph-ticker-msg" title="${esc(msgText)}">
          <strong style="color:${esc(actorColor)}">${esc(fromLabel)}</strong>
          <span class="graph-ticker-arrow">→</span>
          <span>${esc(toLabel)}</span>
          ${ev.label ? `<span class="graph-ticker-note">· ${esc(ev.label)}</span>` : ""}
        </span>
        <span class="graph-ticker-meta">
          ${ev.seq ? `<button ${buttonAttrs("scroll-seq", "md-seq-ref")} data-seq="${esc(ev.seq)}">#${esc(ev.seq)} ↗</button>`
            : hasEdge ? `<button ${buttonAttrs("select-graph-edge", "link-btn graph-ticker-edge-btn")} data-edge-id="${esc(edgeId)}">${tr("定位", "Focus")}</button>`
            : `<span class="muted">-</span>`}
        </span>
      </div>`;
    })
    .join("");
  return `<div class="graph-event-ticker" aria-label="${tr("近期事件带", "Recent events")}">
    <div class="graph-ticker-rows">${rowsHtml}</div>
    ${total > 3 ? `<div class="graph-ticker-foot"><span class="muted">${tr(`最近 ${recent.length} / ${total} 条真实轨迹`, `Latest ${recent.length} of ${total} events`)}</span><button ${buttonAttrs("set-flow-section", "link-btn")} data-section="timeline">${tr("完整时间线 ›", "Full timeline ›")}</button></div>` : ""}
  </div>`;
}

function computeGraphCanvasRender(snap: DashboardSnapshot) {
  const source = snap.dispatch_graph!;
  const replaying = state.graphReplayCount !== null;
  const graph = replaying ? projectDispatchReplay(source, state.graphReplayCount!) : source;
  const event = replaying ? graph.timeline.at(-1) : undefined;
  const running = new Set(replaying ? event ? [event.to_node] : [] : snap.workers.filter((w) => w.state === "working").map((w) => w.name));
  if (!replaying) {
    if (snap.swarm?.status !== "active") running.clear();
    for (const x of runningNativeMembers(snap)) running.add(`native:${x.id}`);
  }
  const liveEdges = new Set(graph.edges.filter((edge) => {
    if (edge.mode !== "actual" || !running.has(edge.to)) return false;
    if (event) return graphEventKey(edge.from, edge.to, edge.kind) === graphEventKey(event.from_node, event.to_node, event.kind);
    if (edge.to.startsWith("native:")) return true;
    const worker = snap.workers.find((w) => w.name === edge.to);
    return !source.backfilled && worker?.latest_turn?.status === "running" && edge.seq != null &&
      edge.seq === worker.latest_turn.trigger_seq && (edge.kind === "dispatch" || edge.kind === "handoff");
  }).map((edge) => edge.id));
  const mode = replaying ? "actual" : state.graphFilterMode;
  const selectedNode = state.selectedGraphNodeId
    ? graph.nodes.find((n) => n.id === state.selectedGraphNodeId) ?? null
    : null;
  const selectedEdge =
    !selectedNode && state.selectedGraphEdgeId
      ? graph.edges.find((e) => e.id === state.selectedGraphEdgeId && (mode === "all" || e.mode === mode)) ?? null
      : null;
  const entryTags = buildGraphEntryTags(snap, graph, replaying);
  const workerActivities = buildGraphWorkerActivities(snap, replaying);
  const animated = !isGraphMotionReduced();
  return { source, replaying, graph, event, running, liveEdges, mode, selectedNode, selectedEdge, entryTags, workerActivities, animated };
}

function renderGraph(snap: DashboardSnapshot): string {
  if (!snap.dispatch_graph) return `<div class="panel-card muted">${tr("暂无协同记录。", "No collaboration recorded yet.")}</div>`;
  const { source, replaying, graph, event, running, liveEdges, mode, selectedNode, selectedEdge, entryTags, workerActivities, animated } = computeGraphCanvasRender(snap);
  const s = source.summary;
  const filterBtn = (filterMode: GraphFilterMode, label: string) =>
    `<button type="button" class="filter-pill ${state.graphFilterMode === filterMode ? "active" : ""}" data-action="set-graph-filter" data-graph-filter="${filterMode}" aria-pressed="${state.graphFilterMode === filterMode}">${label}</button>`;
  const densityBtn = (density: GraphDensityMode, label: string) =>
    `<button type="button" class="filter-pill ${state.graphDensityMode === density ? "active" : ""}" data-action="set-graph-density" data-graph-density="${density}" aria-pressed="${state.graphDensityMode === density}">${label}</button>`;

  let inspectorHtml = "";
  if (selectedNode) {
    const inEdges = graph.edges.filter((e) => e.to === selectedNode.id && (mode === "all" || e.mode === mode));
    const outEdges = graph.edges.filter((e) => e.from === selectedNode.id && (mode === "all" || e.mode === mode));
    const formatEdgeChip = (e: typeof graph.edges[number], dir: "in" | "out") => {
      const peerLabel = dir === "in" ? actorDisplayName(e.from, snap) : actorDisplayName(e.to, snap);
      return `<button type="button" class="graph-io-chip badge ${edgeKindCssClass(e.kind)}" data-action="select-graph-edge" data-edge-id="${esc(e.id)}">${dir === "in" ? `${esc(peerLabel)} →` : `→ ${esc(peerLabel)}`} · ${esc(graphEdgeKindLabel(e.kind))}${e.mode === "planned" ? " (规划)" : ""}</button>`;
    };
    const selectedLabel = selectedNode.kind === "worker" ? actorDisplayName(selectedNode.id, snap) : selectedNode.label;
    inspectorHtml = `<aside class="graph-inspector" aria-label="${tr("节点详情检查器", "Node inspector")}">
      <div class="section-head">
        <div class="graph-inspector-title">
          <strong>${esc(selectedLabel)}</strong>
          ${selectedNode.kind === "worker" && selectedLabel !== `@${selectedNode.id}` ? `<span class="badge">@${esc(selectedNode.id)}</span>` : ""}
          <span class="badge">${esc(selectedNode.kind)} · ${selectedNode.native_state ? nativeStateLabel(selectedNode.native_state) : esc(selectedNode.state)}</span>
          ${selectedNode.policy_source ? `<span class="layer-pill ${policyLayerBadgeClass(selectedNode.policy_source)}">${esc(policyLayerLabel(selectedNode.policy_source))}</span>` : ""}
        </div>
        <div class="graph-inspector-actions">
          ${
            selectedNode.native_execution_id
              ? `<button ${buttonAttrs("open-native-detail", "btn btn-primary btn-sm-pad")} data-native-id="${esc(selectedNode.native_execution_id)}">${tr("查看原生执行", "View native run")} ↗</button>`
              : selectedNode.kind === "worker"
              ? `<button ${buttonAttrs("jump-worker", "btn btn-primary btn-sm-pad")} data-worker="${esc(selectedNode.id)}">${tr("跳转会话 ↗", "Open session ↗")}</button>`
              : ""
          }
          <button ${buttonAttrs("graph-clear-selection")} aria-label="${tr("关闭检查器", "Close inspector")}">×</button>
        </div>
      </div>
      <div class="kv-grid">
        <div class="kv-cell"><span class="kv-label">${tr("调度身份:", "Identity:")}</span><span class="kv-val">${esc(selectedNode.identity_id || "-")}</span></div>
        <div class="kv-cell"><span class="kv-label">${tr("后端/模型:", "Backend / model:")}</span><span class="kv-val">${esc(selectedNode.native_host ? nativeHostLabel(selectedNode.native_host) : selectedNode.backend || "-")}${selectedNode.model ? ` / ${esc(selectedNode.model)}` : ""}</span></div>
        <div class="kv-cell"><span class="kv-label">${tr("工作区:", "Workspace:")}</span><span class="kv-val">${esc(selectedNode.worktree_branch || selectedNode.workspace_mode || "-")}</span></div>
        <div class="kv-cell"><span class="kv-label">${tr("消耗/审校:", "Usage / review:")}</span><span class="kv-val">${selectedNode.kind === "native" ? (selectedNode.total_tokens == null ? tr("用量未知", "Usage unknown") : `${esc(selectedNode.total_tokens.toLocaleString("en-US"))} tokens`) : `${esc(selectedNode.turns ?? 0)} ${tr("轮", "turns")} · ${esc(fmtCompactTokens(selectedNode.total_tokens ?? 0))} tokens`}${selectedNode.review_status ? ` · ${esc(selectedNode.review_status)}` : ""}</span></div>
      </div>
      <div class="graph-io-rows">
        <div><span class="muted">${tr("入边", "Inbound")} (${inEdges.length}):</span> ${inEdges.length > 0 ? inEdges.map((e) => formatEdgeChip(e, "in")).join(" ") : `<span class="muted">${tr("无", "None")}</span>`}</div>
        <div><span class="muted">${tr("出边", "Outbound")} (${outEdges.length}):</span> ${outEdges.length > 0 ? outEdges.map((e) => formatEdgeChip(e, "out")).join(" ") : `<span class="muted">${tr("无", "None")}</span>`}</div>
      </div>
    </aside>`;
  } else if (selectedEdge) {
    inspectorHtml = `<aside class="graph-inspector" aria-label="${tr("连线详情检查器", "Edge inspector")}">
      <div class="section-head">
        <div class="graph-inspector-title">
          <strong><button ${buttonAttrs("select-graph-node", "link-btn graph-node-jump")} data-node-id="${esc(selectedEdge.from)}">${esc(actorDisplayName(selectedEdge.from, snap))}</button> → <button ${buttonAttrs("select-graph-node", "link-btn graph-node-jump")} data-node-id="${esc(selectedEdge.to)}">${esc(actorDisplayName(selectedEdge.to, snap))}</button></strong>
          <span class="badge ${edgeKindCssClass(selectedEdge.kind)}">${esc(graphEdgeKindLabel(selectedEdge.kind))}</span>
          <span class="badge">${selectedEdge.mode === "planned" ? tr("预规划连线", "Planned") : `${tr("实际发生", "Actual")} ×${selectedEdge.count}`}</span>
          ${selectedEdge.source_layer ? `<span class="layer-pill ${policyLayerBadgeClass(selectedEdge.source_layer)}">${esc(policyLayerShortLabel(selectedEdge.source_layer))}</span>` : ""}
        </div>
        <div class="graph-inspector-actions">
          ${
            selectedEdge.seq
              ? `<button ${buttonAttrs("scroll-seq", "btn btn-primary btn-sm-pad")} data-seq="${selectedEdge.seq}">${tr(`定位群聊 #${selectedEdge.seq} ↗`, `Locate #${selectedEdge.seq} ↗`)}</button>`
              : ""
          }
          <button ${buttonAttrs("graph-clear-selection")} aria-label="${tr("关闭检查器", "Close inspector")}">×</button>
        </div>
      </div>
      <div class="muted graph-inspector-note">${esc(selectedEdge.label || tr("无附加说明", "No additional notes"))}${selectedEdge.created_at ? ` · ${fmtTime(selectedEdge.created_at)}` : ""}</div>
    </aside>`;
  }

  const total = source.timeline.length;
  const activeCount = snap.swarm?.status === "active" ? snap.workers.filter((w) => w.state === "working").length + runningNativeMembers(snap).length : 0;
  const memberCount = s.worker_count + nativeMembers(snap).length;
  const status = replaying ? tr("事件回放", "Event replay") : source.backfilled ? tr("历史重建", "Reconstructed history")
    : isReadOnly() ? tr("历史记录", "Recorded history") : tr("实时更新", "Live updates");
  const focusChipLabel = selectedNode
    ? (getLanguage() === "en"
        ? `Focus ${selectedNode.kind === "worker" ? actorDisplayName(selectedNode.id, snap) : selectedNode.label}`
        : `聚焦 ${selectedNode.kind === "worker" ? actorDisplayName(selectedNode.id, snap) : selectedNode.id === "coordinator" ? "主会话" : selectedNode.label}`)
    : selectedEdge
      ? (getLanguage() === "en"
          ? `Focus ${actorDisplayName(selectedEdge.from, snap)} → ${actorDisplayName(selectedEdge.to, snap)}`
          : `聚焦 ${actorDisplayName(selectedEdge.from, snap)} → ${actorDisplayName(selectedEdge.to, snap)}`)
      : "";
  const zoomPct = Math.round(state.graphZoom * 100);
  const stageProgress = computeGraphStageProgress(snap, graph, source, replaying);

  return `<section class="flow-graph">
    <div class="panel-card graph-stage-card">
      <header class="graph-command-bar">
        <div class="graph-title-wrap">
          <span class="graph-caption">${tr("DISPATCH NEURAL MESH · 本轮调度脉络", "DISPATCH NEURAL MESH")}</span>
          <div class="graph-title-row">
            <h2>${tr("协同脉络", "Collaboration")}</h2>
            <span class="graph-source${status === tr("实时更新", "Live updates") && activeCount ? " is-live" : ""}"><i></i>${status}</span>
          </div>
        </div>
        <div class="graph-controls">
          ${replaying ? `<div class="graph-replay-label">${tr("事件回放", "Replay")} <b>${graph.timeline.length} / ${total}</b></div>`
            : `<div class="filter-pills" role="group" aria-label="${tr("显示连线", "Show connections")}">
              ${filterBtn("actual", tr("实际", "Actual"))}${filterBtn("all", tr("叠加", "Overlay"))}${filterBtn("planned", tr("规划", "Planned"))}</div>
              <div class="filter-pills graph-density-pills" role="group" aria-label="${tr("节点密度", "Node density")}">
              ${densityBtn("auto", tr("自动", "Auto"))}${densityBtn("card", tr("卡片", "Cards"))}${densityBtn("pill", tr("胶囊", "Pills"))}</div>`}
          <div class="graph-player">
            ${total ? `<button ${buttonAttrs("graph-replay")}>${graphReplayTimer !== null ? tr("Ⅱ 暂停", "Ⅱ Pause") : replaying && graph.timeline.length < total ? tr("▷ 继续", "▷ Resume") : tr("▷ 回放", "▷ Replay")}</button>` : ""}
            ${replaying ? `<button ${buttonAttrs("graph-step")} ${graph.timeline.length >= total ? "disabled" : ""}>${tr("下一步", "Step")}</button><button ${buttonAttrs("graph-replay-exit")}>${tr("退出", "Exit")}</button>` : ""}
          </div>
        </div>
      </header>
      <div class="graph-hud-strip" aria-label="${replaying ? tr("回放遥测条", "Replay telemetry") : tr("本轮概况", "Wave overview")}">
        ${
          replaying
            ? `<div class="graph-hud-event">
                ${
                  event
                    ? `<span class="badge ${edgeKindCssClass(event.kind)}">${event.native_kind ? esc(nativeEventLabel(event)) : getLanguage() === "en" ? esc(event.kind.replaceAll("_", " ")) : esc(graphEdgeKindLabel(event.kind))}</span>
                      <span class="graph-event-route">${esc(actorDisplayName(event.from_node, snap))} → ${esc(actorDisplayName(event.to_node, snap))}</span>
                      ${event.seq ? `<button class="md-seq-ref" type="button" data-action="scroll-seq" data-seq="${esc(event.seq)}">#${esc(event.seq)} ↗</button>` : ""}
                      <time class="muted">${esc(fmtTime(event.created_at))}</time>`
                    : `<span class="muted">${tr("从本轮第一条记录开始", "Starting at the first recorded event")}</span>`
                }
              </div>
              <div class="graph-hud-scrubber">
                <input type="range" class="graph-replay-range" data-graph-scrub min="0" max="${total}" value="${graph.timeline.length}" aria-label="${tr("拖动回放进度", "Scrub replay progress")}" />
                <span class="graph-scrub-count">${graph.timeline.length} / ${total}</span>
                <div class="graph-progress-track" aria-hidden="true"><div class="graph-progress-fill" style="width:${stageProgress.pct}%"></div></div>
              </div>`
            : `<div class="graph-hud-kpis">
                <span class="kpi-cell ${activeCount > 0 ? "is-active" : ""}"><b>${activeCount}</b><i>${tr("ACTIVE 执行中", "ACTIVE")}</i></span>
                <span class="kpi-cell ${s.pending_review_count > 0 ? "is-warn" : ""}"><b>${s.pending_review_count}</b><i>${tr("待审 REVIEW", "REVIEW")}</i></span>
                <span class="kpi-cell"><b>${memberCount}</b><i>${tr("成员 AGENTS", "AGENTS")}</i></span>
                <span class="kpi-cell"><b>${total}</b><i>${tr("记录 EVENTS", "EVENTS")}</i></span>
                <span class="kpi-cell ${s.review_pass_count > 0 ? "is-ok" : ""}"><b>${s.review_pass_count}</b><i>${tr("通过 PASS", "PASS")}</i></span>
                ${s.review_fail_count > 0 ? `<span class="kpi-cell is-err"><b>${s.review_fail_count}</b><i>${tr("打回 FAIL", "FAIL")}</i></span>` : ""}
                <span class="kpi-cell ${s.merge_count > 0 ? "is-ok" : ""}"><b>${s.merge_count}</b><i>${tr("合并 MERGED", "MERGED")}</i></span>
              </div>
              <div class="graph-stage-progress">
                <span class="graph-stage-label">${stageProgress.label}</span>
                <div class="graph-progress-track" aria-hidden="true"><div class="graph-progress-fill" style="width:${stageProgress.pct}%"></div></div>
              </div>`
        }
      </div>
      <div class="graph-canvas-shell${inspectorHtml ? " has-inspector" : ""}">
        <div class="graph-canvas-viewport">
          <span class="graph-corner graph-corner-tl" aria-hidden="true"></span>
          <span class="graph-corner graph-corner-tr" aria-hidden="true"></span>
          <span class="graph-corner graph-corner-bl" aria-hidden="true"></span>
          <span class="graph-corner graph-corner-br" aria-hidden="true"></span>
          <div class="graph-canvas-hud-top">
            ${focusChipLabel ? `<button ${buttonAttrs("graph-clear-selection", "graph-focus-chip")} title="${tr("清除聚焦", "Clear focus")}"><span>${esc(focusChipLabel)}</span><span class="graph-focus-clear">× ${tr("清除", "Clear")}</span></button>` : `<span aria-hidden="true"></span>`}
            <div class="graph-viewport-hud" role="group" aria-label="${tr("画布缩放控制", "Canvas zoom controls")}">
              <button type="button" data-action="graph-zoom-out" title="${tr("缩小", "Zoom out")}" aria-label="${tr("缩小", "Zoom out")}">−</button>
              <button type="button" data-action="graph-zoom-reset" title="${tr("重置为 100%", "Reset zoom to 100%")}">${zoomPct}%</button>
              <button type="button" data-action="graph-zoom-in" title="${tr("放大", "Zoom in")}" aria-label="${tr("放大", "Zoom in")}">+</button>
              <button type="button" data-action="graph-zoom-fit" aria-pressed="${state.graphFitMode}" title="${tr("自适应视口", "Fit to viewport")}">${tr("适应", "Fit")}</button>
            </div>
          </div>
          <div class="graph-canvas-wrap" tabindex="0" aria-label="${tr("协同画布，可滚动或拖拽查看", "Scrollable and pannable collaboration canvas")}">
            ${renderDispatchGraphSvg(graph, {
              filterMode: mode,
              selectedNodeId: selectedNode?.id,
              selectedEdgeId: selectedEdge?.id,
              activeEdgeIds: liveEdges,
              pulseNodeIds: running,
              zoom: state.graphZoom,
              density: state.graphDensityMode,
              animated,
              replaying,
              baseBranch: snap.swarm?.base_branch ?? null,
              entryTags,
              workerActivities,
              reserveEdges: replaying ? source.edges : undefined,
            })}
          </div>
          <div class="graph-hint-pill" aria-hidden="true">${tr("悬停或聚焦节点突出对应链路 · 点击胶囊查看详情 · 拖拽可平移", "Hover or focus to highlight route · Click node/edge to inspect · Drag to pan")}</div>
        </div>
        ${inspectorHtml}
      </div>
      ${renderGraphEventTickerHtml(graph, snap, replaying, total)}
      <div class="graph-legend">
        <span><i class="legend-line" style="background:var(--graph-mesh-cyan);"></i>${tr("派发 / 交接", "Dispatch / handoff")}</span>
        <span><i class="legend-line" style="background:var(--graph-mesh-ok);"></i>${tr("通过 / 合并", "Accept / merge")}</span>
        <span><i class="legend-line" style="background:var(--graph-mesh-warn);"></i>${tr("审校 / 切换", "Review / switch")}</span>
        <span><i class="legend-line" style="background:var(--graph-mesh-err);"></i>${tr("打回", "Returned")}</span>
        <span><i class="legend-line" style="background:var(--graph-mesh-violet);"></i>${tr("依赖 / 汇报", "Depends / reports")}</span>
        <span><i class="legend-line is-dashed"></i>${tr("规划", "Planned")}</span>
        ${mode !== "planned" ? `<span><i class="legend-line is-guide"></i>${tr("汇聚指引（非合并记录）", "Convergence guide (no merge recorded)")}</span>` : ""}
        <button ${buttonAttrs("go-settings", "link-btn graph-settings-link")}>${tr("配置拓扑 ›", "Configure topology ›")}</button>
      </div>
    </div>
  </section>`;
}

function renderFloatingTeamDock(snap: DashboardSnapshot, global: boolean): string {
  const children = nativeMembers(snap);
  const count = snap.workers.length + children.length;
  if (global || state.activeTab === "board" || !snap.swarm || !count) return "";
  const workers = snap.workers;
  const workingCount = snap.swarm.status === "active" ? workers.filter((w) => w.state === "working").length + runningNativeMembers(snap).length : 0;
  const avatar = (x: typeof children[number], size: number) => renderEmployeeAvatarSvg({
    backend: x.host === "antigravity" || x.host === "gemini-app" ? "agy" : x.host, model: x.actual_model ?? x.requested_model, name: x.name, size, animated: false,
  });
  const hasBottomComposer = state.activeTab === "detail" && state.workerDetailOpen && state.detailViewMode === "chat";
  const extraCount = Math.max(0, count - 4);
  const dups = duplicateWorkerDisplayNames(workers, snap.staff_roster);
  const stack = workers
    .slice(0, 4)
    .map((w) =>
      renderEmployeeAvatarSvg({
        backend: w.backend,
        avatar: workerAvatarId(w, snap.staff_roster),
        model: w.model,
        name: workerDisplayName(w, snap.staff_roster),
        role: w.role,
        size: 22,
        animated: false,
      }),
    )
    .join("") + children.slice(0, Math.max(0, 4 - workers.length)).map((x) => avatar(x, 22)).join("");
  const metaText =
    workingCount > 0
      ? tr(`${workingCount} 运行中`, `${workingCount} running`)
      : snap.swarm.status === "done"
        ? tr("已完成", "done")
        : tr("待命中", "idle");
  const popover = state.teamDockOpen
    ? `<section class="team-dock-popover" role="dialog" aria-label="${tr("团队成员", "Team members")}">
        <header class="team-dock-head">
          <span>${esc(count)} ${tr("位团队成员", "team members")}</span>
          <button ${buttonAttrs("close-team-dock", "btn btn-icon")} aria-label="${esc(t("cancel"))}">×</button>
        </header>
        <div class="team-dock-list">
          ${workers
            .map((w) => {
              const model = w.model ?? snap.effective_defaults[w.backend]?.model ?? "CLI";
              const roleText = w.identity_id ?? w.role;
              const statusText =
                w.state === "working"
                  ? t("running")
                  : w.state === "waiting"
                    ? t("idle")
                    : t(w.state);
              return `<button type="button" class="team-dock-row ${state.selectedWorkerName === w.name ? "active" : ""}" data-action="dock-jump-worker" data-worker="${esc(w.name)}" title="${esc(workerTitleWithSeat(w, snap.staff_roster))}">
                ${renderEmployeeAvatarSvg({ backend: w.backend, avatar: workerAvatarId(w, snap.staff_roster), model: w.model, name: workerDisplayName(w, snap.staff_roster), role: w.role, size: 28, animated: false })}
                <span class="team-dock-copy">
                  <strong>${esc(workerHeadingLabel(w, snap.staff_roster, dups))}</strong>
                  <small>${esc(w.backend)} · ${esc(model)} · ${esc(roleText)}</small>
                </span>
                <span class="team-dock-state st-${esc(w.state)}">${esc(statusText)}</span>
              </button>`;
            })
            .join("")}
          ${children.map((x) => `<button ${buttonAttrs("open-native-detail", "team-dock-row")} data-native-id="${esc(x.id)}">
            ${avatar(x, 28)}<span class="team-dock-copy"><strong>${esc(x.name)}</strong><small>${tr("原生", "Native")} · ${esc(nativeHostLabel(x.host))}</small></span>
            <span class="team-dock-state">${nativeStateLabel(x.state)}</span></button>`).join("")}
        </div>
      </section>`
    : "";
  return `<div class="floating-team-dock ${hasBottomComposer ? "above-composer" : ""}">
    ${popover}
    <button ${buttonAttrs("toggle-team-dock", "team-dock-pill")} aria-expanded="${state.teamDockOpen}">
      <span class="team-dock-avatars" aria-hidden="true">${stack}${extraCount > 0 ? `<span class="team-dock-more">+${esc(extraCount)}</span>` : ""}</span>
      <span class="team-dock-label">${esc(count)} ${tr("位团队成员", "team members")}</span>
      <span class="team-dock-meta">${esc(metaText)}</span>
      <span class="team-dock-arrow" aria-hidden="true">${state.teamDockOpen ? "▾" : "▴"}</span>
    </button>
  </div>`;
}

function renderTeamDrawer(snap: DashboardSnapshot): string {
  if (!state.historyDrawerOpen) return "";
  const currentTeam = snap.team?.id;
  const otherTeams = (snap.teams ?? []).filter((entry) => entry.team.id !== currentTeam);
  return `<div class="drawer-scrim"><section class="panel-card team-drawer" role="dialog" aria-modal="true" aria-labelledby="team-drawer-title">
    <header class="section-head"><h2 id="team-drawer-title">${esc(t("switchTeam"))}</h2><button ${buttonAttrs("toggle-team-drawer", "btn btn-icon")} aria-label="${esc(t("cancel"))}">×</button></header>
    ${pendingHandoff ? `<div class="panel-card handoff-note"><p>${tr("宿主未接收团队上下文。可以复制后粘贴到主对话。", "The host did not receive the team context. Copy it into the main chat.")}</p><button ${buttonAttrs("copy-handoff", "btn")}>${esc(t("copyHandoff"))}</button></div>` : ""}
    ${renderTeamSummaryPreview(snap, { history: state.historyBrowsingMode, canManage: canManageCurrentTeam(snap), busy: teamBusy, newWaveOpen: state.newWaveFormOpen })}
    <section class="team-other" aria-labelledby="team-other-title">
      <h3 id="team-other-title">${tr("切换到其他团队", "Switch to another team")}</h3>
      <p class="muted">${otherTeams.length ? tr("只读回看不会改变本会话的团队关联。", "Viewing history does not change this chat’s team.") : tr("暂无其他团队。", "There are no other teams.")}</p>
      ${otherTeams.length ? `<div class="project-history-grid">${renderTeamCards(otherTeams, { busy: teamBusy, currentTeam: state.selectedTeamId, density: "rail", intent: "attach" })}</div>` : ""}
    </section>
  </section></div>`;
}

interface ScrollCapture {
  selector: string;
  scrollTop: number;
  scrollLeft: number;
  followBottom: boolean;
}

const ALL_SCROLL_SELECTORS = [
  ".tab-scroll-pane",
  ".employee-detail",
  ".flow-pane",
  ".campus-layout",
  ".campus-stage-card",
  ".campus-inspector",
  ".graph-canvas-wrap",
  ".mesh-tl-bars",
  ".team-drawer",
  ".team-dock-list",
  ".board-list",
  ".blackboard-list",
  ".chat-people",
  ".native-detail",
  ".candidate-drawer",
  ".staff-editor-modal",
] as const;

const ALL_SCROLL_SELECTOR = ALL_SCROLL_SELECTORS.join(", ");

function captureScrollPositions(): ScrollCapture[] {
  const captured: ScrollCapture[] = [];
  for (const selector of ALL_SCROLL_SELECTORS) {
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) continue;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 16;
    const followBottom = atBottom && selector === ".board-list";
    captured.push({ selector, scrollTop: el.scrollTop, scrollLeft: el.scrollLeft, followBottom });
  }
  return captured;
}

function applyScrollPositionsOnce(captured: ScrollCapture[]): void {
  isRestoringScroll = true;
  try {
    for (const item of captured) {
      const el = document.querySelector<HTMLElement>(item.selector);
      if (!el) continue;
      el.scrollTop = item.followBottom ? el.scrollHeight : item.scrollTop;
      el.scrollLeft = item.scrollLeft;
    }
  } finally {
    isRestoringScroll = false;
  }
}

function restoreScrollPositions(captured: ScrollCapture[], expectedPage: string): void {
  if (captured.length === 0) return;
  applyScrollPositionsOnce(captured);
  const stampAtRestore = lastUserScrollAt;
  window.requestAnimationFrame(() => {
    const root = document.getElementById(dashboardRootId);
    if (!root || root.dataset.page !== expectedPage) return;
    if (lastUserScrollAt !== stampAtRestore) return;
    applyScrollPositionsOnce(captured);
  });
}

interface SavedInputState {
  id: string;
  value: string;
  focused: boolean;
  selStart: number | null;
  selEnd: number | null;
}

function captureInputStates(ids: string[]): SavedInputState[] {
  const out: SavedInputState[] = [];
  for (const id of ids) {
    const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
    if (!el) continue;
    out.push({
      id,
      value: el.value,
      focused: document.activeElement === el,
      selStart: el.selectionStart,
      selEnd: el.selectionEnd,
    });
  }
  return out;
}

function restoreInputStates(saved: SavedInputState[]): void {
  for (const item of saved) {
    const el = document.getElementById(item.id) as HTMLInputElement | HTMLTextAreaElement | null;
    if (!el) continue;
    // Workflow inputs already render the current draft/run state. Restore
    // their caret only; old DOM text could mask a reload or workspace switch.
    if (!/^(?:team-dwf|dwf|dev-plan)-/.test(item.id)) el.value = item.value;
    if (el.tagName === "TEXTAREA") {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
    }
    if (item.focused && !el.disabled) {
      el.focus({ preventScroll: true });
      if (item.selStart !== null && item.selEnd !== null) {
        el.setSelectionRange(item.selStart, item.selEnd);
      }
    }
  }
}

function render(boardJumpSeq?: number): void {
  const root = document.getElementById(dashboardRootId);
  if (!root) return;
  const snap = state.snapshot;
  if (!snap) {
    root.innerHTML = `<div class="app-shell"><div class="panel-card">Loading Poly Swarm…</div></div>`;
    return;
  }
  const scroll = captureScrollPositions();
  const sameSwarm = root.dataset.renderedSwarm === (snap.swarm?.id ?? "");
  if (!sameSwarm) {
    nativeDetail = null;
    nativePageRequest = null;
    const planSwitchedToItsRun = Boolean(state.developmentPlanReceipt?.run_id && state.developmentPlanReceipt.run_id === snap.swarm?.id);
    state.deliverableWorkflow = null;
    state.deliverableWorkflowOpen = planSwitchedToItsRun;
    state.deliverableWorkflowLoading = false;
    state.deliverableWorkflowBusy = false;
    state.deliverableWorkflowDirty = false;
    state.deliverableWorkflowError = null;
    state.deliverableWorkflowAssignees = {};
    state.stepMaterialDrafts = {};
    state.deliverableWorkflowReturnReason = "";
    state.deliverableWorkflowContextOpen = false;
    state.deliverableWorkflowSelectedStep = null;
    if (planSwitchedToItsRun) {
      const conversationId = developmentPlanConversationId();
      if (conversationId) state.developmentPlanLoadedFor = developmentPlanContextKey(conversationId, snap.swarm?.id);
      state.developmentPlanMode = "multi";
    } else {
      state.developmentPlanDraft = null;
      state.developmentPlanReceipt = null;
      state.developmentPlanLoading = false;
      state.developmentPlanBusy = false;
      state.developmentPlanDirty = false;
      state.developmentPlanError = null;
      state.developmentPlanPreviewId = null;
      state.developmentPlanEvidence = "";
      state.developmentPlanRequestId = crypto.randomUUID();
      state.developmentPlanLoadedFor = null;
      state.developmentPlanMode = "legacy";
    }
  }
  const sameEmployee = sameSwarm && root.dataset.renderedWorker === state.selectedWorkerName;
  const sameEmployeeView = sameEmployee && root.dataset.renderedDetailMode === state.detailViewMode;
  const sameVendor = root.dataset.renderedVendor === state.selectedVendor;
  const saved = captureInputStates([
    ...(sameSwarm ? ["board-input", "board-search-input"] : []),
    ...(sameEmployee ? ["chat-reply-input"] : []),
    "staff-search", "archive-search", "archive-rename-input", "team-wave-title", "team-name-input", "candidate-reason", "candidate-resume",
    ...(root.dataset.candidateBackend === state.candidateBackend ? ["candidate-model", "candidate-effort"] : []),
    ...Array.from(root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      "input[type=text][id], input:not([type])[id], textarea[id]",
    )).map((element) => element.id),
  ]).filter((item) => !item.id.startsWith("candidate-") || (sameSwarm && root.dataset.candidateWorker === state.switchTargetWorker));
  root.dataset.renderedSwarm = snap.swarm?.id ?? "";
  root.dataset.renderedWorker = state.selectedWorkerName ?? "";
  root.dataset.renderedDetailMode = state.detailViewMode;
  root.dataset.renderedVendor = state.selectedVendor;
  root.dataset.candidateWorker = state.switchTargetWorker ?? "";
  root.dataset.candidateBackend = state.candidateBackend ?? "";
  const openDetails = [...root.querySelectorAll("details")].map((item) => item.open);
  const previousPage = root.dataset.page ?? "";
  closeMentionPopover();
  const global = currentSurface() === "global";
  const nativeSeat = snap.native?.executions.find((x) => x.id === nativeDetail?.id);
  if (global || !nativeSeat || nativeDetail?.wave !== snap.swarm?.id || nativeDetail?.host !== nativeSeat.host ||
    nativeDetail?.agent !== nativeSeat.agent_id) nativeDetail = null;
  if (nativeDetail?.mode === "chat" && !nativeDetail.failed && nativeSeat?.message_count && nativeSeat.message_count !== nativeDetail.loadedCount) {
    void loadNativeMessages(nativeDetail, nativeSeat.message_count);
  }
  const nativeViewKey = nativeDetail ? JSON.stringify([nativeDetail.id, nativeDetail.mode, nativeDetail.traceTurn]) : "";
  const sameNativeView = root.dataset.nativeView === nativeViewKey;
  root.dataset.nativeView = nativeViewKey;
  const page = global ? `${state.globalTab}:${state.globalHrSection}` : state.activeTab;
  root.dataset.page = page;
  const localBuildId = getBuildId();
  const readonly = !global && isReadOnly();
  const nav = (entries: readonly (readonly [string, string])[], current: string, data: string) =>
    `<nav class="top-nav" aria-label="${tr("导航", "Navigation")}">${entries.map(([id, key]) => `<button type="button" class="nav-tab ${current === id ? "active" : ""}" ${data}="${esc(id)}" aria-current="${current === id ? "page" : "false"}">${esc(t(key))}</button>`).join("")}</nav>`;
  const globalPillNav = `<nav class="global-pill-nav" aria-label="${esc(t("humanResources"))}">${([
    ["hr", "talentCampus", "campusShort", "🏢"],
    ["history", "projectArchive", "historyShort", "🗂"],
    ["settings", "hqSettings", "settingsShort", "⚙"],
  ] as const).map(([id, wideKey, narrowKey, icon]) => `<button type="button" class="global-pill-btn ${state.globalTab === id ? "active" : ""}" data-global-tab="${id}" aria-current="${state.globalTab === id ? "page" : "false"}"><span aria-hidden="true">${icon}</span><span class="label-wide">${esc(t(wideKey))}</span><span class="label-narrow">${esc(t(narrowKey))}</span></button>`).join("")}</nav>`;

  const globalOnlineCount = REAL_BACKENDS.filter((id) => {
    const cfg = snap.backend_configs?.[id];
    const h = snap.backends.find((b) => b.backend === id);
    return cfg?.enabled !== false && h?.installed === 1 && !(h.cooldown_until && h.cooldown_until > Date.now());
  }).length;
  const vendorSummaryRows = Object.values(snap.global_usage_by_vendor ?? {});
  const globalUsageRows = snap.global_usage_by_backend ?? [];
  const globalTotalTokens = vendorSummaryRows.length > 0
    ? vendorSummaryRows.reduce((s, r) => s + (r?.totals.total_tokens ?? 0), 0)
    : globalUsageRows.reduce((s, r) => s + r.total_tokens, 0);
  const globalTotalUsd = vendorSummaryRows.length > 0
    ? vendorSummaryRows.reduce((s, r) => s + ((r?.totals.priced_turns ?? 0) > 0 ? r!.totals.known_cost_usd : 0), 0)
    : globalUsageRows.reduce((s, r) => s + (r.priced_turns ? (r.known_cost_usd ?? 0) : 0), 0);
  const globalPriced = vendorSummaryRows.length > 0
    ? vendorSummaryRows.some((r) => (r?.totals.priced_turns ?? 0) > 0)
    : globalUsageRows.some((r) => (r.priced_turns ?? 0) > 0);
  const globalLivePill = `<span class="campus-live-pill"><i class="dot dot-ok" aria-hidden="true"></i><span>${esc(globalOnlineCount)}/${REAL_BACKENDS.length} ${esc(t("online"))} CLI</span><span>·</span><span>${esc(fmtCompactTokens(globalTotalTokens))} tokens</span>${globalPriced ? `<span>·</span><span>$${esc(globalTotalUsd.toFixed(2))}</span>` : ""}</span>`;
  const canBackToSession = canReturnToSessionFromGlobal(state);
  const liveWorkbench = global && !canBackToSession
    ? resolveLiveWorkbenchSwarm(snap, { selectedSwarmId: state.selectedSwarmId })
    : null;
  const enterBtn = (id: string, teamId?: string | null, title?: string | null) =>
    `<button ${buttonAttrs("enter-workbench", "btn btn-sm-pad btn-primary")} data-swarm-id="${esc(id)}"${teamId ? ` data-team-id="${esc(teamId)}"` : ""}${title ? ` title="${esc(title)}"` : ""}><span class="label-wide">${tr("进入实时工作台", "Enter live workbench")}</span><span class="label-narrow">${tr("工作台", "Workbench")}</span></button>`;

  const mainNav = global ? "" : nav([["detail","workbench"],["graph","flow"],["board","chat"],["usage","people"]], state.activeTab, "data-tab");
  const view = global
    ? state.globalTab === "history" ? renderGlobalHistory(snap, {
          query: state.archiveQuery,
          repoFilter: state.archiveRepoFilter,
          sort: state.archiveSort,
          viewMode: state.archiveViewMode,
          selectedConvId: state.selectedArchiveConvId,
          unassignedOpen: state.archiveUnassignedOpen,
          renamingConvId: state.archiveRenamingConvId,
          busy: teamBusy,
          canSendMessage: state.canSendMessage,
          canBackToSession,
          currentConversationId: state.conversationId,
          currentTeamId: state.selectedTeamId,
        })
      : state.globalTab === "settings" ? renderGlobalPreferences(snap, preferencesBusy, {
          editorDraft: state.customAgentEditorDraft,
          saving: state.customAgentSaving,
        })
      : state.globalHrSection === "companies" ? renderGlobalCompanies(snap, {
          selectedVendor: state.selectedVendor,
          companyFilterBackend: state.companyFilterBackend,
          companyEditorDraft: state.companyEditorDraft,
          selectedAgyCompany: state.selectedAgyCompany,
          agyCompanyDraft: state.agyCompanyDraft,
          agyCompanySaving: state.agyCompanySaving,
          agyCompanyModels: state.selectedAgyCompany ? state.agyCompanyModels[state.selectedAgyCompany] : undefined,
          savingBackends: state.savingBackends,
          backendModels: state.backendModels,
          modelsLoading: state.modelsLoading,
          draft: (id) => getEffectiveDraft(snap, id),
          saved: (id) => getSavedBackendConfig(snap, id),
          isDirty: (id) => isBackendDraftDirty(snap, id),
        })
      : renderGlobalStaff(snap, state.backendModels, state.staffFilter, state.staffQuery, state.modelsLoading, {
          teamFlow: effectiveTeamFlowProfile(snap),
          hostContext: snap.host_context ?? null,
          saving: state.teamFlowSaving,
          workflowSection: state.teamWorkflowView,
          deliverablePanel: state.teamWorkflowView === "deliverables" ? renderTeamWorkflowDefaultsPanel({
            teams: snap.teams ?? [],
            teamId: preferredTeamWorkflowId(snap),
            workflowId: state.teamWorkflowDefaultsWorkflowId,
            data: state.teamWorkflowDefaults,
            loading: state.teamWorkflowDefaultsLoading,
            busy: state.teamWorkflowDefaultsBusy,
            dirty: state.teamWorkflowDefaultsDirty,
            error: state.teamWorkflowDefaultsError,
            selectedStepId: state.teamWorkflowDefaultsSelectedStep,
          }) : "",
        })
    : state.activeTab === "detail" ? renderDetail(snap)
    : state.activeTab === "graph" ? renderFlow(snap)
    : state.activeTab === "board" ? renderBoard(snap)
    : snap.swarm ? renderSessionPeople(snap, isReadOnly()) : renderSessionEmptyCard(snap);

  const shellHtml = `<div class="app-shell mode-detail company-app ${global ? "is-global-surface" : ""}">
    <header class="topbar ${global ? "global-topbar" : ""}">
      <div class="brand-group">
        ${renderBrandLogoSvg()}<span class="brand-title">Poly Swarm</span>
        ${global ? globalPillNav : state.historyBrowsingMode ? `<span class="swarm-current-pill">${esc(snap.team?.name ?? snap.swarm?.title ?? t("projectHistory"))}</span>` : renderTeamSwitcher(snap, state.selectedTeamId, teamBusy)}
        <div class="brand-controls">
          ${global ? globalLivePill : ""}
          ${state.historyBrowsingMode
            ? `${snap.swarm?.status === "active" ? enterBtn(snap.swarm.id, snap.swarm.team_id) : ""}<button ${buttonAttrs("exit-history-mode")}>${state.historyFromGlobal ? tr("← 返回历史", "← Back to history") : esc(t("backSession"))}</button>`
            : global
              ? canBackToSession
                ? `<button ${buttonAttrs("back-session")}><span class="label-wide">${esc(t("backSession"))}</span><span class="label-narrow">${esc(t("backShort"))}</span></button>`
                : liveWorkbench ? enterBtn(liveWorkbench.swarmId, liveWorkbench.teamId, liveWorkbench.title) : ""
              : `<button ${buttonAttrs("go-global-hr")}>${esc(t("globalHr"))}</button>`}
          <button ${buttonAttrs("toggle-language")} aria-label="${esc(t("language"))}">${getLanguage() === "en" ? "EN / 中" : "中 / EN"}</button>
          <button ${buttonAttrs("refresh-now", "btn btn-icon")} title="${esc(t("refresh"))}">↻</button>
        </div>
      </div>${mainNav}
    </header>
    ${(() => {
      const mismatch = formatBuildMismatchBanner(snap.ui_build_id, localBuildId);
      return mismatch ? `<div class="update-banner" role="status">${esc(mismatch)}</div>` : "";
    })()}
    ${readonly ? `<div class="readonly-banner">${esc(t("readonly"))}${snap.read_only_reason ? ` · ${esc(snap.read_only_reason)}` : ""}</div>` : ""}
    ${view}${nativeDetail ? renderNativeDetail(snap, nativeDetail.id, readonly, nativePageRequest?.id === nativeDetail.id, nativeDetail, state.expandedKeys) : ""}${renderTeamDrawer(snap)}${renderCandidateDrawer()}${renderStaffEditorModal({
      draft: state.staffEditorDraft,
      catalog: state.backendModels,
      busy: state.staffSaving,
      loadingModels: state.modelsLoading,
      agyCompanies: snap.agy_companies,
      companies: snap.companies,
      customAgents: snap.custom_agents,
      agyCompanyModels: state.staffEditorDraft?.company_id ? state.agyCompanyModels[state.staffEditorDraft.company_id] : undefined,
      identities: snap.dispatch_policy?.identities,
    })}${renderAgyCompanyImport({
      open: state.agyImportOpen, loading: state.agyImportLoading, failed: state.agyImportFailed,
      saving: state.agyCompanySaving, accounts: state.agyImportAccounts, companies: snap.agy_companies ?? [],
      picked: state.agyImportPicked,
    })}${renderAdvancedRulesModal(
      snap,
      { ...state, draft: (id) => getEffectiveDraft(snap, id), saved: (id) => getSavedBackendConfig(snap, id), isDirty: (id) => isBackendDraftDirty(snap, id) },
      global && state.globalTab === "hr" && state.advancedRulesOpen,
    )}${renderFloatingTeamDock(snap, global)}${state.toast ? `<div class="toast" role="status">${esc(state.toast)}</div>` : ""}
  </div>`;
  root.innerHTML = shellHtml;
  syncGraphFitToDom();
  ensureGraphViewportObserver();
  state.lastRenderDigest = computeRenderDigest();
  bindDomEvents();
  restoreInputStates(saved);
  updateComposerWorkingHint();
  hydrateBoardImages(snap.swarm?.id);
  if (previousPage === page && (global || sameSwarm)) {
    root.querySelectorAll("details").forEach((item, i) => { if (openDetails[i] !== undefined) item.open = openDetails[i]!; });
    let filteredScroll = sameEmployeeView ? scroll : scroll.filter(({ selector }) => selector !== ".employee-detail");
    if (!sameNativeView) filteredScroll = filteredScroll.filter(({ selector }) => selector !== ".native-detail");
    if (boardJumpSeq !== undefined) filteredScroll = filteredScroll.filter(({ selector }) => selector !== ".board-list");
    if (global && page === "hr:companies" && !sameVendor) {
      filteredScroll = filteredScroll.filter(({ selector }) => selector !== ".campus-inspector");
    }
    restoreScrollPositions(filteredScroll, page);
  }
  const board = document.querySelector<HTMLElement>(".board-list");
  if (board && boardJumpSeq !== undefined) {
    const target = board.querySelector<HTMLElement>(`.board-item[data-seq="${boardJumpSeq}"]`);
    if (target) {
      target.focus({ preventScroll: true });
      board.scrollTop += target.getBoundingClientRect().top - board.getBoundingClientRect().top - 8;
    }
  } else if (board && (!sameSwarm || previousPage !== page)) {
    board.scrollTop = board.scrollHeight;
  }
}

async function sendWorkerFollowUp(workerName: string): Promise<void> {
  if (isReadOnly()) {
    showToast(t("readonly"));
    return;
  }
  const swarmId = state.snapshot?.swarm?.id;
  const inp = document.getElementById("chat-reply-input") as
    | HTMLInputElement
    | HTMLTextAreaElement
    | null;
  const raw = inp?.value.trim();
  if (!raw || !swarmId) return;

  const escaped = workerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hasMention = new RegExp(`(?:^|[^a-zA-Z0-9._-])@${escaped}(?=$|[\\s,:：])`, "i").test(raw);
  const outgoing = hasMention ? raw : `@${workerName} ${raw}`;
  const workerSummary = state.snapshot?.workers.find((x) => x.name === workerName);
  const ch = workerSummary?.channels[0] || "main";

  try {
    await callBackendTool(
      "app_board_post",
      { swarm_id: swarmId, text: outgoing, channel: ch },
      { method: "POST", url: "/api/board" },
    );
    if (inp) {
      inp.value = "";
      inp.style.height = "auto";
    }
    showToast(`已发送给 @${workerName}`);
    await refreshDashboard();
  } catch (err) {
    showToast(`发送失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function submitRepairRecovery(btn: HTMLButtonElement): Promise<void> {
  if (isReadOnly()) {
    showToast(t("readonly"));
    return;
  }
  const swarmId = state.snapshot?.swarm?.id;
  const form = btn.closest<HTMLElement>("[data-repair-form]");
  const recipient = (btn.dataset.worker || form?.dataset.worker || "").trim();
  if (!swarmId || !form || !recipient) return;
  const readField = (name: string): string =>
    (form.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`[data-repair-field="${name}"]`)?.value ?? "").trim();
  const focusField = (name: string): void => {
    form.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`[data-repair-field="${name}"]`)?.focus();
  };
  const findingId = readField("finding_id");
  const violatedRule = readField("violated_rule");
  const blockedCounterexample = readField("blocked_counterexample");
  const preservedPositiveCase = readField("preserved_positive_case");
  const reverification = readField("reverification");
  const constraints = readField("constraints");
  const missing: Array<[string, string]> = [
    ["finding_id", "Finding-ID"],
    ["violated_rule", tr("失守规则", "Violated rule")],
    ["blocked_counterexample", tr("应拦反例", "Blocked counterexample")],
    ["preserved_positive_case", tr("应保正例", "Preserved positive case")],
    ["reverification", tr("复验方式", "Re-verification")],
  ];
  const values: Record<string, string> = {
    finding_id: findingId,
    violated_rule: violatedRule,
    blocked_counterexample: blockedCounterexample,
    preserved_positive_case: preservedPositiveCase,
    reverification: reverification,
  };
  const firstMissing = missing.find(([key]) => !values[key]);
  if (firstMissing) {
    focusField(firstMissing[0]);
    showToast(tr(`请填写必填字段：${firstMissing[1]}`, `Fill required field: ${firstMissing[1]}`));
    return;
  }
  const targetSha = (form.dataset.targetSha || "").trim();
  const verdictSeq = Number(form.dataset.verdictSeq || "0");
  const channel = (form.dataset.channel || "main").trim() || "main";
  btn.disabled = true;
  try {
    const res = await callBackendTool<{ woken?: string[]; repair_dispatch?: RepairRecoveryDispatchResult[] }>(
      "app_board_post",
      {
        swarm_id: swarmId,
        text: "",
        channel,
        repair_recovery: {
          recipient,
          target_sha: targetSha,
          verdict_seq: verdictSeq,
          finding_id: findingId,
          violated_rule: violatedRule,
          blocked_counterexample: blockedCounterexample,
          preserved_positive_case: preservedPositiveCase,
          reverification,
          ...(constraints ? { constraints } : {}),
        },
      },
      { method: "POST", url: "/api/board" },
    );
    const dispatch = res?.repair_dispatch?.find((d) => d.author === recipient);
    if (dispatch?.status === "scheduled" || res?.woken?.includes(recipient)) {
      showToast(tr(`已发送定向返修单并唤醒 @${recipient}`, `Dispatched bound repair and woke @${recipient}`));
    } else if (dispatch) {
      showToast(tr(`未唤醒 @${recipient}: ${dispatch.reason}`, `Blocked @${recipient}: ${dispatch.reason}`));
    } else {
      showToast(tr(`已提交针对 @${recipient} 的返修单`, `Submitted repair brief for @${recipient}`));
    }
    await refreshDashboard();
  } catch (err) {
    showToast(tr(`定向返修发送失败: ${err instanceof Error ? err.message : String(err)}`, `Repair dispatch failed: ${err instanceof Error ? err.message : String(err)}`));
  } finally {
    btn.disabled = false;
  }
}

async function postBoardMessage(interruptRunning = false): Promise<void> {
  if (isReadOnly()) {
    showToast(t("readonly"));
    return;
  }
  const swarmId = state.snapshot?.swarm?.id;
  const inp = document.getElementById("board-input") as
    | HTMLInputElement
    | HTMLTextAreaElement
    | null;
  const text = inp?.value.trim();
  if (!text || !swarmId) return;
  const ch = state.boardChannelFilter === "*" ? "main" : state.boardChannelFilter;
  const suppressWake = interruptRunning ? false : state.silentPost;
  try {
    const res = await callBackendTool<{ interrupted?: string[] }>(
      "app_board_post",
      {
        swarm_id: swarmId,
        text,
        channel: ch,
        suppress_wake: suppressWake,
        ...(interruptRunning ? { interrupt_running: true } : {}),
      },
      { method: "POST", url: "/api/board" },
    );
    if (inp) {
      inp.value = "";
      inp.style.height = "auto";
    }
    closeMentionPopover();
    updateComposerWorkingHint();
    const interrupted = Array.isArray(res?.interrupted) ? res.interrupted : [];
    showToast(
      interrupted.length > 0
        ? tr(
            `已中止旧轮并改派: ${interrupted.map((n) => `@${n}`).join(", ")}`,
            `Interrupted and redirected: ${interrupted.map((n) => `@${n}`).join(", ")}`,
          )
        : tr("已发送到群聊", "Posted to chat"),
    );
    await refreshDashboard();
  } catch (err) {
    showToast(`发送失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function closeMentionPopover(): void {
  mentionPopup.open = false;
  mentionPopup.trigger = null;
  mentionPopup.items = [];
  mentionPopup.activeIndex = 0;
  const pop = document.getElementById("mention-popover");
  if (pop) {
    pop.classList.add("hidden");
    pop.innerHTML = "";
  }
}

function renderMentionPopover(): void {
  const pop = document.getElementById("mention-popover");
  if (!pop) return;
  if (!mentionPopup.open || mentionPopup.items.length === 0) {
    pop.classList.add("hidden");
    pop.innerHTML = "";
    return;
  }

  pop.classList.remove("hidden");
  const rowsHtml = mentionPopup.items
    .map((item, idx) => {
      const active = idx === mentionPopup.activeIndex;
      const worker = state.snapshot?.workers.find((w) => `@${w.name}` === item.insertText);
      const disp = worker ? workerDisplayName(worker, state.snapshot?.staff_roster) : item.label;
      return `<button type="button" class="mention-option ${active ? "active" : ""}" role="option" aria-selected="${active}" data-mention-idx="${idx}">
        ${worker ? renderEmployeeAvatarSvg({ backend: worker.backend, avatar: workerAvatarId(worker, state.snapshot?.staff_roster), model: worker.model, name: disp, role: worker.role, size: 32 }) : `<span class="avatar-circle avatar-sm">#</span>`}
        <span class="mention-opt-text">
          <span class="mention-opt-label">${esc(item.label)}</span>
          <span class="mention-opt-sub">${worker ? `<i class="dot ${stateDotClass(worker.state)}"></i> @${esc(worker.name)} · ${esc(roleLabel(worker.role, worker.capability))} · ${esc(worker.backend)} · ${esc(worker.model ?? "CLI")}` : esc(t("channel"))}</span>
        </span>
      </button>`;
    })
    .join("");

  pop.innerHTML = `
    <div class="mention-list">${rowsHtml}</div>
    <div class="mention-hint">↑↓ 选择 · Enter / Tab 确认 · Esc 关闭</div>
  `;

  pop.querySelector<HTMLElement>(".mention-option.active")?.scrollIntoView({ block: "nearest" });
  pop.querySelectorAll<HTMLButtonElement>(".mention-option").forEach((optBtn) => {
    optBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const idx = Number(optBtn.dataset.mentionIdx);
      if (!Number.isNaN(idx)) {
        selectMentionCandidate(idx);
      }
    });
  });
}

function refreshMentionFromInput(inp: HTMLInputElement | HTMLTextAreaElement): void {
  updateComposerWorkingHint();
  if (mentionBlurTimer) {
    window.clearTimeout(mentionBlurTimer);
    mentionBlurTimer = null;
  }
  const snap = state.snapshot;
  if (!snap) {
    closeMentionPopover();
    return;
  }
  const cursor = inp.selectionStart ?? inp.value.length;
  const trigger = detectMentionTrigger(inp.value, cursor);
  if (!trigger) {
    closeMentionPopover();
    return;
  }
  const allCandidates = buildMentionCandidates({
    workers: snap.workers,
    channels: snap.channels,
    staffRoster: snap.staff_roster,
    effectiveDefaults: snap.effective_defaults,
    avatarFor,
    stateLabel: (status) => t(status === "working" ? "running" : status),
  });
  const items = filterMentionCandidates(allCandidates, trigger.query);
  if (items.length === 0) {
    closeMentionPopover();
    return;
  }
  mentionPopup.open = true;
  mentionPopup.trigger = trigger;
  mentionPopup.items = items;
  mentionPopup.activeIndex = Math.min(mentionPopup.activeIndex, items.length - 1);
  renderMentionPopover();
}

function selectMentionCandidate(index: number): void {
  const inp = document.getElementById("board-input") as
    | HTMLInputElement
    | HTMLTextAreaElement
    | null;
  const item = mentionPopup.items[index];
  const trigger = mentionPopup.trigger;
  if (!inp || !item || !trigger) {
    closeMentionPopover();
    return;
  }
  const { nextValue, nextCursor } = applyMentionSelection(inp.value, trigger, item.insertText);
  inp.value = nextValue;
  inp.focus();
  inp.setSelectionRange(nextCursor, nextCursor);
  closeMentionPopover();
  updateComposerWorkingHint();
}

async function jumpToWorker(swarmId: string, worker: string): Promise<void> {
  state.activeTab = "detail";
  state.detailViewMode = "chat";
  if (state.selectedWorkerName !== worker) {
    selectActiveWorker(worker, { openDetail: true });
  } else {
    state.workerDetailOpen = true;
    state.workerDetail = null;
    state.selectedTurnId = null;
    state.turnEvents = [];
    state.showPatch = false;
    resetDetailSyncState();
  }
  render();
  await syncFocusToServer({ swarm_id: swarmId, worker_name: worker, tab: "detail" });
  try {
    await refreshWorkerDetail(swarmId, worker, true, true);
    render();
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  }
}

function scrollToBoardSeq(seq: number): void {
  stopTimelineReplay();
  state.activeTab = "board";
  state.userSelectedTab = true;
  if (![...(state.snapshot?.board_tail ?? []), ...(state.snapshot?.blackboard_messages ?? [])].some((m) => m.seq === seq)) {
    showToast(`当前群聊快照中未找到 #${seq}`);
    render();
    return;
  }
  // Ensure message isn't hidden behind active tag/channel/search filters
  state.boardSearchQuery = "";
  state.boardTagFilter = "all";
  state.boardChannelFilter = "*";
  state.boardSenderFilter = null;
  state.highlightedSeq = seq;
  state.boardLocatedSeq = seq;
  state.expandedBoardSeqs.add(seq);
  state.blackboardOpen = false;
  if (highlightTimer) window.clearTimeout(highlightTimer);
  render(seq);
  highlightTimer = window.setTimeout(() => {
    if (state.highlightedSeq === seq) {
      state.highlightedSeq = null;
      document.querySelector(`.board-item[data-seq="${seq}"]`)?.classList.remove("is-highlight");
    }
  }, 2200);
}

function autoSizeTextarea(el: HTMLTextAreaElement): void {
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
}

function buildStaffDraft(mode: "create" | "edit", existing?: StaffRosterMember | null): StaffEditorDraft {
  if (existing) {
    return {
      mode: "edit",
      id: existing.id,
      name: existing.name,
      title: existing.title,
      avatar: existing.avatar,
      backend: existing.backend,
      model: existing.model,
      effort: existing.effort ?? "",
      role: existing.role,
      capability: existing.capability,
      identity_id: existing.identity_id ?? "",
      company_id: existing.company_id ?? "",
      legacyAgy: existing.backend === "agy" && !existing.company_id,
      bio: existing.bio ?? "",
      enabled: existing.enabled,
    };
  }
  const company = state.snapshot?.agy_companies?.find((entry) => entry.id === state.selectedAgyCompany && entry.enabled);
  const backend: RealBackendId = company ? "agy" : state.selectedVendor === "agy" ? "codex" : state.selectedVendor;
  const firstModel = company ? "" : state.backendModels[backend]?.[0]?.id ?? "";
  const defaultEffort = company ? "" : state.snapshot?.backend_configs?.[backend]?.defaultEffort ?? "medium";
  return {
    mode: "create",
    id: "",
    name: "",
    title: "",
    avatar: backend === "agy" ? "aria" : backend === "grok" ? "theo" : backend === "cursor" ? "jules" : backend === "codebuddy" || backend === "trae" ? "mia" : "leo",
    backend,
    company_id: company?.id,
    model: firstModel,
    effort: defaultEffort,
    role: "author",
    capability: "author",
    identity_id: "",
    bio: "",
    enabled: true,
  };
}

function readRoleSkillPaths(id: string): string[] | null {
  const input = document.getElementById(id) as HTMLTextAreaElement | null;
  const paths = [...new Set((input?.value ?? "").split("\n").map((line) => line.trim()).filter(Boolean))];
  const valid = areRoleSkillPaths(paths);
  input?.setCustomValidity(valid ? "" : tr(`最多填写 ${MAX_ROLE_SKILLS} 条工作区相对路径，每条以 SKILL.md 结尾。`, `Enter up to ${MAX_ROLE_SKILLS} workspace-relative paths ending in SKILL.md.`));
  if (!valid) input?.reportValidity();
  return valid ? paths : null;
}

function syncStaffDraftFromDom(): void {
  const d = state.staffEditorDraft;
  if (!d) return;
  const val = (id: string) => (document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null)?.value;
  const name = val("staff-edit-name");
  const title = val("staff-edit-title");
  const backendVal = val("staff-edit-backend");
  const companyVal = val("staff-edit-company");
  const model = val("staff-edit-model");
  const effort = val("staff-edit-effort");
  const role = val("staff-edit-role") as WorkerRole | undefined;
  const cap = val("staff-edit-cap") as CapabilityTag | undefined;
  const identity = val("staff-edit-identity");
  const bio = val("staff-edit-bio");
  const enabledEl = document.getElementById("staff-edit-enabled") as HTMLInputElement | null;
  if (name !== undefined) d.name = name;
  if (title !== undefined) d.title = title;
  if (backendVal) d.backend = backendVal as RealBackendId;
  if (companyVal !== undefined) d.company_id = companyVal || "";
  if (model !== undefined) d.model = model;
  if (effort !== undefined) d.effort = effort;
  if (role) d.role = role;
  if (cap) d.capability = cap;
  if (identity !== undefined) d.identity_id = identity;
  if (bio !== undefined) d.bio = bio;
  if (enabledEl) d.enabled = enabledEl.checked;
}

function reconcileAgySelection(): void {
  if (!state.selectedAgyCompany) return;
  const snap = state.snapshot;
  const inAgy = snap?.agy_companies?.some((entry) => entry.id === state.selectedAgyCompany) ?? false;
  const visibleInRegistry = snap?.companies
    ? snap.companies.some(
        (entry) =>
          entry.id === state.selectedAgyCompany &&
          (state.companyFilterBackend === "all" || entry.backend === state.companyFilterBackend),
      )
    : true;
  if (!inAgy || !visibleInRegistry) {
    state.selectedAgyCompany = null;
    state.agyCompanyDraft = null;
  }
}

/** Registered company lookup for staff binding, accepting either the generic registry or legacy AGY views. */
function findStaffCompany(id: string | undefined): { id: string; backend: string } | null {
  if (!id) return null;
  const registered = state.snapshot?.companies?.find((entry) => entry.id === id);
  if (registered) return { id: registered.id, backend: registered.backend };
  const legacy = state.snapshot?.agy_companies?.find((entry) => entry.id === id);
  return legacy ? { id: legacy.id, backend: "agy" } : null;
}

async function loadAgyCompanyAccounts(): Promise<void> {
  if (state.agyImportLoading) return;
  state.agyImportLoading = true;
  state.agyImportFailed = false;
  render();
  try {
    const res = await callBackendTool<{ agy_accounts: AgyAccountOption[]; agy_companies: AgyCompanyView[] }>(
      "app_agy_companies", { op: "list" }, { method: "GET", url: "/api/agy-companies" },
    );
    state.agyImportAccounts = res.agy_accounts;
    if (state.snapshot) state.snapshot.agy_companies = res.agy_companies;
    reconcileAgySelection();
  } catch {
    state.agyImportAccounts = [];
    state.agyImportFailed = true;
  } finally {
    state.agyImportLoading = false;
    render();
  }
}

async function loadAgyCompanyModels(id: string, refresh = false): Promise<void> {
  const previous = state.agyCompanyModels[id];
  if (previous?.loading || (!refresh && previous?.fetchedAt && Date.now() - previous.fetchedAt < 5 * 60_000)) return;
  if (state.staffEditorDraft) syncStaffDraftFromDom();
  state.agyCompanyModels[id] = { models: [], loading: true };
  render();
  try {
    const query = new URLSearchParams({ company_id: id, ...(refresh ? { refresh: "1" } : {}) });
    const result = await callBackendTool<{ company_id: string; models: BackendModelOption[] }>(
      "app_list_backend_models", { company_id: id, refresh }, { method: "GET", url: `/api/backend-models?${query}` },
    );
    if (result.company_id !== id || !Array.isArray(result.models)) {
      throw new Error(tr("当前后台未提供公司模型目录，请重新打开新版插件。", "The current service does not provide company models. Reopen the updated plugin."));
    }
    state.agyCompanyModels[id] = { models: result.models, loading: false, fetchedAt: Date.now() };
  } catch (err) {
    state.agyCompanyModels[id] = { models: [], loading: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (state.staffEditorDraft) syncStaffDraftFromDom();
    render();
  }
}

async function mutateAgyCompany(payload: Record<string, unknown>, onSuccess: (companies: AgyCompanyView[]) => void): Promise<void> {
  if (state.agyCompanySaving) return;
  state.agyCompanySaving = true;
  ++dashboardRequest;
  render();
  try {
    const res = await callBackendTool<{ agy_companies: AgyCompanyView[]; companies?: RegisteredCompanyView[] }>(
      "app_agy_companies", payload, { method: "POST", url: "/api/agy-companies", body: payload },
    );
    if (state.snapshot) {
      state.snapshot.agy_companies = res.agy_companies;
      if (Array.isArray(res.companies)) state.snapshot.companies = res.companies;
    }
    onSuccess(res.agy_companies);
    reconcileAgySelection();
  } catch (err) {
    showToast(String(err));
  } finally {
    state.agyCompanySaving = false;
    render();
  }
}

async function mutateCompanies(payload: Record<string, unknown>, onSuccess: (companies: RegisteredCompanyView[]) => void): Promise<void> {
  if (state.companySaving) return;
  state.companySaving = true;
  ++dashboardRequest;
  render();
  try {
    const res = await callBackendTool<{ companies: RegisteredCompanyView[]; agy_companies?: AgyCompanyView[] }>(
      "app_companies", payload, { method: "POST", url: "/api/companies" },
    );
    if (state.snapshot) {
      if (Array.isArray(res.companies)) state.snapshot.companies = res.companies;
      if (Array.isArray(res.agy_companies)) state.snapshot.agy_companies = res.agy_companies;
    }
    onSuccess(res.companies ?? []);
    reconcileAgySelection();
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    state.companySaving = false;
    render();
  }
}

async function mutateCustomAgents(payload: Record<string, unknown>, onSuccess: (agents: CustomAgentSummary[]) => void): Promise<void> {
  if (state.customAgentSaving) return;
  state.customAgentSaving = true;
  render();
  try {
    const res = await callBackendTool<{ custom_agents: CustomAgentSummary[] }>(
      "app_custom_agents", payload, { method: "POST", url: "/api/custom-agents" },
    );
    if (state.snapshot && Array.isArray(res.custom_agents)) state.snapshot.custom_agents = res.custom_agents;
    onSuccess(res.custom_agents ?? []);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    state.customAgentSaving = false;
    render();
  }
}

function readDomValue(selector: string): string {
  const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(selector);
  return el?.value ?? "";
}

function syncCompanyEditorFromDom(): void {
  const draft = state.companyEditorDraft;
  if (!draft) return;
  draft.name = readDomValue('[data-company-field="name"]').trim();
  draft.backend = readDomValue('[data-company-field="backend"]');
  draft.profile_dir = readDomValue('[data-company-field="profile_dir"]').trim();
  draft.env_file = readDomValue('[data-company-field="env_file"]').trim();
  draft.default_model = readDomValue('[data-company-field="default_model"]').trim();
  draft.default_effort = readDomValue('[data-company-field="default_effort"]');
  const enabled = document.querySelector<HTMLInputElement>('[data-company-field="enabled"]');
  draft.enabled = enabled?.checked ?? draft.enabled;
  const clearProfileDir = document.querySelector<HTMLInputElement>('[data-company-field="clearProfileDir"]');
  const clearEnvFile = document.querySelector<HTMLInputElement>('[data-company-field="clearEnvFile"]');
  draft.clearProfileDir = clearProfileDir?.checked ?? draft.clearProfileDir ?? false;
  draft.clearEnvFile = clearEnvFile?.checked ?? draft.clearEnvFile ?? false;
}

function syncCustomAgentEditorFromDom(): void {
  const draft = state.customAgentEditorDraft;
  if (!draft) return;
  const slug = readDomValue('[data-agent-field="slug"]').trim();
  if (draft.mode === "create" && slug) draft.id = customAgentIdFromSlug(slug);
  draft.label = readDomValue('[data-agent-field="label"]').trim();
  draft.command = readDomValue('[data-agent-field="command"]').trim();
  draft.args = readDomValue('[data-agent-field="args"]');
  draft.env = readDomValue('[data-agent-field="env"]');
  draft.default_model = readDomValue('[data-agent-field="default_model"]').trim();
  draft.default_effort = readDomValue('[data-agent-field="default_effort"]').trim();
  const strict = document.querySelector<HTMLInputElement>('[data-agent-field="supports_strict_readonly"]');
  const enabled = document.querySelector<HTMLInputElement>('[data-agent-field="enabled"]');
  const clearArgs = document.querySelector<HTMLInputElement>('[data-agent-field="clearArgs"]');
  const clearEnv = document.querySelector<HTMLInputElement>('[data-agent-field="clearEnv"]');
  draft.supports_strict_readonly = strict?.checked ?? draft.supports_strict_readonly;
  draft.enabled = enabled?.checked ?? draft.enabled;
  draft.clearArgs = clearArgs?.checked ?? draft.clearArgs ?? false;
  draft.clearEnv = clearEnv?.checked ?? draft.clearEnv ?? false;
}

type FlowStationKey = "council" | "execute" | "review";

function stationSlotsKey(station: FlowStationKey): "council_pool" | "execute_slots" | "review_slots" {
  return station === "council" ? "council_pool" : station === "execute" ? "execute_slots" : "review_slots";
}

async function persistTeamFlow(payload: Record<string, unknown>, toastMsg?: string): Promise<void> {
  if (!state.snapshot || state.teamFlowSaving) return;
  state.teamFlowSaving = true;
  render();
  try {
    const swarmId = state.snapshot?.swarm?.id ?? state.selectedSwarmId;
    const repoRoot = state.snapshot?.swarm?.repo_root ?? state.repoRoot;
    const requestPayload = {
      ...payload,
      ...(swarmId ? { swarm_id: swarmId } : repoRoot ? { repo_root: repoRoot } : {}),
    };
    const res = await callBackendTool<{ team_flow: TeamFlowProfile; host_context?: HostContext }>(
      "app_team_flow",
      requestPayload,
      { method: "POST", url: "/api/team-flow" },
    );
    if (state.snapshot && res.team_flow) {
      state.snapshot.team_flow = res.team_flow;
      if (res.host_context) state.snapshot.host_context = res.host_context;
    }
    state.teamFlowDraft = null;
    if (toastMsg) showToast(toastMsg);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    state.teamFlowDraft = null;
    if (message.includes("409") || message.toLowerCase().includes("revision conflict")) {
      showToast(tr("其他宿主已更新团队配置，正在同步最新状态", "Team Flow was updated from another host; refreshing"));
      await refreshDashboard().catch(() => {});
    } else {
      showToast(tr(`保存团队流程失败: ${message}`, `Failed to save Team Flow: ${message}`));
    }
  } finally {
    state.teamFlowSaving = false;
    render();
  }
}

function mutateTeamFlowDraft(
  mutator: (draft: TeamFlowProfile) => void,
  toastMsg?: string,
): void {
  const snap = state.snapshot;
  if (!snap || state.teamFlowSaving) return;
  const base = effectiveTeamFlowProfile(snap);
  const draft = cloneTeamFlowProfile(base);
  mutator(draft);
  const delta = diffTeamFlowPatch(base, draft);
  if (Object.keys(delta).length === 0) return;
  state.teamFlowDraft = draft;
  render();
  void persistTeamFlow(
    {
      op: "save",
      ...delta,
      expected_revision: base.revision,
    },
    toastMsg,
  );
}

function assignStaffToFlowStation(station: FlowStationKey, staffId: string): void {
  const member = state.snapshot?.staff_roster?.find((m) => m.id === staffId);
  if (!member || !member.enabled) return;
  const effectiveRole = resolveStaffEffectiveRole(member, state.snapshot?.dispatch_policy?.identities);
  if (station === "review" && !isFormalReviewerRole(effectiveRole)) {
    showToast(tr("调研/非审校席不可加入 ③ 独立审校（仅支持 verifier）", "Only verifier seats can join ③ Review"));
    return;
  }
  if (station === "execute" && effectiveRole !== "author" && effectiveRole !== "worker") {
    showToast(tr("只读席不可加入 ② 研发执行（仅支持 author/worker）", "Only author/worker seats can join ② Execute"));
    return;
  }
  const slot = slotRefFromRosterMember(member);
  const key = stationSlotsKey(station);
  mutateTeamFlowDraft((draft) => {
    const modeCfg = draft.modes[draft.active_mode];
    if (!modeCfg[key].some((existing) => sameTeamFlowSlot(existing, slot))) {
      modeCfg[key].push(slot);
    }
    if (station === "council") modeCfg.council_enabled = true;
    draft.enabled = true;
  }, tr(`已将 ${member.name} 加入环节`, `Added ${member.name} to stage`));
}

async function mutateStaffRoster(payload: Record<string, unknown>, toastMsg: string): Promise<void> {
  if (state.staffSaving) return;
  state.staffSaving = true;
  render();
  try {
    const res = await callBackendTool<{ staff_roster: StaffRosterMember[] }>(
      "app_staff_roster",
      payload,
      { method: "POST", url: "/api/staff-roster", body: payload },
    );
    if (state.snapshot && Array.isArray(res.staff_roster)) {
      state.snapshot.staff_roster = res.staff_roster;
    }
    state.staffEditorDraft = null;
    showToast(toastMsg);
  } catch (err) {
    showToast(`操作失败: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    state.staffSaving = false;
    render();
  }
}

function bindDomEvents(): void {
  document.querySelectorAll<HTMLButtonElement>("[data-team-structure-tab]").forEach((button) => {
    button.addEventListener("click", () => {
      const view = button.dataset.teamStructureTab;
      if (view !== "technical" && view !== "deliverables") return;
      state.teamWorkflowView = view;
      if (view === "deliverables") {
        const teamId = preferredTeamWorkflowId(state.snapshot!);
        state.teamWorkflowDefaultsTeamId = teamId;
        if (teamId && (state.teamWorkflowDefaults?.team_id !== teamId ||
            state.teamWorkflowDefaults.workflow_id !== state.teamWorkflowDefaultsWorkflowId)) {
          state.teamWorkflowDefaults = null;
          state.teamWorkflowDefaultsDirty = false;
          state.teamWorkflowDefaultsLoading = false;
          void loadTeamWorkflowDefaults(teamId, state.teamWorkflowDefaultsWorkflowId);
        }
      }
      render();
    });
  });
  document.querySelectorAll<HTMLSelectElement>("[data-team-workflow-team]").forEach((select) => {
    select.addEventListener("change", () => {
      const teamId = select.value || null;
      if (teamId === state.teamWorkflowDefaultsTeamId) return;
      if (state.teamWorkflowDefaultsDirty && !window.confirm(tr(
        "切换团队将丢弃当前未保存的默认流程修改。继续吗？",
        "Switching teams will discard unsaved workflow changes. Continue?",
      ))) {
        render();
        return;
      }
      teamWorkflowDefaultsGeneration += 1;
      state.teamWorkflowDefaultsTeamId = teamId;
      state.teamWorkflowDefaults = null;
      state.teamWorkflowDefaultsLoading = false;
      state.teamWorkflowDefaultsDirty = false;
      state.teamWorkflowDefaultsError = null;
      state.teamWorkflowDefaultsSelectedStep = null;
      render();
      if (teamId) void loadTeamWorkflowDefaults(teamId, state.teamWorkflowDefaultsWorkflowId);
    });
  });
  document.querySelectorAll<HTMLInputElement>("[data-team-dwf-preset-enabled]").forEach((input) => {
    input.addEventListener("change", () => {
      if (state.teamWorkflowDefaultsBusy || state.historyBrowsingMode || currentSurface() !== "global") return;
      setTeamWorkflowPresetEnabled(input.checked);
    });
  });
  document.querySelectorAll<HTMLSelectElement>("[data-team-workflow-preset]").forEach((select) => {
    select.addEventListener("change", () => {
      const workflowId = select.value as TeamWorkflowPresetId;
      if (!workflowId || workflowId === state.teamWorkflowDefaultsWorkflowId) return;
      if (state.teamWorkflowDefaultsDirty && !window.confirm(tr(
        "切换流程将丢弃当前未保存的设置。继续吗？",
        "Switching workflows will discard unsaved preset edits. Continue?",
      ))) {
        render();
        return;
      }
      const teamId = state.teamWorkflowDefaultsTeamId;
      teamWorkflowDefaultsGeneration += 1;
      state.teamWorkflowDefaultsWorkflowId = workflowId;
      state.teamWorkflowDefaults = null;
      state.teamWorkflowDefaultsDirty = false;
      state.teamWorkflowDefaultsLoading = false;
      state.teamWorkflowDefaultsError = null;
      state.teamWorkflowDefaultsSelectedStep = null;
      render();
      if (teamId) void loadTeamWorkflowDefaults(teamId, workflowId);
    });
  });
  document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("[data-team-dwf-enabled], [data-team-dwf-staff], [data-team-dwf-acceptance], [data-team-dwf-overall-acceptance]").forEach((input) => {
    const update = () => {
      if (state.teamWorkflowDefaultsBusy || state.historyBrowsingMode || currentSurface() !== "global") return;
      const value = input.value;
      if (input.dataset.teamDwfEnabled) {
        updateTeamWorkflowDefaults((draft) => {
          const step = draft.steps.find((item) => item.id === input.dataset.teamDwfEnabled);
          if (step) step.enabled = (input as HTMLInputElement).checked;
        });
        render();
      } else if (input.dataset.teamDwfStaff) {
        updateTeamWorkflowDefaults((draft) => {
          const step = draft.steps.find((item) => item.id === input.dataset.teamDwfStaff);
          if (step) step.staff_id = value || null;
        });
        render();
      } else if (input.dataset.teamDwfAcceptance) {
        updateTeamWorkflowDefaults((draft) => {
          const step = draft.steps.find((item) => item.id === input.dataset.teamDwfAcceptance);
          if (step) step.acceptance = value.split("\n").map((line) => line.trim()).filter(Boolean);
        });
        const save = document.querySelector<HTMLButtonElement>('[data-action="team-dwf-save"]');
        if (save) save.disabled = !state.teamWorkflowDefaultsDirty;
      } else if (input.matches("[data-team-dwf-overall-acceptance]")) {
        updateTeamWorkflowDefaults((draft) => {
          draft.acceptance = value.split("\n").map((line) => line.trim()).filter(Boolean);
        });
        const save = document.querySelector<HTMLButtonElement>('[data-action="team-dwf-save"]');
        if (save) save.disabled = !state.teamWorkflowDefaultsDirty;
      }
    };
    input.addEventListener("input", update);
    input.addEventListener("change", update);
  });
  document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("[data-evidence-field], [data-dwf-field], [data-dwf-material-label], [data-dwf-material-content], [data-dwf-acceptance], [data-dwf-step-acceptance], [data-dwf-step-enabled], [data-dwf-step-staff], [data-dwf-run-assignee], [data-dwf-return-reason]").forEach((input) => {
    const handle = () => {
      const draftChanged = updateDeliverableDraftInput(input);
      if (input.matches("[data-dwf-return-reason]")) return;
      const save = document.querySelector<HTMLButtonElement>('[data-action="dwf-save"]');
      if (save) save.disabled = state.deliverableWorkflowBusy || !state.deliverableWorkflowDirty;
      const start = document.querySelector<HTMLButtonElement>('[data-action="dwf-start"]');
      if (start && state.deliverableWorkflow) {
        start.disabled = state.deliverableWorkflowBusy || state.deliverableWorkflowDirty ||
          validateDeliverableWorkflowConfig(state.deliverableWorkflow.draft).length > 0;
      }
      if (draftChanged && (input instanceof HTMLSelectElement || input instanceof HTMLInputElement && input.type === "checkbox")) render();
    };
    input.addEventListener("input", handle);
    input.addEventListener("change", handle);
  });
  document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("[data-dev-plan-field]").forEach((input) => {
    if (input.dataset.devPlanReplacementReview) return;
    input.addEventListener(input.matches('select, [type="checkbox"]') ? "change" : "input", () => updateDevelopmentPlanDraftInput(input));
  });
  document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("[data-dev-plan-material-field]").forEach((input) => {
    input.addEventListener(input.type === "checkbox" ? "change" : "input", () => updateDevelopmentPlanMaterialInput(input));
  });
  document.querySelectorAll<HTMLTextAreaElement>("[data-dev-plan-evidence]").forEach((input) => {
    input.addEventListener("input", () => {
      state.developmentPlanEvidence = input.value;
      const button = document.querySelector<HTMLButtonElement>('[data-action="dev-plan-verify"]');
      if (button) button.disabled = state.developmentPlanBusy || isReadOnly() || !input.value.trim();
    });
  });
  for (const [formId, inputId, callback] of [
    ["team-new-wave-form", "team-wave-title", (id: string, name: string) => manageTeam("new_wave", id, undefined, name)],
    ["team-rename-form", "team-name-input", renameCurrentTeam],
  ] as const) {
    const form = document.querySelector<HTMLFormElement>(`#${formId}`);
    const input = document.querySelector<HTMLInputElement>(`#${inputId}`);
    input?.addEventListener("input", () => input.setCustomValidity(""));
    form?.addEventListener("submit", (event) => {
      event.preventDefault();
      const name = input?.value.trim();
      if (name && form.dataset.teamId) void callback(form.dataset.teamId, name);
      else if (input) {
        input.setCustomValidity(tr("请输入名称。", "Enter a name."));
        input.reportValidity();
      }
    });
  }
  document.querySelectorAll<HTMLButtonElement>("[data-global-tab], [data-hr-section]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.globalTab) {
        state.globalTab = btn.dataset.globalTab as GlobalTab;
        state.advancedRulesOpen = false;
      }
      if (btn.dataset.hrSection) {
        state.globalHrSection = btn.dataset.hrSection as GlobalHrSection;
        state.advancedRulesOpen = false;
      }
      if (state.globalTab === "hr" && !state.modelsLoaded && !state.modelsLoading) void loadBackendModels(false);
      render();
    });
  });
  document.querySelectorAll<HTMLInputElement>('[data-action="flow-toggle-enabled"]').forEach((cb) => {
    cb.addEventListener("change", () => {
      mutateTeamFlowDraft((draft) => {
        draft.enabled = cb.checked;
      }, cb.checked ? tr("已启用团队流程排班", "Enabled Team Flow routing") : tr("已切回传统调度规则", "Switched back to legacy routing"));
    });
  });
  document.querySelectorAll<HTMLElement>("[data-staff-id][draggable=\"true\"]").forEach((card) => {
    card.addEventListener("dragstart", (e) => {
      const id = card.dataset.staffId || "";
      draggingStaffId = id || null;
      if (id && e.dataTransfer) {
        e.dataTransfer.effectAllowed = "copyMove";
        e.dataTransfer.setData("text/plain", id);
      }
      card.classList.add("is-dragging");
    });
    card.addEventListener("dragend", () => {
      draggingStaffId = null;
      card.classList.remove("is-dragging");
      document.querySelectorAll("[data-flow-station].is-drag-over").forEach((z) => z.classList.remove("is-drag-over"));
    });
  });
  document.querySelectorAll<HTMLElement>("[data-flow-station]").forEach((zone) => {
    const station = zone.dataset.flowStation as FlowStationKey | undefined;
    if (!station) return;
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      zone.classList.add("is-drag-over");
    });
    zone.addEventListener("dragleave", (e) => {
      if (!zone.contains(e.relatedTarget as Node | null)) {
        zone.classList.remove("is-drag-over");
      }
    });
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      zone.classList.remove("is-drag-over");
      const staffId = e.dataTransfer?.getData("text/plain")?.trim() || draggingStaffId;
      draggingStaffId = null;
      if (staffId) assignStaffToFlowStation(station, staffId);
    });
  });
  document.querySelectorAll<HTMLInputElement>("[data-preference]").forEach((inp) => {
    inp.addEventListener("change", () => {
      const key = inp.dataset.preference;
      if (key === "showOfficeBanner" || key === "animatedAvatars" || key === "autoCollapseBannerNarrow") {
        void savePreferences({ [key]: inp.checked });
      }
    });
  });
  document.querySelectorAll<HTMLInputElement>("[data-agy-company-account]").forEach((inp) => {
    inp.addEventListener("change", () => {
      const id = inp.dataset.agyCompanyAccount;
      if (!id) return;
      if (inp.checked) state.agyImportPicked.add(id); else state.agyImportPicked.delete(id);
      render();
    });
  });
  document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-agy-company-field]").forEach((inp) => {
    inp.addEventListener(inp instanceof HTMLSelectElement ? "change" : "input", () => {
      const company = state.snapshot?.agy_companies?.find((entry) => entry.id === state.selectedAgyCompany);
      const field = inp.dataset.agyCompanyField;
      if (!company || (field !== "name" && field !== "model" && field !== "effort")) return;
      const draft = state.agyCompanyDraft?.id === company.id ? state.agyCompanyDraft : {
        id: company.id, name: company.name, model: company.default_model ?? "", effort: company.default_effort ?? "",
      };
      draft[field] = inp.value;
      state.agyCompanyDraft = draft;
      const button = document.querySelector<HTMLButtonElement>('[data-action="save-agy-company"]');
      if (button) button.disabled = state.agyCompanySaving || !draft.name.trim() ||
        (draft.name === company.name && draft.model === (company.default_model ?? "") && draft.effort === (company.default_effort ?? ""));
    });
  });
  const staffBackendSel = document.getElementById("staff-edit-backend") as HTMLSelectElement | null;
  if (staffBackendSel) {
    staffBackendSel.addEventListener("change", () => {
      syncStaffDraftFromDom();
      const d = state.staffEditorDraft;
      if (!d) return;
      // Drop a company that no longer belongs to the newly selected backend.
      const bound = findStaffCompany(d.company_id);
      if (bound && bound.backend !== d.backend) d.company_id = "";
      const catalogFirst = state.backendModels[d.backend]?.[0]?.id ?? "";
      d.model = d.company_id ? "" : catalogFirst || state.snapshot?.backend_configs?.[d.backend]?.defaultModel || "";
      if (d.company_id) d.effort = "";
      render();
      if (d.company_id) void loadAgyCompanyModels(d.company_id);
      else if (!state.modelsLoaded && !state.modelsLoading) void loadBackendModels(false);
    });
  }
  const staffCompanySel = document.getElementById("staff-edit-company") as HTMLSelectElement | null;
  if (staffCompanySel) {
    staffCompanySel.addEventListener("change", () => {
      syncStaffDraftFromDom();
      const d = state.staffEditorDraft;
      if (!d) return;
      const bound = findStaffCompany(d.company_id);
      if (bound) d.backend = bound.backend as RealBackendId;
      const catalogFirst = state.backendModels[d.backend]?.[0]?.id ?? "";
      d.model = d.company_id ? "" : catalogFirst || state.snapshot?.backend_configs?.[d.backend]?.defaultModel || "";
      if (d.company_id) d.effort = "";
      render();
      if (d.company_id) void loadAgyCompanyModels(d.company_id);
      else if (!state.modelsLoaded && !state.modelsLoading) void loadBackendModels(false);
    });
  }
  for (const id of ["staff-edit-role", "staff-edit-identity"]) {
    document.getElementById(id)?.addEventListener("change", () => {
      syncStaffDraftFromDom();
      render();
      document.getElementById(id)?.focus({ preventScroll: true });
    });
  }
  const staffModelSel = document.getElementById("staff-edit-model-select") as HTMLSelectElement | null;
  if (staffModelSel) {
    staffModelSel.addEventListener("change", () => {
      syncStaffDraftFromDom();
      const d = state.staffEditorDraft;
      if (!d) return;
      if (staffModelSel.value === "__custom__") {
        document.getElementById("staff-edit-model")?.focus();
        return;
      }
      d.model = staffModelSel.value;
      render();
    });
  }
  const staffSearch = document.getElementById("staff-search") as HTMLInputElement | null;
  if (staffSearch) {
    const commit = () => { state.staffQuery = staffSearch.value; lastInputAt = Date.now(); render(); };
    staffSearch.addEventListener("compositionstart", () => { isImeComposing = true; });
    staffSearch.addEventListener("compositionend", () => { isImeComposing = false; commit(); });
    staffSearch.addEventListener("input", () => { if (!isImeComposing) commit(); });
  }
  const archiveSearch = document.getElementById("archive-search") as HTMLInputElement | null;
  if (archiveSearch) {
    const commit = () => { state.archiveQuery = archiveSearch.value; lastInputAt = Date.now(); render(); };
    archiveSearch.addEventListener("compositionstart", () => { isImeComposing = true; });
    archiveSearch.addEventListener("compositionend", () => { isImeComposing = false; commit(); });
    archiveSearch.addEventListener("input", () => { if (!isImeComposing) commit(); });
  }
  document.getElementById("archive-repo-filter")?.addEventListener("change", (e) => {
    state.archiveRepoFilter = (e.target as HTMLSelectElement).value || "all";
    render();
  });
  document.getElementById("archive-sort")?.addEventListener("change", (e) => {
    state.archiveSort = (e.target as HTMLSelectElement).value as ArchiveSortKey;
    render();
  });
  const archiveRenameInput = document.getElementById("archive-rename-input") as HTMLInputElement | null;
  if (archiveRenameInput) {
    archiveRenameInput.addEventListener("compositionstart", () => { isImeComposing = true; });
    archiveRenameInput.addEventListener("compositionend", () => { isImeComposing = false; lastInputAt = Date.now(); });
    archiveRenameInput.addEventListener("input", () => { lastInputAt = Date.now(); });
    archiveRenameInput.addEventListener("keydown", (e) => {
      const ke = e as KeyboardEvent;
      if (ke.key === "Enter" && !ke.isComposing && state.archiveRenamingConvId) {
        ke.preventDefault();
        const convId = state.archiveRenamingConvId;
        const name = archiveRenameInput.value.trim();
        void mutateArchiveAction(
          { action: "rename_conversation", target_conversation_id: convId, name: name || null },
          name ? tr("已更新主会话名称", "Updated session name") : tr("已恢复默认会话名称", "Restored default session name"),
        ).then((ok) => {
          if (ok) {
            state.archiveRenamingConvId = null;
            render();
          }
        });
      } else if (ke.key === "Escape") {
        ke.preventDefault();
        state.archiveRenamingConvId = null;
        render();
      }
    });
  }
  document.querySelectorAll<HTMLSelectElement>('[data-action="assign-wave-conv"]').forEach((sel) => {
    sel.addEventListener("change", () => {
      const swarmId = sel.dataset.swarmId;
      const targetConvId = sel.value.trim();
      if (!swarmId || !targetConvId) return;
      void mutateArchiveAction(
        { action: "assign_conversation", swarm_id: swarmId, target_conversation_id: targetConvId },
        tr("已归入主会话档案", "Assigned call to session"),
      );
    });
  });
  document.querySelectorAll<HTMLElement>("[data-open-conv]").forEach((row) => {
    row.addEventListener("click", (e) => {
      if ((e.target as Element | null)?.closest("[data-action]")) return;
      const convId = row.dataset.openConv;
      if (!convId) return;
      state.selectedArchiveConvId = convId;
      state.archiveRenamingConvId = null;
      render();
    });
  });
  document.getElementById("board-tags")?.addEventListener("change", (e) => {
    state.boardTagFilter = (e.target as HTMLSelectElement).value as BoardTagFilter;
    render();
  });
  const boardSearch = document.getElementById("board-search-input") as HTMLInputElement | null;
  if (boardSearch) {
    boardSearch.addEventListener("compositionstart", () => {
      isImeComposing = true;
    });
    boardSearch.addEventListener("compositionend", () => {
      isImeComposing = false;
      lastInputAt = Date.now();
      state.boardSearchQuery = boardSearch.value;
      render();
    });
    boardSearch.addEventListener("input", () => {
      lastInputAt = Date.now();
      if (isImeComposing) return;
      state.boardSearchQuery = boardSearch.value;
      render();
    });
  }

  document.getElementById("board-channel-select")?.addEventListener("change", (e) => {
    state.boardChannelFilter = (e.target as HTMLSelectElement).value;
    render();
  });

  const boardInput = document.getElementById("board-input") as
    | HTMLInputElement
    | HTMLTextAreaElement
    | null;
  if (boardInput) {
    boardInput.addEventListener("compositionstart", () => {
      isImeComposing = true;
    });
    boardInput.addEventListener("compositionend", () => {
      isImeComposing = false;
      lastInputAt = Date.now();
      refreshMentionFromInput(boardInput);
    });
    boardInput.addEventListener("input", () => {
      lastInputAt = Date.now();
      if (boardInput instanceof HTMLTextAreaElement) autoSizeTextarea(boardInput);
      refreshMentionFromInput(boardInput);
    });
    boardInput.addEventListener("click", () => refreshMentionFromInput(boardInput));
    boardInput.addEventListener("blur", () => {
      if (mentionBlurTimer) window.clearTimeout(mentionBlurTimer);
      mentionBlurTimer = window.setTimeout(() => {
        mentionBlurTimer = null;
        if (document.activeElement !== document.getElementById("board-input")) {
          closeMentionPopover();
        }
      }, 120);
    });
    boardInput.addEventListener("keydown", (e) => {
      const ke = e as KeyboardEvent;
      if (mentionPopup.open && mentionPopup.items.length > 0) {
        const len = mentionPopup.items.length;
        if (ke.key === "ArrowDown") {
          ke.preventDefault();
          mentionPopup.activeIndex = (mentionPopup.activeIndex + 1) % len;
          renderMentionPopover();
          return;
        }
        if (ke.key === "ArrowUp") {
          ke.preventDefault();
          mentionPopup.activeIndex = (mentionPopup.activeIndex - 1 + len) % len;
          renderMentionPopover();
          return;
        }
        if ((ke.key === "Enter" || ke.key === "Tab") && !ke.isComposing) {
          ke.preventDefault();
          selectMentionCandidate(mentionPopup.activeIndex);
          return;
        }
        if (ke.key === "Escape") {
          ke.preventDefault();
          closeMentionPopover();
          return;
        }
      }
      if (ke.key === "Enter" && !ke.shiftKey && !ke.isComposing) {
        ke.preventDefault();
        void postBoardMessage();
      }
    });
  }

  const chatReplyInp = document.getElementById("chat-reply-input") as
    | HTMLInputElement
    | HTMLTextAreaElement
    | null;
  if (chatReplyInp) {
    chatReplyInp.addEventListener("compositionstart", () => {
      isImeComposing = true;
    });
    chatReplyInp.addEventListener("compositionend", () => {
      isImeComposing = false;
      lastInputAt = Date.now();
    });
    chatReplyInp.addEventListener("input", () => {
      lastInputAt = Date.now();
      if (chatReplyInp instanceof HTMLTextAreaElement) autoSizeTextarea(chatReplyInp);
    });
    chatReplyInp.addEventListener("keydown", (e) => {
      const ke = e as KeyboardEvent;
      if (ke.key === "Enter" && !ke.shiftKey && !ke.isComposing && state.selectedWorkerName) {
        ke.preventDefault();
        void sendWorkerFollowUp(state.selectedWorkerName);
      }
    });
  }

  document.querySelectorAll<HTMLInputElement>("[data-rule-toggle]").forEach((cb) => {
    cb.addEventListener("change", () => {
      const id = cb.dataset.ruleToggle as RealBackendId | undefined;
      if (!id || !state.snapshot) return;
      state.configDrafts.set(id, { ...getEffectiveDraft(state.snapshot, id), enabled: cb.checked });
      render();
    });
  });

  document.querySelectorAll<HTMLSelectElement>("[data-cfg-model-select]").forEach((sel) => {
    sel.addEventListener("change", () => {
      const id = sel.dataset.cfgModelSelect as RealBackendId | undefined;
      if (!id || !state.snapshot) return;
      const cur = getEffectiveDraft(state.snapshot, id);
      if (sel.value === "__custom__") {
        state.configDrafts.set(id, { ...cur, customMode: true });
      } else {
        state.configDrafts.set(id, { ...cur, defaultModel: sel.value, customMode: false });
      }
      render();
    });
  });

  document.querySelectorAll<HTMLInputElement>("[data-cfg-model-custom]").forEach((inp) => {
    inp.addEventListener("input", () => {
      lastInputAt = Date.now();
      const id = inp.dataset.cfgModelCustom as RealBackendId | undefined;
      if (!id || !state.snapshot) return;
      const cur = getEffectiveDraft(state.snapshot, id);
      state.configDrafts.set(id, { ...cur, defaultModel: inp.value, customMode: true });
      const card = inp.closest(".agent-cfg-card, .campus-inspector");
      const saveBtn = card?.querySelector<HTMLButtonElement>('[data-action="save-backend-cfg"]');
      if (saveBtn) {
        const dirty = isBackendDraftDirty(state.snapshot, id);
        saveBtn.disabled = !dirty;
        saveBtn.classList.toggle("btn-primary", dirty);
        card?.classList.toggle("is-dirty", dirty);
        const saveAll = document.querySelector<HTMLButtonElement>('[data-action="save-all-cfg"]');
        if (saveAll) saveAll.disabled = !REAL_BACKENDS.some((backend) => isBackendDraftDirty(state.snapshot!, backend));
      }
    });
  });

  document.querySelectorAll<HTMLSelectElement>("[data-cfg-effort]").forEach((sel) => {
    sel.addEventListener("change", () => {
      const id = sel.dataset.cfgEffort as RealBackendId | undefined;
      if (!id || !state.snapshot) return;
      const cur = getEffectiveDraft(state.snapshot, id);
      state.configDrafts.set(id, { ...cur, defaultEffort: sel.value });
      render();
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const nextTab = btn.dataset.tab as PrimaryTab;
      state.activeTab = nextTab;
      state.userSelectedTab = true;
      await syncFocusToServer({
        swarm_id: state.selectedSwarmId,
        worker_name: state.selectedWorkerName,
        tab: nextTab,
      });
      if (nextTab === "detail" && (state.workerDetailOpen || wide.matches) && state.snapshot?.swarm && state.selectedWorkerName) {
        await refreshWorkerDetail(state.snapshot.swarm.id, state.selectedWorkerName, false, true);
      }
      render();
      if (!pollScheduler.isInFlight) pollScheduler.scheduleNext();
    });
  });

  document.querySelectorAll<HTMLButtonElement | SVGGElement>("[data-action]").forEach((btn) => {
    if (typeof SVGElement !== "undefined" && btn instanceof SVGElement && btn.getAttribute("role") === "button") {
      btn.addEventListener("keydown", (event: KeyboardEvent) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          btn.dispatchEvent(new MouseEvent("click"));
        }
      });
    }
    btn.addEventListener("click", async (event) => {
      if (!shouldHandleDialogScrimClick(btn, event.target)) return;
      const action = btn.dataset.action;
      if (action === "copy-first-dispatch-preview") { await copyText(firstDispatchPreviewPrompt()); return; }
      const worker = btn.dataset.worker;
      const swarmId = state.snapshot?.swarm?.id;

      if (action === "open-native-detail" && btn.dataset.nativeId) {
        const seat = state.snapshot?.native?.executions.find((x) => x.id === btn.dataset.nativeId);
        if (!swarmId || !seat) return;
        nativeDetail = { id: seat.id, wave: swarmId, host: seat.host, agent: seat.agent_id, mode: btn.dataset.mode === "trace" ? "trace" : "chat" };
        state.teamDockOpen = false;
        stopGraphReplay(true);
        stopTimelineReplay();
        render();
        document.querySelector<HTMLElement>(".native-detail")?.focus({ preventScroll: true });
        return;
      }
      if (action === "close-native-detail") { closeNativeDetail(); return; }
      if (action === "native-tab" && nativeDetail) {
        nativeDetail.mode = btn.dataset.mode === "trace" ? "trace" : "chat";
        nativeDetail.traceTurn = btn.dataset.turn;
        render();
        document.querySelector<HTMLElement>(".native-detail .nav-tab.active")?.focus({ preventScroll: true });
        return;
      }
      if (action === "native-copy" && nativeDetail) {
        const message = nativeDetail.page?.messages.find((m) => m.row_id === Number(btn.dataset.messageId));
        if (message) await copyText(message.text);
        return;
      }
      if ((action === "older-native-messages" || action === "retry-native-messages") && nativeDetail) {
        const count = state.snapshot?.native?.executions.find((x) => x.id === nativeDetail?.id)?.message_count;
        const before = action === "older-native-messages" ? nativeDetail.page?.next_before : nativeDetail.retryBefore;
        if (count && !nativeDetail.loading) {
          void loadNativeMessages(nativeDetail, count, before ?? undefined);
          render();
        }
        return;
      }
      if (action === "older-native-events" && btn.dataset.nativeId) {
        await loadOlderNativeEvents(btn.dataset.nativeId);
        return;
      }
      if (["native-stop", "native-message", "native-observe-toggle", "native-capture-toggle"].includes(action ?? "")) {
        const snapshot = state.snapshot;
        const native = snapshot?.native;
        const id = btn.dataset.execution;
        if (!snapshot?.swarm || !native?.can_manage || state.historyBrowsingMode || isReadOnly() || snapshot.swarm.status !== "active") {
          showToast(tr("当前工作区不可管理宿主 Agent", "Native agents cannot be managed in this view"));
          return;
        }
        let payload: NativeAction;
        if (action === "native-capture-toggle") {
          if (!supportsNativeHooks(native.host) || native.host !== "codex" || !native.observing) return;
          payload = { swarm_id: snapshot.swarm.id, action: "capture_replies", enabled: btn.dataset.enabled === "true" };
        } else if (action === "native-observe-toggle") {
          if (!supportsNativeHooks(native.host)) return;
          payload = { swarm_id: snapshot.swarm.id, action: "observe", enabled: btn.dataset.enabled === "true" };
        } else {
          const execution = native.executions.find((item) => item.id === id);
          if (!execution || !id || !canManageNativeExecution(snapshot, execution, state.historyBrowsingMode || isReadOnly())) return;
          if (action === "native-stop") {
            if (hasNativeStopRequest(execution)) return;
            payload = { swarm_id: snapshot.swarm.id, action: "stop", execution_id: id, request_id: crypto.randomUUID() };
          } else {
            const field = [...document.querySelectorAll<HTMLTextAreaElement>("[data-native-message]")]
              .find((item) => item.dataset.nativeMessage === id);
            const message = field?.value.trim() ?? "";
            if (!message) { field?.focus(); return; }
            payload = { swarm_id: snapshot.swarm.id, action: "message", execution_id: id, request_id: crypto.randomUUID(), message,
              ...(execution.message_count != null ? { record_in_chat: true } : {}) };
          }
        }
        const busyKey = payload.action === "observe" || payload.action === "capture_replies"
          ? `${snapshot.swarm.id}:observe`
          : `${snapshot.swarm.id}:${payload.execution_id}`;
        if (!beginNativeAction(busyKey)) return;
        btn.setAttribute("disabled", "true");
        try {
          const result = await callBackendTool<{ native: NativeSnapshot }>("app_native_action", { ...payload }, {
            method: "POST", url: "/api/native", body: { ...payload },
          });
          if (state.snapshot?.swarm?.id !== snapshot.swarm.id || !result.native) return;
          state.snapshot = mergeNativeWindow({ ...state.snapshot, native: result.native }, state.snapshot);
          if (action === "native-stop") showToast(tr("已提交停止请求，等待宿主确认", "Stop requested; waiting for host confirmation"));
          else if (action === "native-message") {
            const field = [...document.querySelectorAll<HTMLTextAreaElement>("[data-native-message]")]
              .find((item) => item.dataset.nativeMessage === id);
            if (field) field.value = "";
            showToast(tr("已提交追加消息，等待宿主处理", "Message submitted; waiting for host handling"));
          }
          else if (payload.action === "capture_replies") showToast(payload.enabled ? tr("本波次将保存子席停止时的可见回复", "Saving visible child replies at stop for this wave") : tr("已停止记录后续回复", "Reply capture disabled"));
          else showToast(payload.enabled ? tr("已开启本波次观测", "Observation enabled for this wave") : tr("已关闭本波次观测", "Observation disabled for this wave"));
          render();
        } catch (err) {
          showToast(err instanceof Error ? err.message : tr("原生 Agent 操作失败", "Native agent action failed"));
          btn.removeAttribute("disabled");
        } finally {
          endNativeAction(busyKey);
        }
        return;
      }

      if (action === "dev-plan-open") {
        state.developmentPlanMode = "multi";
        const conversationId = developmentPlanConversationId();
        const key = conversationId ? developmentPlanContextKey(conversationId, state.snapshot?.swarm?.id) : null;
        if (!key || state.developmentPlanLoadedFor !== key || (!state.developmentPlanDraft && !state.developmentPlanReceipt)) {
          void loadDevelopmentPlanStatus(true);
        }
        render();
        return;
      }
      if (action === "dev-plan-use-legacy") {
        if (state.developmentPlanBusy || state.developmentPlanLoading || state.developmentPlanReceipt?.run_id) return;
        if ((state.developmentPlanDirty || state.developmentPlanPreviewId) && !window.confirm(tr(
          "返回现有技术协作流程会丢弃当前未启动的多人分工及预览。继续吗？",
          "Returning to the existing workflow discards this unstarted multi-seat plan and preview. Continue?",
        ))) return;
        state.developmentPlanMode = "legacy";
        state.developmentPlanDraft = null;
        state.developmentPlanReceipt = null;
        state.developmentPlanDirty = false;
        state.developmentPlanPreviewId = null;
        state.developmentPlanError = null;
        state.developmentPlanRequestId = crypto.randomUUID();
        render();
        return;
      }
      if (action === "dev-plan-add-task") {
        mutateDevelopmentPlan((draft) => {
          if (draft.tasks.length >= 6) return;
          draft.tasks.push({
            id: crypto.randomUUID().replaceAll("-", "").slice(0, 18), title: "", objective: "", paths: [], depends_on: [],
            author_staff_id: "", reviews: [{ id: crypto.randomUUID().replaceAll("-", "").slice(0, 18), staff_id: "", scope: "functional", required: true }],
          });
        });
        return;
      }
      if (action === "dev-plan-remove-task" && btn.dataset.task) {
        mutateDevelopmentPlan((draft) => {
          if (draft.tasks.length <= 1) return;
          draft.tasks = draft.tasks.filter((task) => task.id !== btn.dataset.task);
          for (const task of draft.tasks) task.depends_on = task.depends_on.filter((dependency) => dependency !== btn.dataset.task);
        });
        return;
      }
      if (action === "dev-plan-add-review") {
        const kind = btn.dataset.kind;
        const taskId = btn.dataset.task;
        mutateDevelopmentPlan((draft) => {
          const review: DevelopmentReviewPlan = {
            id: crypto.randomUUID().replaceAll("-", "").slice(0, 18), staff_id: "", scope: kind === "integration" ? "integration" : "functional", required: true,
          };
          if (kind === "integration") {
            if (draft.integration_reviews.length < 4) draft.integration_reviews.push(review);
          } else {
            const task = draft.tasks.find((item) => item.id === taskId);
            if (task && task.reviews.length < 4) task.reviews.push(review);
          }
        });
        return;
      }
      if (action === "dev-plan-remove-review" && btn.dataset.review) {
        const kind = btn.dataset.kind;
        const taskId = btn.dataset.index;
        mutateDevelopmentPlan((draft) => {
          if (kind === "integration") draft.integration_reviews = draft.integration_reviews.filter((review) => review.id !== btn.dataset.review);
          else {
            const task = draft.tasks.find((item) => item.id === taskId);
            if (task) task.reviews = task.reviews.filter((review) => review.id !== btn.dataset.review);
          }
        });
        return;
      }
      if (action === "dev-plan-suggest") { await runDevelopmentPlanAction("suggest"); return; }
      if (action === "dev-plan-preview") { await runDevelopmentPlanAction("preview"); return; }
      if (action === "dev-plan-start") { await runDevelopmentPlanAction("start"); return; }
      if (action === "dev-plan-refresh") { await loadDevelopmentPlanStatus(false, true); return; }
      if (action === "dev-plan-advance") {
        const task = state.developmentPlanReceipt?.tasks?.find(t => t.id === btn.dataset.task);
        if (btn.dataset.task && !task) return;
        if (task?.write_outcome_unknown && (!task.trigger || !window.confirm(tr(
          `写入 #${task.trigger} 的结果未知。已核对工作区和外部副作用，确认可以重新派发「${task.title}」？`,
          `Write #${task.trigger} has an unknown outcome. Have you checked the worktree and external effects and confirmed it is safe to retry “${task.title}”?`)))) return;
        await runDevelopmentPlanAction("advance", task ? { task_id: task.id, expected_attempt: task.attempt ?? 0,
          expected_sha: task.sha ?? task.base_sha, ...(task.write_outcome_unknown ? { inspected_trigger: task.trigger } : {}) } : {});
        return;
      }
      if (action === "dev-plan-advance-review" && btn.dataset.review) {
        const reviewId = btn.dataset.review;
        const select = Array.from(document.querySelectorAll<HTMLSelectElement>("[data-dev-plan-replacement-review]"))
          .find((item) => item.dataset.devPlanReplacementReview === reviewId);
        const reviewTask = state.developmentPlanReceipt?.tasks?.find((task) => task.reviews.some((review) => review.id === reviewId));
        const review = (reviewTask?.reviews ?? state.developmentPlanReceipt?.integration_reviews)?.find(r => r.id === reviewId);
        if (!review) return;
        const replacementId = select?.value || review.staff_id;
        await runDevelopmentPlanAction("advance", {
          review_id: reviewId,
          expected_attempt: review.attempt, expected_sha: review.sha ?? undefined,
          ...(reviewTask ? { task_id: reviewTask.id } : {}),
          ...(replacementId ? { replacement_staff_id: replacementId } : {}),
        });
        return;
      }
      if (action === "dev-plan-verify") { await runDevelopmentPlanAction("verify"); return; }
      if (action === "dev-plan-confirm") { await runDevelopmentPlanAction("confirm"); return; }

      if (action === "team-dwf-select-step" && btn.dataset.stepId) {
        state.teamWorkflowDefaultsSelectedStep = btn.dataset.stepId;
        render();
        return;
      }
      if (action === "team-dwf-save") {
        await saveTeamWorkflowDefaults();
        return;
      }
      if (action === "team-dwf-reload") {
        if (state.teamWorkflowDefaultsDirty && !window.confirm(tr(
          "放弃未保存的团队默认流程修改并重新加载？",
          "Discard unsaved team workflow edits and reload?",
        ))) return;
        const teamId = state.teamWorkflowDefaultsTeamId;
        if (!teamId) return;
        const workflowId = state.teamWorkflowDefaultsWorkflowId;
        teamWorkflowDefaultsGeneration += 1;
        state.teamWorkflowDefaults = null;
        state.teamWorkflowDefaultsDirty = false;
        state.teamWorkflowDefaultsLoading = false;
        state.teamWorkflowDefaultsError = null;
        void loadTeamWorkflowDefaults(teamId, workflowId);
        return;
      }
      if (action === "dwf-go-team-architecture") {
        state.teamWorkflowView = "deliverables";
        const teamId = state.snapshot?.team?.id ?? preferredTeamWorkflowId(state.snapshot!);
        const routeWorkflow = state.deliverableWorkflow?.route?.workflow_id;
        if (routeWorkflow) state.teamWorkflowDefaultsWorkflowId = routeWorkflow;
        state.teamWorkflowDefaultsTeamId = teamId;
        goGlobal("staff");
        if (teamId && (state.teamWorkflowDefaults?.team_id !== teamId ||
            state.teamWorkflowDefaults.workflow_id !== state.teamWorkflowDefaultsWorkflowId)) {
          state.teamWorkflowDefaults = null;
          state.teamWorkflowDefaultsDirty = false;
          state.teamWorkflowDefaultsLoading = false;
          void loadTeamWorkflowDefaults(teamId, state.teamWorkflowDefaultsWorkflowId);
        }
        render();
        return;
      }
      if (action === "dwf-open") {
        state.deliverableWorkflowOpen = true;
        render();
        if (swarmId && !state.deliverableWorkflow) void loadDeliverableWorkflow();
        return;
      }
      if (action === "dwf-close") {
        state.deliverableWorkflowOpen = false;
        render();
        return;
      }
      if (action === "dwf-context-toggle") {
        state.deliverableWorkflowContextOpen = !state.deliverableWorkflowContextOpen;
        render();
        return;
      }
      if (action === "dwf-select-step" && btn.dataset.stepId) {
        state.deliverableWorkflowSelectedStep = btn.dataset.stepId;
        render();
        return;
      }
      if (action === "dwf-reload") {
        const confirmed = window.confirm(tr("丢弃本地未保存编辑并载入服务端最新草案？", "Discard local unsaved edits and reload the latest server draft?"));
        if (!confirmed) return;
        deliverableWorkflowRequestGeneration += 1;
        state.deliverableWorkflowDirty = false;
        state.stepMaterialDrafts = {};
        state.deliverableWorkflowError = null;
        await loadDeliverableWorkflow();
        return;
      }
      if (action === "dwf-save") {
        await mutateDeliverableWorkflow("save_draft");
        return;
      }
      if (action === "dwf-start") {
        await mutateDeliverableWorkflow("start");
        return;
      }
      if (action === "dwf-rerun") {
        await mutateDeliverableWorkflow("start", { force_new_request: true });
        return;
      }
      if (action === "dwf-add-material") {
        mutateDeliverableDraft((draft) => { draft.materials.push({ label: "", content: "" }); });
        render();
        return;
      }
      if (action === "dwf-remove-material") {
        const index = Number(btn.dataset.index);
        if (Number.isInteger(index)) mutateDeliverableDraft((draft) => { draft.materials.splice(index, 1); });
        render();
        return;
      }
      if (action === "dwf-reassign" && btn.dataset.stepId) {
        await mutateDeliverableWorkflow("reassign", {
          run_id: state.deliverableWorkflow?.run?.id,
          step_id: btn.dataset.stepId,
          staff_id: state.deliverableWorkflowAssignees[btn.dataset.stepId] || null,
        });
        return;
      }
      if (action === "dwf-return" && btn.dataset.stepId) {
        await mutateDeliverableWorkflow("return", {
          run_id: state.deliverableWorkflow?.run?.id,
          step_id: btn.dataset.stepId,
        });
        return;
      }
      if (action === "refresh-now") {
        await refreshDashboard(false, true);
        return;
      }
      if (action === "select-vendor" && btn.dataset.vendor) {
        state.selectedVendor = btn.dataset.vendor as RealBackendId;
        state.selectedAgyCompany = null;
        state.agyCompanyDraft = null;
        render();
        return;
      }
      if (action === "select-agy-company" && btn.dataset.company) {
        if (state.selectedAgyCompany !== btn.dataset.company) state.agyCompanyDraft = null;
        state.selectedAgyCompany = btn.dataset.company;
        state.selectedVendor = "agy";
        render();
        const companyId = btn.dataset.company;
        void loadAgyCompanyModels(companyId);
        window.requestAnimationFrame(() => {
          if (state.selectedAgyCompany !== companyId) return;
          document.querySelector(".campus-page .campus-inspector")?.scrollIntoView({ block: "start", inline: "nearest" });
        });
        return;
      }
      if (action === "refresh-agy-company-models" && btn.dataset.company) {
        await loadAgyCompanyModels(btn.dataset.company, true);
        return;
      }
      if (action === "open-agy-company-import") {
        state.agyImportOpen = true;
        state.agyImportAccounts = [];
        state.agyImportPicked.clear();
        await loadAgyCompanyAccounts();
        return;
      }
      if (action === "close-agy-company-import") {
        if (!state.agyCompanySaving) {
          state.agyImportOpen = false;
          state.agyImportPicked.clear();
          state.agyImportAccounts = [];
          render();
        }
        return;
      }
      if (action === "add-agy-companies" && state.agyImportPicked.size) {
        const ids = [...state.agyImportPicked];
        await mutateAgyCompany({ op: "add", account_ids: ids }, (companies) => {
          if (state.companyFilterBackend !== "all" && state.companyFilterBackend !== "agy") {
            state.companyFilterBackend = "all";
          }
          state.selectedAgyCompany = companies.find((entry) => entry.id === `agy-${ids[0]}`)?.id ?? null;
          state.selectedVendor = "agy";
          state.agyCompanyDraft = null;
          state.agyImportOpen = false;
          state.agyImportPicked.clear();
          state.agyImportAccounts = [];
          showToast(tr("已添加外包公司", "Companies added"));
          if (state.selectedAgyCompany) void loadAgyCompanyModels(state.selectedAgyCompany);
        });
        return;
      }
      if ((action === "save-agy-company" || action === "toggle-agy-company") && btn.dataset.company) {
        const company = state.snapshot?.agy_companies?.find((entry) => entry.id === btn.dataset.company);
        if (!company) return;
        const edit = action === "save-agy-company";
        const draft = edit && state.agyCompanyDraft?.id === company.id ? state.agyCompanyDraft : null;
        await mutateAgyCompany({ op: "update", id: company.id, config: {
          name: draft?.name ?? company.name, enabled: edit ? company.enabled : !company.enabled,
          default_model: draft ? draft.model.trim() || null : company.default_model,
          default_effort: draft ? draft.effort || null : company.default_effort,
        } }, () => {
          if (edit && state.agyCompanyDraft?.id === company.id) state.agyCompanyDraft = null;
          showToast(tr("已保存公司配置", "Company settings saved"));
        });
        return;
      }
      if (action === "filter-company-backend") {
        state.companyFilterBackend = btn.dataset.backend ?? "all";
        reconcileAgySelection();
        render();
        return;
      }
      if (action === "open-company-editor") {
        state.companyEditorDraft = {
          mode: "create", id: "", backend: state.companyFilterBackend === "all" ? "codex" : state.companyFilterBackend,
          name: "", profile_dir: "", env_file: "", default_model: "", default_effort: "", enabled: true,
          clearProfileDir: false, clearEnvFile: false,
        };
        render();
        document.getElementById("company-editor-name")?.focus();
        return;
      }
      if (action === "edit-company" && btn.dataset.company) {
        const entry = state.snapshot?.companies?.find((item) => item.id === btn.dataset.company);
        if (!entry) return;
        state.companyEditorDraft = {
          mode: "edit", id: entry.id, backend: entry.backend, name: entry.name,
          profile_dir: "", env_file: "", default_model: entry.default_model ?? "",
          default_effort: entry.default_effort ?? "", enabled: entry.enabled,
          existingProfileHint: entry.profile_hint ?? null,
          existingHasProfileDir: entry.has_profile_dir, existingHasEnvFile: entry.has_env_file,
          clearProfileDir: false, clearEnvFile: false,
        };
        render();
        document.getElementById("company-editor-name")?.focus();
        return;
      }
      if (action === "close-company-editor") {
        state.companyEditorDraft = null;
        render();
        return;
      }
      if (action === "save-company" && state.companyEditorDraft) {
        syncCompanyEditorFromDom();
        const d = state.companyEditorDraft;
        if (!d.name.trim()) {
          showToast(tr("请填写公司名称", "Company name is required"));
          document.getElementById("company-editor-name")?.focus();
          return;
        }
        let payload: Record<string, unknown>;
        if (d.mode === "create") {
          payload = {
            op: "upsert",
            company: {
              backend: d.backend, name: d.name, profile_dir: d.profile_dir || null,
              env_file: d.env_file || null, default_model: d.default_model || null,
              default_effort: d.default_effort || null, enabled: d.enabled,
            },
          };
        } else {
          // Only send paths the user actually changed. Omitting the key tells the server to keep
          // the stored value; explicit null clears it; a string replaces it.
          payload = { op: "update", id: d.id, config: buildCompanyUpdateConfig(d) };
        }
        await mutateCompanies(payload, () => {
          if (d.id && state.agyCompanyDraft?.id === d.id) state.agyCompanyDraft = null;
          state.companyEditorDraft = null;
          showToast(tr("已保存公司配置", "Company settings saved"));
        });
        return;
      }
      if ((action === "toggle-company-enabled" || action === "clear-company-cooldown" || action === "delete-company") && btn.dataset.company) {
        const id = btn.dataset.company;
        if (action === "delete-company" && !window.confirm(tr("确认删除这家注册公司？历史用量不会被改写。", "Delete this registered company? Historical usage is preserved."))) return;
        const payload = action === "toggle-company-enabled"
          ? { op: "update", id, config: { enabled: btn.getAttribute("aria-pressed") !== "true" } }
          : action === "clear-company-cooldown"
            ? { op: "clear_cooldown", id }
            : { op: "delete", id };
        await mutateCompanies(payload, () => {
          if (state.agyCompanyDraft?.id === id) state.agyCompanyDraft = null;
          showToast(action === "delete-company" ? tr("已删除公司", "Company deleted") : tr("操作已完成", "Done"));
        });
        return;
      }
      if (action === "open-custom-agent-editor") {
        state.customAgentEditorDraft = {
          mode: "create", id: "custom:agent", label: "", command: "", args: "", env: "",
          default_model: "", default_effort: "", supports_strict_readonly: false, enabled: true,
          clearArgs: false, clearEnv: false,
        };
        render();
        document.getElementById("custom-agent-slug")?.focus();
        return;
      }
      if (action === "edit-custom-agent" && btn.dataset.agent) {
        const entry = state.snapshot?.custom_agents?.find((item) => item.id === btn.dataset.agent);
        if (!entry) return;
        // Never prefill command/args/env with redacted values: an unchanged save must preserve them.
        state.customAgentEditorDraft = {
          mode: "edit", id: entry.id, label: entry.label, command: "", args: "", env: "",
          default_model: entry.default_model ?? "", default_effort: entry.default_effort ?? "",
          supports_strict_readonly: entry.supports_strict_readonly, enabled: entry.enabled,
          existingCommandBasename: entry.command_basename, existingArgsCount: entry.args_count,
          existingEnvKeys: entry.env_keys ?? [], clearArgs: false, clearEnv: false,
        };
        render();
        document.getElementById("custom-agent-label")?.focus();
        return;
      }
      if (action === "close-custom-agent-editor") {
        state.customAgentEditorDraft = null;
        render();
        return;
      }
      if (action === "save-custom-agent" && state.customAgentEditorDraft) {
        syncCustomAgentEditorFromDom();
        const d = state.customAgentEditorDraft;
        const isCreate = d.mode === "create";
        if (!d.label.trim() || (isCreate && !d.command.trim())) {
          showToast(tr("请填写显示名称和可执行命令", "Label and command are required"));
          return;
        }
        if (isCreate) {
          const agent = {
            id: d.id, label: d.label, command: d.command,
            args: parseAgentArgs(d.args), env: parseAgentEnv(d.env),
            default_model: d.default_model || null, default_effort: d.default_effort || null,
            supports_strict_readonly: d.supports_strict_readonly, enabled: d.enabled,
          };
          await mutateCustomAgents({ op: "upsert", agent }, () => {
            state.customAgentEditorDraft = null;
            showToast(tr("已保存自定义 Agent", "Custom agent saved"));
          });
          return;
        }
        // Incremental edit: only include command/args/env when the user actually changed them.
        // Malformed input must keep the stored config: show the error and send nothing.
        let patch: Record<string, unknown>;
        try {
          patch = buildCustomAgentPatch(d);
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err));
          return;
        }
        await mutateCustomAgents({ op: "update", id: d.id, agent: patch }, () => {
          state.customAgentEditorDraft = null;
          showToast(tr("已保存自定义 Agent", "Custom agent saved"));
        });
        return;
      }
      if (action === "delete-custom-agent" && btn.dataset.agent) {
        if (!window.confirm(tr("确认删除该自定义 Agent？", "Delete this custom agent?"))) return;
        await mutateCustomAgents({ op: "delete", id: btn.dataset.agent }, () => {
          showToast(tr("已删除自定义 Agent", "Custom agent deleted"));
        });
        return;
      }
      if (action === "inspect-vendor-staff" && btn.dataset.backend) {
        state.selectedVendor = btn.dataset.backend as RealBackendId;
        state.selectedAgyCompany = null;
        state.globalTab = "hr";
        state.globalHrSection = "staff";
        state.staffQuery = btn.dataset.backend;
        if (!state.modelsLoaded && !state.modelsLoading) void loadBackendModels(false);
        render();
        return;
      }
      if (action === "go-global-hr" || action === "go-global-rules" || action === "go-settings" || action === "edit-backend-rules" ||
          action === "new-global-identity" || action === "edit-global-identity") {
        if (action === "edit-backend-rules" && btn.dataset.backend) {
          state.selectedVendor = btn.dataset.backend as RealBackendId;
        }
        goGlobal(action === "go-global-hr" ? "companies" : "rules");
        if (action === "new-global-identity" || action === "edit-global-identity") state.policyEditScope = "global_ui";
        if (action === "new-global-identity") state.newIdentityOpen = true;
        if (action === "edit-global-identity") state.expandedIdentityId = btn.dataset.identity ?? null;
        render();
        if (action === "edit-backend-rules" && btn.dataset.backend) {
          document.getElementById(`backend-${btn.dataset.backend}`)?.scrollIntoView({ block: "center" });
        }
        if (action === "edit-global-identity" && btn.dataset.identity) {
          document.querySelector(`[data-identity-editor="${CSS.escape(btn.dataset.identity)}"]`)?.scrollIntoView({ block: "start" });
        }
        if (action === "new-global-identity") document.getElementById("new-id-key")?.focus();
        await refreshDashboard();
        return;
      }
      if (action === "toggle-team-drawer") {
        state.historyDrawerOpen = !state.historyDrawerOpen;
        if (!state.historyDrawerOpen) state.newWaveFormOpen = false;
        render();
        return;
      }
      if (action === "toggle-team-dock") {
        state.teamDockOpen = !state.teamDockOpen;
        render();
        return;
      }
      if (action === "close-team-dock") {
        state.teamDockOpen = false;
        render();
        return;
      }
      if (action === "dock-jump-worker" && worker && swarmId) {
        state.teamDockOpen = false;
        await jumpToWorker(swarmId, worker);
        return;
      }
      if (action === "copy-handoff" && pendingHandoff) { await copyText(pendingHandoff); return; }
      if (action === "attach-team") {
        const teamId = btn.dataset.teamId;
        if (teamId) await manageTeam("attach", teamId, btn.dataset.swarmId);
        return;
      }
      if (action === "attach-archive-team" && btn.dataset.teamId) {
        if (window.confirm(tr("确认将该主会话的团队接入当前正在浏览的窗口？（不会跳回原窗口）", "Attach this session's team to your current window? (Does not switch to the original window)"))) {
          await manageTeam("attach", btn.dataset.teamId, btn.dataset.swarmId);
        }
        return;
      }
      if (action === "set-archive-view" && (btn.dataset.view === "cards" || btn.dataset.view === "list")) {
        state.archiveViewMode = btn.dataset.view;
        render();
        return;
      }
      if (action === "clear-archive-filters") {
        state.archiveQuery = "";
        state.archiveRepoFilter = "all";
        render();
        return;
      }
      if (action === "toggle-archive-unassigned") {
        state.archiveUnassignedOpen = !state.archiveUnassignedOpen;
        render();
        return;
      }
      if (action === "open-archive-session" && btn.dataset.convId) {
        state.selectedArchiveConvId = btn.dataset.convId;
        state.archiveRenamingConvId = null;
        render();
        return;
      }
      if (action === "close-archive-session") {
        state.selectedArchiveConvId = null;
        state.archiveRenamingConvId = null;
        render();
        return;
      }
      if (action === "start-rename-conv" && btn.dataset.convId) {
        state.archiveRenamingConvId = btn.dataset.convId;
        render();
        document.getElementById("archive-rename-input")?.focus();
        return;
      }
      if (action === "cancel-rename-conv") {
        state.archiveRenamingConvId = null;
        render();
        return;
      }
      if (action === "save-rename-conv" && btn.dataset.convId) {
        const inp = document.getElementById("archive-rename-input") as HTMLInputElement | null;
        const name = inp?.value.trim() ?? "";
        const ok = await mutateArchiveAction(
          { action: "rename_conversation", target_conversation_id: btn.dataset.convId, name: name || null },
          name ? tr("已更新主会话名称", "Updated session name") : tr("已恢复默认会话名称", "Restored default session name"),
        );
        if (ok) {
          state.archiveRenamingConvId = null;
          render();
        }
        return;
      }
      if (action === "unassign-wave-conv" && btn.dataset.swarmId) {
        await mutateArchiveAction(
          { action: "assign_conversation", swarm_id: btn.dataset.swarmId, target_conversation_id: null },
          tr("已移回未归属列表", "Moved back to unassigned"),
        );
        return;
      }
      if (action === "copy-conv-id" && btn.dataset.convId) {
        await copyText(btn.dataset.convId);
        return;
      }
      if (action === "copy-conv-title" && btn.dataset.convTitle) {
        await copyText(btn.dataset.convTitle);
        return;
      }
      if (action === "insert-conv-link" && btn.dataset.convId && state.canSendMessage && mcpApp) {
        const labelText = (btn.dataset.convTitle || btn.dataset.convId).replace(/[\[\]]/g, "");
        await mcpApp.sendMessage({
          role: "user",
          content: [
            {
              type: "text",
              text: `[打开原会话：${labelText}](conversation://${btn.dataset.convId})`,
            },
          ],
        });
        showToast(tr("已在当前对话插入原会话链接，点击气泡链接即可跳转", "Inserted original session link in chat"));
        return;
      }
      if (action === "enter-workbench") {
        const sid = btn.dataset.swarmId?.trim() || resolveLiveWorkbenchSwarm(state.snapshot, state)?.swarmId;
        if (sid) await enterWorkbench(sid, btn.dataset.teamId ?? null);
        return;
      }
      if (action === "back-session" || action === "exit-history-mode" || (action === "open-history-swarm" && btn.dataset.swarmId)) {
        const open = action === "open-history-swarm";
        if (open && !state.historyBrowsingMode) state.historyFromGlobal = currentSurface() === "global";
        state.historyBrowsingMode = open;
        state.historyDrawerOpen = false;
        if (action === "back-session") state.globalOverride = false;
        else if (!open && action === "exit-history-mode" && state.historyFromGlobal) {
          state.globalOverride = state.surfaceMode !== "global";
          state.globalTab = "history";
        }
        state.activeTab = "detail";
        state.historySwarmId = open ? btn.dataset.swarmId! : null;
        state.historyTeamId = open ? btn.dataset.teamId ?? null : null;
        pollScheduler.bumpEpoch();
        resetWorkerSelection();
        await refreshDashboard(false, true).catch((err) => showToast(String(err)));
        return;
      }
      if (action === "toggle-language" || action === "pref-language") {
        const language = action === "pref-language" ? (btn.dataset.value === "en" ? "en" : "zh-CN")
          : getLanguage() === "en" ? "zh-CN" : "en";
        await savePreferences({ language });
        return;
      }
      if (action === "pref-theme") {
        const theme = btn.dataset.value;
        if (theme === "dark" || theme === "light" || theme === "system") await savePreferences({ theme });
        return;
      }
      if (action === "staff-filter") { state.staffFilter = btn.dataset.filter ?? "all"; render(); return; }
      if (action === "studio-peek-worker" && worker) {
        state.studioPeekWorker = state.studioPeekWorker === worker ? null : worker;
        render();
        return;
      }
      if (action === "close-studio-peek") {
        state.studioPeekWorker = null;
        render();
        return;
      }
      if (action === "open-staff-recruit") {
        state.staffEditorDraft = buildStaffDraft("create");
        render();
        if (state.staffEditorDraft.company_id) void loadAgyCompanyModels(state.staffEditorDraft.company_id);
        else if (!state.modelsLoaded && !state.modelsLoading) void loadBackendModels(false);
        return;
      }
      if (action === "edit-staff-member" && btn.dataset.staffId && state.snapshot) {
        const target = state.snapshot.staff_roster?.find((m) => m.id === btn.dataset.staffId);
        if (target) {
          state.staffEditorDraft = buildStaffDraft("edit", target);
          render();
          if (target.company_id) void loadAgyCompanyModels(target.company_id);
          else if (!state.modelsLoaded && !state.modelsLoading) void loadBackendModels(false);
        }
        return;
      }
      if (action === "pick-staff-avatar" && btn.dataset.avatar && state.staffEditorDraft) {
        syncStaffDraftFromDom();
        state.staffEditorDraft.avatar = btn.dataset.avatar as StaffAvatarId;
        render();
        return;
      }
      if (action === "close-staff-modal") {
        if (!state.staffSaving) {
          state.staffEditorDraft = null;
          render();
        }
        return;
      }
      if (action === "save-staff-member" && state.staffEditorDraft) {
        syncStaffDraftFromDom();
        const d = state.staffEditorDraft;
        if (!d.name.trim()) {
          showToast(tr("请填写员工花名", "Employee name is required"));
          document.getElementById("staff-edit-name")?.focus();
          return;
        }
        await mutateStaffRoster(
          {
            op: "upsert",
            member: {
              ...(d.id ? { id: d.id } : {}),
              name: d.name.trim(),
              title: d.title.trim() || d.name.trim(),
              avatar: d.avatar,
              backend: d.backend,
              model: d.model.trim() || undefined,
              effort: d.effort.trim() || null,
              role: d.role,
              capability: d.capability,
              identity_id: d.identity_id.trim() || null,
              company_id: d.company_id || null,
              bio: d.bio.trim() || null,
              enabled: d.enabled,
            },
          },
          d.mode === "create" ? tr("已招募新员工", "Recruited employee") : tr("已保存员工档案", "Saved employee profile"),
        );
        return;
      }
      if (action === "delete-staff-member" && btn.dataset.staffId) {
        if (window.confirm(tr("从立体工牌花名册中移除该员工？", "Remove this employee from your roster?"))) {
          await mutateStaffRoster({ op: "delete", id: btn.dataset.staffId }, tr("已移除员工", "Removed employee"));
        }
        return;
      }
      if (action === "reset-staff-roster") {
        if (window.confirm(tr("恢复默认 5 位常驻员工档案？", "Reset roster to the 5 default employees?"))) {
          await mutateStaffRoster({ op: "reset" }, tr("已恢复默认员工档案", "Reset default roster"));
        }
        return;
      }
      if (action === "open-advanced-rules") {
        state.advancedRulesOpen = true;
        render();
        return;
      }
      if (action === "close-advanced-rules") {
        state.advancedRulesOpen = false;
        render();
        return;
      }
      if (action === "flow-set-mode" && btn.dataset.mode) {
        const mode = btn.dataset.mode as TeamFlowMode;
        if (mode === "economy" || mode === "balanced" || mode === "rigorous") {
          mutateTeamFlowDraft((draft) => {
            draft.active_mode = mode;
          });
        }
        return;
      }
      if (action === "flow-toggle-council") {
        mutateTeamFlowDraft((draft) => {
          const cfg = draft.modes[draft.active_mode];
          cfg.council_enabled = !cfg.council_enabled;
          draft.enabled = true;
        });
        return;
      }
      if (action === "flow-set-council-mode" && btn.dataset.councilMode) {
        const cm = btn.dataset.councilMode as CouncilMode;
        if (cm === "host_plus_one" || cm === "dual_external") {
          mutateTeamFlowDraft((draft) => {
            const cfg = draft.modes[draft.active_mode];
            cfg.council_mode = cm;
            draft.enabled = true;
          });
        }
        return;
      }
      if (action === "flow-assign-staff" && btn.dataset.station && btn.dataset.staffId) {
        const station = btn.dataset.station as FlowStationKey;
        if (station === "council" || station === "execute" || station === "review") {
          assignStaffToFlowStation(station, btn.dataset.staffId);
        }
        return;
      }
      if (action === "flow-move-slot" && btn.dataset.station && btn.dataset.index && btn.dataset.dir) {
        const station = btn.dataset.station as FlowStationKey;
        const idx = Number(btn.dataset.index);
        const dir = btn.dataset.dir === "up" ? -1 : 1;
        if (station === "council" || station === "execute" || station === "review") {
          mutateTeamFlowDraft((draft) => {
            const list = draft.modes[draft.active_mode][stationSlotsKey(station)];
            const targetIdx = idx + dir;
            if (idx >= 0 && targetIdx >= 0 && idx < list.length && targetIdx < list.length) {
              const tmp = list[idx]!;
              list[idx] = list[targetIdx]!;
              list[targetIdx] = tmp;
              draft.enabled = true;
            }
          });
        }
        return;
      }
      if (action === "flow-remove-slot" && btn.dataset.station && btn.dataset.index) {
        const station = btn.dataset.station as FlowStationKey;
        const idx = Number(btn.dataset.index);
        if (station === "council" || station === "execute" || station === "review") {
          mutateTeamFlowDraft((draft) => {
            const list = draft.modes[draft.active_mode][stationSlotsKey(station)];
            if (idx >= 0 && idx < list.length) {
              list.splice(idx, 1);
              draft.enabled = true;
            }
          });
        }
        return;
      }
      if (action === "flow-reset" && state.snapshot) {
        if (window.confirm(tr("恢复默认团队流程编排？", "Reset team flow to default slots?"))) {
          const cur = effectiveTeamFlowProfile(state.snapshot);
          await persistTeamFlow(
            { op: "reset", expected_revision: cur.revision },
            tr("已恢复默认团队流程", "Reset Team Flow"),
          );
        }
        return;
      }
      if (action === "toggle-company" && btn.dataset.backend) {
        const backend = btn.dataset.backend as RealBackendId;
        if (!state.snapshot || !REAL_BACKENDS.includes(backend) || state.savingBackends.has(backend)) return;
        const enabled = !getSavedBackendConfig(state.snapshot, backend).enabled;
        state.savingBackends.add(backend);
        render();
        try { await saveBackendUpdates([{ backend, enabled }], t("actionComplete")); }
        finally { state.savingBackends.delete(backend); render(); }
        return;
      }
      if (action === "set-flow-section") {
        state.flowSection = btn.dataset.section === "workflow" || btn.dataset.section === "deliverables" || btn.dataset.section === "timeline" ? btn.dataset.section : "graph";
        if (state.flowSection !== "timeline") stopTimelineReplay();
        if (state.flowSection !== "graph") {
          stopGraphReplay(true);
          hoveredGraphTarget = null;
        }
        if (state.flowSection === "workflow") {
          state.deliverableWorkflowOpen = true;
          if (!state.deliverableWorkflow) void loadDeliverableWorkflow();
          const conversationId = developmentPlanConversationId();
          const key = conversationId ? developmentPlanContextKey(conversationId, state.snapshot?.swarm?.id) : null;
          if (key && (state.developmentPlanLoadedFor !== key || state.developmentPlanReceipt?.run_id)) void loadDevelopmentPlanStatus(false, true);
        }
        render();
        return;
      }
      if (action?.startsWith("timeline-")) {
        const timeline = state.timeline;
        if (action === "timeline-jump") {
          const id = Number(btn.dataset.eventId);
          if (!Number.isSafeInteger(id) || !document.querySelector(`[data-timeline-event="${id}"]`)) return;
          stopTimelineReplay();
          timeline.highlightedId = id;
          render();
          scrollToTimelineEvent(id, true);
          return;
        }
        timeline.highlightedId = null;
        if (action === "timeline-replay") {
          if (timeline.playing) stopTimelineReplay();
          else {
            const count = timelineSelection().length;
            if (!count) return;
            timeline.playing = true;
            timeline.replayCount = 0;
            timelineReplayTimer = window.setInterval(advanceTimelineReplay, Math.max(160, Math.min(520, 24_000 / count)));
            advanceTimelineReplay();
          }
          render();
          document.querySelector<HTMLButtonElement>('[data-action="timeline-replay"]')?.focus({ preventScroll: true });
          return;
        }
        stopTimelineReplay();
        const filter = btn.dataset.filter as TimelineFilter | undefined;
        if (action === "timeline-filter" && filter && TIMELINE_FILTERS.includes(filter)) timeline.filter = filter;
        else if (action === "timeline-milestones") timeline.milestones = !timeline.milestones;
        else if (action === "timeline-actor") timeline.actor = timeline.actor === btn.dataset.actor ? null : btn.dataset.actor ?? null;
        else if (action === "timeline-clear-actor") timeline.actor = null;
        render();
        const next = [...document.querySelectorAll<HTMLButtonElement>(".mesh-timeline button")].find((candidate) =>
          candidate.dataset.action === action && candidate.dataset.filter === btn.dataset.filter && candidate.dataset.actor === btn.dataset.actor);
        (next ?? document.querySelector<HTMLButtonElement>('[data-action="timeline-filter"][aria-pressed="true"]'))?.focus({ preventScroll: true });
        return;
      }
      if (action === "toggle-board-search") { state.boardSearchOpen = !state.boardSearchOpen; if (!state.boardSearchOpen) state.boardSearchQuery = ""; render(); document.getElementById("board-search-input")?.focus(); return; }
      if (action === "toggle-board-filters") { state.boardFiltersOpen = !state.boardFiltersOpen; render(); return; }
      if (action === "set-workbench-filter" && btn.dataset.filter) {
        const next = normalizeWorkbenchFilter(btn.dataset.filter);
        state.workbenchFilter = next === state.workbenchFilter ? "all" : next;
        render();
        return;
      }
      if (action === "set-review-tab") {
        state.reviewTab = normalizeReviewTab(btn.dataset.reviewTab);
        render();
        return;
      }
      if (action === "open-new-wave") {
        state.teamDockOpen = false;
        state.historyDrawerOpen = true;
        state.newWaveFormOpen = true;
        render();
        document.getElementById("team-wave-title")?.focus();
        return;
      }
      if (action === "finish-swarm") {
        state.finishDiscardMode = false;
        await runSwarmAction("finish");
        return;
      }
      if (action === "finish-swarm-discard" || action === "start-finish-discard") {
        state.finishDiscardMode = true;
        // Preflight first so the user sees exactly which isolated worktrees would be discarded.
        if (state.finishBlockedItems.length === 0) await runSwarmAction("finish");
        else render();
        return;
      }
      if (action === "cancel-finish-discard") {
        state.finishDiscardMode = false;
        render();
        return;
      }
      if (action === "confirm-finish-discard") {
        const picks = [...document.querySelectorAll<HTMLInputElement>('input[name="finish-discard-worker"]:checked')];
        const reason = document.querySelector<HTMLInputElement>("#finish-discard-reason")?.value.trim() ?? "";
        if (picks.length === 0 || !reason) {
          showToast(getLanguage() === "en"
            ? "Select at least one seat and enter a reason."
            : "请至少勾选一个工位并填写原因。");
          return;
        }
        await runSwarmAction("finish", {
          discard: picks.map((pick) => ({
            worker_name: pick.value,
            expected_head: pick.dataset.expectedHead || null,
            reason,
          })),
        });
        return;
      }
      if (action === "gc-swarm") {
        await runSwarmAction("gc");
        return;
      }
      if ((action === "retire-worker" || action === "discard-worker") && worker) {
        await runSeatLifecycleAction(action === "retire-worker" ? "retire" : "discard", worker);
        return;
      }
      if (action === "toggle-office") { state.officeBannerExpanded = !state.officeBannerExpanded; render(); return; }
      if (action === "toggle-blackboard") {
        state.blackboardOpen = !state.blackboardOpen;
        render();
        document.querySelector<HTMLElement>(state.blackboardOpen ? "#coordination-board-title" : ".blackboard-toggle")?.focus({ preventScroll: true });
        return;
      }
      if (action === "filter-blackboard") {
        const section = btn.dataset.section;
        if (section !== "risks" && section !== "results" && section !== "briefs" && section !== "all") return;
        state.blackboardSection = state.blackboardSection === section ? "all" : section;
        render();
        const list = document.querySelector<HTMLElement>(".blackboard-list");
        const filter = [...document.querySelectorAll<HTMLButtonElement>(".blackboard-filter")].find((item) => item.dataset.section === section);
        (filter ?? document.querySelector<HTMLButtonElement>(".blackboard-filter"))?.focus({ preventScroll: true });
        window.requestAnimationFrame(() => { if (list) list.scrollTop = 0; });
        return;
      }
      if (action === "filter-board-sender") {
        const sender = btn.dataset.sender ?? null;
        state.boardSenderFilter = sender === state.boardSenderFilter ? null : sender;
        render();
        const selected = sender && [...document.querySelectorAll<HTMLButtonElement>(".chat-person")].find((item) => item.dataset.sender === sender);
        (selected || document.querySelector<HTMLElement>(".chat-people button"))?.focus({ preventScroll: true });
        return;
      }
      if (action === "graph-replay") {
        const total = state.snapshot?.dispatch_graph?.timeline.length ?? 0;
        if (!total) return;
        if (graphReplayTimer !== null) stopGraphReplay();
        else {
          if (state.graphReplayCount === null || state.graphReplayCount >= total) state.graphReplayCount = 0;
          state.selectedGraphNodeId = state.selectedGraphEdgeId = null;
          graphReplayTimer = window.setInterval(advanceGraphReplay, Math.max(180, Math.min(850, 24000 / total)));
          advanceGraphReplay();
          return;
        }
        renderGraphControlChange();
        return;
      }
      if (action === "graph-step") {
        stopGraphReplay();
        advanceGraphReplay();
        return;
      }
      if (action === "graph-replay-exit") {
        stopGraphReplay(true);
        state.selectedGraphNodeId = state.selectedGraphEdgeId = null;
        render();
        document.querySelector<HTMLButtonElement>('[data-action="graph-replay"]')?.focus({ preventScroll: true });
        return;
      }
      if (action === "graph-zoom-in") {
        state.graphFitMode = false;
        state.graphZoom = Math.min(1.8, Number((state.graphZoom + 0.15).toFixed(2)));
        renderGraphControlChange();
        return;
      }
      if (action === "graph-zoom-out") {
        state.graphFitMode = false;
        state.graphZoom = Math.max(0.5, Number((state.graphZoom - 0.15).toFixed(2)));
        renderGraphControlChange();
        return;
      }
      if (action === "graph-zoom-reset") {
        state.graphFitMode = false;
        state.graphZoom = 1;
        renderGraphControlChange();
        return;
      }
      if (action === "graph-zoom-fit") {
        state.graphFitMode = true;
        syncGraphFitToDom();
        renderGraphControlChange();
        return;
      }
      if (action === "graph-clear-selection") {
        hoveredGraphTarget = null;
        state.selectedGraphNodeId = state.selectedGraphEdgeId = null;
        render();
        return;
      }
      if (action === "select-graph-edge" && btn.dataset.edgeId) {
        stopGraphReplay();
        hoveredGraphTarget = null;
        state.selectedGraphNodeId = null;
        state.selectedGraphEdgeId = btn.dataset.edgeId;
        render();
        return;
      }
      if (action === "select-graph-node" && btn.dataset.nodeId) {
        stopGraphReplay();
        hoveredGraphTarget = null;
        state.selectedGraphEdgeId = null;
        state.selectedGraphNodeId = btn.dataset.nodeId;
        render();
        return;
      }
      if (action === "set-post-mode") { state.silentPost = btn.dataset.silent === "true"; render(); document.getElementById("board-input")?.focus(); return; }
      if (action === "close-worker-detail") { state.workerDetailOpen = false; render(); syncWorkbenchPollCadence(); return; }
      if (action === "respond-approval" && btn.dataset.approvalId && btn.dataset.swarmId) {
        const approvalId = btn.dataset.approvalId;
        const approvalSwarmId = btn.dataset.swarmId;
        const workerName = btn.dataset.worker ?? state.selectedWorkerName ?? "";
        const decision = btn.dataset.decision === "allow_once" || btn.dataset.decision === "reject_once" ? btn.dataset.decision : null;
        if (!decision) return;
        if (!canRespondApproval(
          state.snapshot,
          { swarmId: approvalSwarmId, workerName, approvalId, decision },
          { readOnly: isReadOnly(), busyApprovalIds: state.approvalBusy },
        )) {
          showToast(tr("审批已失效，请刷新后再试。", "Approval is no longer available; please refresh."));
          render();
          void refreshDashboard();
          return;
        }
        state.approvalBusy.add(approvalId);
        render();
        try {
          await callBackendTool<{ ok?: boolean }>(
            "app_respond_approval",
            { swarm_id: approvalSwarmId, approval_id: approvalId, decision },
            {
              method: "POST",
              url: "/api/approvals/respond",
            },
          );
          showToast(tr("已响应审批请求。", "Approval response sent."));
          await refreshDashboard();
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err));
        } finally {
          state.approvalBusy.delete(approvalId);
          render();
        }
        return;
      }
      if (action === "takeover" && worker && state.snapshot && !isReadOnly()) {
        const target = state.snapshot.workers.find((w) => w.name === worker);
        const command = target?.takeover?.supported ? target.takeover.command : null;
        if (!command) return;
        let copied = false;
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(command);
            copied = true;
          }
        } catch {
          copied = false;
        }
        if (!copied) {
          let ta: HTMLTextAreaElement | null = null;
          try {
            ta = document.createElement("textarea");
            ta.value = command;
            ta.setAttribute("readonly", "");
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            copied = document.execCommand("copy");
          } catch {
            copied = false;
          } finally {
            ta?.remove();
          }
        }
        showToast(`${t(copied ? "takeoverCopied" : "takeoverCopyFailed")} · ${command}`);
        render();
        return;
      }
      if (action === "follow-up" && !isReadOnly()) {
        state.detailViewMode = "chat";
        render();
        document.getElementById("chat-reply-input")?.focus();
        return;
      }
      if (action === "open-history-worker" && worker && swarmId) {
        state.globalOverride = false;
        await jumpToWorker(swarmId, worker);
        return;
      }
      if ((action === "safe-merge" || action === "copy-merge") && state.snapshot && worker && swarmId) {
        const delivery = projectDeliverables(state.snapshot).find((d) => d.workerName === worker);
        if (!delivery?.headSha || !delivery.targetBranch) return;
        if (action === "copy-merge") {
          const args = { action: "merge", swarm_id: swarmId, name: worker, expected_sha: delivery.headSha };
          await copyText(`Target branch: ${delivery.targetBranch}\n--expected-sha ${delivery.headSha}\npoly_swarm ${JSON.stringify(args)}`);
        } else if (!isReadOnly() && delivery.canMerge && btn.dataset.expectedSha === delivery.headSha) {
          if (window.confirm(`${t("safeMerge")}\n@${worker} → ${delivery.targetBranch}\nHEAD ${delivery.headSha}`)) {
            await runWorkerAction({ action: "merge", swarm_id: swarmId, name: worker, expected_sha: delivery.headSha });
          }
        }
        return;
      }
      if (action === "review-candidates" && worker) { await openCandidates(worker, "review"); return; }
      if (action === "copy-review-diagnostics") {
        await copyText([t("noIndependent"), ...state.candidates.map((c) => `${c.backend}: ${c.gate_failures.map((g) => `${g.gate} ${g.reason}`).join("; ")}`)].join("\n"));
        return;
      }
      if (action === "clear-board-search") {
        state.boardSearchQuery = "";
        render();
        return;
      }
      if (action === "toggle-board-more" && btn.dataset.seq) {
        const seq = Number(btn.dataset.seq);
        if (state.expandedBoardSeqs.has(seq)) state.expandedBoardSeqs.delete(seq);
        else state.expandedBoardSeqs.add(seq);
        render();
        return;
      }
      if (action === "scroll-seq" && btn.dataset.seq) {
        const seq = Number(btn.dataset.seq);
        if (Number.isInteger(seq) && seq > 0) {
          if (btn.closest(".native-detail")) nativeDetail = null;
          scrollToBoardSeq(seq);
        }
        return;
      }
      if (action === "go-graph") {
        state.activeTab = "graph";
        state.userSelectedTab = true;
        if (btn.dataset.section === "deliverables") {
          state.flowSection = "deliverables";
          stopTimelineReplay();
          stopGraphReplay(true);
          hoveredGraphTarget = null;
        }
        await syncFocusToServer({
          swarm_id: state.selectedSwarmId,
          worker_name: state.selectedWorkerName,
          tab: "graph",
        });
        render();
        if (btn.dataset.section === "deliverables") document.querySelector<HTMLElement>("#delivery-evidence-title")?.focus();
        return;
      }
      if (action === "set-graph-filter" && btn.dataset.graphFilter) {
        state.graphFilterMode = btn.dataset.graphFilter as GraphFilterMode;
        hoveredGraphTarget = null;
        state.selectedGraphNodeId = state.selectedGraphEdgeId = null;
        render();
        return;
      }
      if (action === "set-graph-density" && btn.dataset.graphDensity) {
        state.graphDensityMode = btn.dataset.graphDensity as GraphDensityMode;
        hoveredGraphTarget = null;
        render();
        return;
      }
      if (action === "set-policy-scope" && btn.dataset.policyScope) {
        state.policyEditScope = btn.dataset.policyScope as "global_ui" | "project" | "session";
        state.newIdentityOpen = false;
        state.expandedIdentityId = null;
        await refreshDashboard().catch((err) => showToast(String(err)));
        return;
      }
      if (action === "reset-policy-scope") {
        if (window.confirm(tr("清空此层的规则覆盖？", "Reset overrides in this layer?"))) {
          if (state.policyEditScope === "global_ui") state.configDrafts.clear();
          await savePolicyUpdate({
            scope: state.policyEditScope,
            patch: null,
            reset: true,
            toastMsg: t("actionComplete"),
          });
        }
        return;
      }
      if (action === "toggle-new-identity") {
        state.newIdentityOpen = !state.newIdentityOpen;
        render();
        return;
      }
      if (action === "create-identity") {
        const rawId = (document.getElementById("new-id-key") as HTMLInputElement | null)?.value.trim() || "";
        if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(rawId)) {
          showToast("身份 ID 需匹配 /^[a-z0-9][a-z0-9_-]{0,31}$/");
          return;
        }
        const id = rawId.toLowerCase();
        const label = (document.getElementById("new-id-label") as HTMLInputElement | null)?.value.trim() || id;
        const baseRole = ((document.getElementById("new-id-role") as HTMLSelectElement | null)?.value || "worker") as WorkerRole;
        const cap = ((document.getElementById("new-id-cap") as HTMLSelectElement | null)?.value || "author") as CapabilityTag;
        const ws = ((document.getElementById("new-id-ws") as HTMLSelectElement | null)?.value || "inherit") as WorkspaceMode;
        const backendsRaw = (document.getElementById("new-id-backends") as HTMLInputElement | null)?.value || "";
        const preferred = backendsRaw
          .split(/[\s,]+/)
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean) as BackendId[];
        const model = (document.getElementById("new-id-model") as HTMLInputElement | null)?.value.trim() || null;
        const prompt = (document.getElementById("new-id-prompt") as HTMLTextAreaElement | null)?.value.trim() || null;
        const skills = readRoleSkillPaths("new-id-skills");
        if (!skills) return;

        const patch: DispatchIdentityPatch = {
          label,
          base_role: baseRole,
          capability: cap,
          workspace_mode: ws,
          ...(preferred.length > 0 ? { preferred_backends: preferred } : {}),
          ...(model ? { model } : {}),
          ...(prompt ? { system_prompt: prompt } : {}),
          ...(skills.length ? { skill_paths: skills } : {}),
          enabled: true,
        };
        state.newIdentityOpen = false;
        await savePolicyUpdate({
          scope: state.policyEditScope,
          patch: { identities: { [id]: patch } },
          toastMsg: `已创建调度身份 '${id}'`,
        });
        return;
      }
      if (action === "toggle-identity-edit" && btn.dataset.identity) {
        const id = btn.dataset.identity;
        state.expandedIdentityId = state.expandedIdentityId === id ? null : id;
        render();
        return;
      }
      if (action === "save-identity" && btn.dataset.identity) {
        const id = btn.dataset.identity;
        const ed = document.querySelector<HTMLElement>(
          `[data-identity-editor="${CSS.escape(id)}"]`,
        );
        if (!ed) return;
        const val = (f: string) =>
          (ed.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`[data-id-field="${f}"]`)?.value ?? "").trim();
        const enabledEl = ed.querySelector<HTMLInputElement>('[data-id-field="enabled"]');
        const prefList = val("preferred_backends")
          .split(/[\s,]+/)
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean) as BackendId[];
        const baseRoleSel = ed.querySelector<HTMLSelectElement>('[data-id-field="base_role"]');
        const promptVal = val("system_prompt");
        const skills = readRoleSkillPaths("identity-edit-skills");
        if (!skills) return;
        const activeLayerRaw = state.snapshot?.dispatch_policy?.layers.find(
          (l) => l.layer === state.policyEditScope,
        )?.raw;
        const prevLayerPatch = activeLayerRaw?.identities?.[id] ?? null;
        const includePrompt =
          state.policyEditScope === "global_ui" ||
          promptVal.length > 0 ||
          prevLayerPatch?.system_prompt !== undefined;

        const patch: DispatchIdentityPatch = {
          label: val("label") || null,
          enabled: enabledEl ? enabledEl.checked : true,
          ...(!baseRoleSel?.disabled && val("base_role") ? { base_role: val("base_role") as WorkerRole } : {}),
          capability: (val("capability") as CapabilityTag) || null,
          workspace_mode: (val("workspace_mode") as WorkspaceMode) || null,
          preferred_backends: prefList.length > 0 ? prefList : null,
          model: val("model") || null,
          effort: val("effort") || null,
          reports_to: val("reports_to") || null,
          review_by: val("review_by") || null,
          ...(skills.length ? { skill_paths: skills } : prevLayerPatch?.skill_paths?.length ? { skill_paths: null } : {}),
          ...(includePrompt
            ? {
                prompt_mode: (val("prompt_mode") as PromptMergeMode) || "replace",
                system_prompt: promptVal || null,
              }
            : {}),
        };
        await savePolicyUpdate({
          scope: state.policyEditScope,
          patch: { identities: { [id]: patch } },
          toastMsg: `已保存身份 '${id}'`,
        });
        return;
      }
      if (action === "reset-identity" && btn.dataset.identity) {
        const id = btn.dataset.identity;
        await savePolicyUpdate({
          scope: state.policyEditScope,
          patch: { identities: { [id]: null } },
          toastMsg: `已还原身份 '${id}' 本层覆盖`,
        });
        return;
      }
      if (action === "add-topo-link" && state.snapshot) {
        const from = ((document.getElementById("topo-from") as HTMLInputElement | null)?.value || "")
          .trim()
          .toLowerCase();
        const to = ((document.getElementById("topo-to") as HTMLInputElement | null)?.value || "")
          .trim()
          .toLowerCase();
        const kind = ((document.getElementById("topo-kind") as HTMLSelectElement | null)?.value ||
          "dispatch") as PlannedGraphLinkKind;
        const label = ((document.getElementById("topo-label") as HTMLInputElement | null)?.value || "").trim();
        if (!from || !to) {
          showToast("请填写源节点与目标节点");
          return;
        }
        const curLayer = state.snapshot.dispatch_policy?.layers.find(
          (l) => l.layer === state.policyEditScope,
        )?.raw;
        const prevLinks: PlannedGraphLink[] = [...(curLayer?.topology ?? [])];
        const filtered = prevLinks.filter(
          (l) => !(l.from === from && l.to === to && l.kind === kind),
        );
        filtered.push({ from, to, kind, ...(label ? { label } : {}) });
        await savePolicyUpdate({
          scope: state.policyEditScope,
          patch: { topology: filtered },
          toastMsg: `已添加规划连线 ${from} → ${to}`,
        });
        return;
      }
      if (
        action === "remove-topo-link" &&
        btn.dataset.topoFrom &&
        btn.dataset.topoTo &&
        btn.dataset.topoKind &&
        state.snapshot
      ) {
        const curLayer = state.snapshot.dispatch_policy?.layers.find(
          (l) => l.layer === state.policyEditScope,
        )?.raw;
        const nextLinks = (curLayer?.topology ?? []).filter(
          (l) =>
            !(
              l.from === btn.dataset.topoFrom &&
              l.to === btn.dataset.topoTo &&
              l.kind === btn.dataset.topoKind
            ),
        );
        await savePolicyUpdate({
          scope: state.policyEditScope,
          patch: { topology: nextLinks },
          toastMsg: "已移除规划连线",
        });
        return;
      }
      if (action === "save-layer-backend" && btn.dataset.backend) {
        const id = btn.dataset.backend as RealBackendId;
        const card = document.querySelector<HTMLElement>(
          `[data-layer-backend-card="${CSS.escape(id)}"]`,
        );
        if (!card) return;
        const enabledEl = card.querySelector<HTMLInputElement>(
          `[data-layer-cfg-enabled="${CSS.escape(id)}"]`,
        );
        const modelEl = card.querySelector<HTMLInputElement>(
          `[data-layer-cfg-model="${CSS.escape(id)}"]`,
        );
        const effortEl = card.querySelector<HTMLSelectElement>(
          `[data-layer-cfg-effort="${CSS.escape(id)}"]`,
        );
        const ov: BackendPolicyOverride = {
          ...(enabledEl && !enabledEl.disabled ? { enabled: enabledEl.checked } : {}),
          defaultModel: modelEl?.value.trim() || null,
          defaultEffort: effortEl?.value.trim() || null,
        };
        await savePolicyUpdate({
          scope: state.policyEditScope,
          patch: { backends: { [id]: ov } },
          toastMsg: `已覆写 ${id} 到当前层`,
        });
        return;
      }
      if (action === "reset-layer-backend" && btn.dataset.backend) {
        const id = btn.dataset.backend as RealBackendId;
        await savePolicyUpdate({
          scope: state.policyEditScope,
          patch: { backends: { [id]: null } },
          toastMsg: `已还原 ${id} 本层覆盖`,
        });
        return;
      }
      if (action === "refresh-models") {
        await loadBackendModels(true);
        return;
      }
      if (action === "reset-backend-cfg" && btn.dataset.backend) {
        state.configDrafts.delete(btn.dataset.backend as RealBackendId);
        render();
        return;
      }
      if (action === "save-backend-cfg" && btn.dataset.backend && state.snapshot) {
        const id = btn.dataset.backend as RealBackendId;
        const draft = getEffectiveDraft(state.snapshot, id);
        state.savingBackends.add(id);
        render();
        try {
          await saveBackendUpdates(
            [
              {
                backend: id,
                enabled: draft.enabled,
                defaultModel: draft.defaultModel.trim() || null,
                defaultEffort: draft.defaultEffort.trim() || null,
              },
            ],
            `已保存 ${id} 默认配置`,
          );
        } finally {
          state.savingBackends.delete(id);
          render();
        }
        return;
      }
      if (action === "save-all-cfg" && state.snapshot) {
        const dirtyIds = REAL_BACKENDS.filter((id) => isBackendDraftDirty(state.snapshot!, id));
        if (dirtyIds.length === 0) return;
        state.savingAllConfigs = true;
        render();
        try {
          await saveBackendUpdates(
            dirtyIds.map((id) => {
              const d = getEffectiveDraft(state.snapshot!, id);
              return {
                backend: id,
                enabled: d.enabled,
                defaultModel: d.defaultModel.trim() || null,
                defaultEffort: d.defaultEffort.trim() || null,
              };
            }),
            `已保存 ${dirtyIds.length} 项 Agent 配置`,
          );
        } finally {
          state.savingAllConfigs = false;
          render();
        }
        return;
      }
      if (action === "refresh-backends") {
        await runWorkerAction({ action: "refresh_backends" });
        return;
      }
      if ((action === "select-worker" || action === "jump-worker" || action === "open-worker-detail") && worker && swarmId) {
        state.studioPeekWorker = null;
        await jumpToWorker(swarmId, worker);
        return;
      }
      if (action === "open-worker-turn" && worker && swarmId && btn.dataset.turn) {
        state.studioPeekWorker = null;
        await jumpToWorker(swarmId, worker);
        await selectAndLoadTurn(btn.dataset.turn, "trace");
        return;
      }
      if (action === "set-board-filter" && btn.dataset.boardFilter) {
        state.boardTagFilter = btn.dataset.boardFilter as BoardTagFilter;
        render();
        return;
      }
      if (action === "quote-seq" && btn.dataset.seq) {
        if (state.historyBrowsingMode) return;
        const inp = document.getElementById("board-input") as
          | HTMLInputElement
          | HTMLTextAreaElement
          | null;
        if (inp) {
          const refText = `#${btn.dataset.seq} `;
          const pos = inp.selectionStart ?? inp.value.length;
          const endPos = inp.selectionEnd ?? pos;
          const before = inp.value.slice(0, pos);
          const after = inp.value.slice(endPos);
          const prefixSpace = before.length > 0 && !/\s$/.test(before) ? " " : "";
          inp.value = `${before}${prefixSpace}${refText}${after}`;
          const nextPos = before.length + prefixSpace.length + refText.length;
          if (inp instanceof HTMLTextAreaElement) autoSizeTextarea(inp);
          inp.focus();
          inp.setSelectionRange(nextPos, nextPos);
        }
        return;
      }
      if (action === "insert-at") {
        const inp = document.getElementById("board-input") as
          | HTMLInputElement
          | HTMLTextAreaElement
          | null;
        if (inp) {
          const start = inp.selectionStart ?? inp.value.length;
          const end = inp.selectionEnd ?? start;
          const before = inp.value.slice(0, start);
          const after = inp.value.slice(end);
          const needsSpace = before.length > 0 && /[a-zA-Z0-9._-]$/.test(before);
          const inserted = needsSpace ? " @" : "@";
          inp.value = `${before}${inserted}${after}`;
          const nextPos = before.length + inserted.length;
          if (inp instanceof HTMLTextAreaElement) autoSizeTextarea(inp);
          inp.focus();
          inp.setSelectionRange(nextPos, nextPos);
          refreshMentionFromInput(inp);
        }
        return;
      }
      if (action === "toggle-config") {
        state.configExpanded = !state.configExpanded;
        render();
        return;
      }
      if (action === "send-worker-chat" && worker) {
        await sendWorkerFollowUp(worker);
        return;
      }
      if (action === "set-detail-mode" && btn.dataset.mode) {
        state.detailViewMode = btn.dataset.mode as DetailViewMode;
        render();
        if (state.detailViewMode === "config" && state.snapshot?.swarm && state.selectedWorkerName) {
          await refreshWorkerDetail(state.snapshot.swarm.id, state.selectedWorkerName, false, true).catch((err) => showToast(String(err)));
          render();
        }
        return;
      }
      if (action === "load-chat-events" && btn.dataset.turn) {
        await loadChatEvents(btn.dataset.turn);
        return;
      }
      if (action === "load-trace-events" && btn.dataset.turn) {
        await loadTraceEvents(btn.dataset.turn);
        return;
      }
      if (action === "inspect-turn-trace" && btn.dataset.turn) {
        await selectAndLoadTurn(btn.dataset.turn, "trace");
        return;
      }
      if (action === "toggle-raw-chunks") {
        state.rawTraceChunks = !state.rawTraceChunks;
        render();
        return;
      }
      if (action === "toggle-expand" && btn.dataset.key) {
        const key = btn.dataset.key;
        if (state.expandedKeys.has(key)) state.expandedKeys.delete(key);
        else state.expandedKeys.add(key);
        render();
        return;
      }
      if (action === "set-filter" && btn.dataset.filter) {
        state.traceFilter = btn.dataset.filter as TraceFilter;
        render();
        return;
      }
      if (action === "show-worker-diff") {
        state.detailViewMode = "config";
        state.showPatch = true;
        render();
        if (state.snapshot?.swarm && state.selectedWorkerName) {
          await refreshWorkerDetail(state.snapshot.swarm.id, state.selectedWorkerName, false, true).catch((err) => showToast(String(err)));
          render();
        }
        return;
      }
      if (action === "toggle-patch") {
        state.showPatch = !state.showPatch;
        render();
        if (state.showPatch && state.snapshot?.swarm && state.selectedWorkerName) {
          await refreshWorkerDetail(state.snapshot.swarm.id, state.selectedWorkerName, false, true).catch((err) => showToast(String(err)));
          render();
        }
        return;
      }
      if (action === "select-turn" && btn.dataset.turn) {
        await selectAndLoadTurn(btn.dataset.turn);
        return;
      }
      if (action === "open-file" && btn.dataset.file && btn.dataset.ws) {
        const ws = btn.dataset.ws.replace(/\/$/, "");
        await openFileInHost(`${ws}/${btn.dataset.file}`);
        return;
      }
      if (action === "open-switch" && worker) { await openCandidates(worker, "switch"); return; }
      if (action === "cancel-switch" && !state.actionInFlight) {
        candidateRequest += 1;
        state.switchTargetWorker = null;
        render();
        return;
      }
      if (action === "pick-candidate" && state.candidates.some((c) => c.backend === btn.dataset.backend && c.eligible)) {
        state.candidateBackend = btn.dataset.backend as RealBackendId;
        render();
        return;
      }
      if (action === "confirm-switch" && worker && swarmId && state.switchTargetWorker === worker &&
          state.candidateIntent === "switch" && state.candidates.some((c) => c.eligible && c.backend === state.candidateBackend) && !isReadOnly()) {
        const value = (id: string) => (document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null)?.value.trim() || undefined;
        if (await runWorkerAction({
          action: "switch", swarm_id: swarmId, name: worker, backend: state.candidateBackend,
          model: value("candidate-model"), effort: value("candidate-effort"),
          reason: value("candidate-reason"), resume_prompt: value("candidate-resume"),
        })) {
          state.switchTargetWorker = null;
          render();
        }
        return;
      }
      if ((action === "cancel" || action === "kill") && worker && swarmId && !isReadOnly()) {
        if (action !== "kill" || window.confirm(`${t("release")} @${worker}?`))
          await runWorkerAction({ action, swarm_id: swarmId, name: worker });
        return;
      }
      if (action === "post-board") {
        await postBoardMessage(false);
        return;
      }
      if (action === "post-board-interrupt") {
        await postBoardMessage(true);
        return;
      }
      if (action === "submit-repair-recovery" && btn instanceof HTMLButtonElement) {
        await submitRepairRecovery(btn);
        return;
      }
      if (action === "interrupt-redirect" && worker && swarmId && !isReadOnly()) {
        const triggerSeq = Number(btn.dataset.seq);
        if (!Number.isInteger(triggerSeq) || triggerSeq <= 0) return;
        try {
          const receipt = await callBackendTool<{ cancelled: boolean }>(
            "app_worker_action",
            {
              action: "interrupt_and_redirect",
              swarm_id: swarmId,
              name: worker,
              trigger_seq: triggerSeq,
            },
            { method: "POST", url: "/api/worker-action" },
          );
          showToast(
            receipt.cancelled ? tr(
              `已中止旧轮并改派 @${worker} → #${triggerSeq}`,
              `Interrupted and redirected @${worker} to #${triggerSeq}`,
            ) : tr("指令仍在排队", "Instruction remains queued"),
          );
          await refreshDashboard();
        } catch (err) {
          showToast(
            `改派失败: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return;
      }
      if (action === "send-to-chat" && btn.dataset.seq && mcpApp && state.snapshot) {
        if (isReadOnly()) {
          showToast(t("readonly"));
          return;
        }
        const seq = Number(btn.dataset.seq);
        const msg = [...state.snapshot.board_tail, ...(state.snapshot.blackboard_messages ?? [])].find((m) => m.seq === seq);
        if (msg) {
          const senderLabel = actorDisplayName(msg.sender, state.snapshot);
          await mcpApp.sendMessage({
            role: "user",
            content: [
              {
                type: "text",
                text: `关于 Poly Swarm 群聊 #${msg.seq} (${senderLabel}): ${msg.text}`,
              },
            ],
          });
          showToast(`已将 #${msg.seq} 发回主对话`);
        }
      }
    });
  });

  const applyGraphHoverHighlight = (scope: ParentNode = document) => {
    const svg = scope.querySelector<SVGSVGElement>(".graph-svg");
    if (!svg) return;
    const nodeEls = [...svg.querySelectorAll<SVGGElement>("[data-graph-node]")];
    const edgeEls = [...svg.querySelectorAll<SVGGElement>("[data-graph-edge]")];
    if (!hoveredGraphTarget) {
      svg.classList.remove("is-hover-active");
      nodeEls.forEach((n) => n.classList.remove("is-hover-focus", "is-hover-dim"));
      edgeEls.forEach((e) => e.classList.remove("is-hover-focus", "is-hover-dim"));
      return;
    }

    const exists = hoveredGraphTarget.kind === "node"
      ? nodeEls.some((n) => n.dataset.graphNode === hoveredGraphTarget!.id)
      : edgeEls.some((e) => e.dataset.graphEdge === hoveredGraphTarget!.id);
    if (!exists) {
      hoveredGraphTarget = null;
      svg.classList.remove("is-hover-active");
      nodeEls.forEach((n) => n.classList.remove("is-hover-focus", "is-hover-dim"));
      edgeEls.forEach((e) => e.classList.remove("is-hover-focus", "is-hover-dim"));
      return;
    }

    const focusNodes = new Set<string>();
    const focusEdges = new Set<string>();
    if (hoveredGraphTarget.kind === "node") {
      focusNodes.add(hoveredGraphTarget.id);
      for (const edgeEl of edgeEls) {
        const from = edgeEl.dataset.edgeFrom;
        const to = edgeEl.dataset.edgeTo;
        if (from === hoveredGraphTarget.id || to === hoveredGraphTarget.id) {
          if (edgeEl.dataset.graphEdge) focusEdges.add(edgeEl.dataset.graphEdge);
          if (from) focusNodes.add(from);
          if (to) focusNodes.add(to);
        }
      }
    } else {
      focusEdges.add(hoveredGraphTarget.id);
      const targetEdge = edgeEls.find((e) => e.dataset.graphEdge === hoveredGraphTarget!.id);
      if (targetEdge?.dataset.edgeFrom) focusNodes.add(targetEdge.dataset.edgeFrom);
      if (targetEdge?.dataset.edgeTo) focusNodes.add(targetEdge.dataset.edgeTo);
    }

    svg.classList.add("is-hover-active");
    svg.querySelectorAll<SVGPathElement>("[data-convergence-from]").forEach((guide) => {
      guide.classList.toggle("is-hover-focus", hoveredGraphTarget?.id === "repo" || focusNodes.has(guide.dataset.convergenceFrom ?? ""));
    });
    nodeEls.forEach((n) => {
      const hit = Boolean(n.dataset.graphNode && focusNodes.has(n.dataset.graphNode));
      n.classList.toggle("is-hover-focus", hit);
      n.classList.toggle("is-hover-dim", !hit);
    });
    edgeEls.forEach((e) => {
      const hit = Boolean(e.dataset.graphEdge && focusEdges.has(e.dataset.graphEdge));
      e.classList.toggle("is-hover-focus", hit);
      e.classList.toggle("is-hover-dim", !hit);
    });
  };

  const bindGraphSvgElements = (scope: ParentNode = document) => {
    scope.querySelectorAll<SVGGElement>("[data-graph-node], [data-graph-edge]").forEach((el) => {
      const { graphNode, graphEdge } = el.dataset;
      const hoverTarget = graphNode
        ? { kind: "node" as const, id: graphNode }
        : graphEdge
          ? { kind: "edge" as const, id: graphEdge }
          : null;
      const activate = (keyboard = false) => {
        stopGraphReplay();
        hoveredGraphTarget = null;
        state.selectedGraphNodeId = graphNode && state.selectedGraphNodeId !== graphNode ? graphNode : null;
        state.selectedGraphEdgeId = graphEdge && state.selectedGraphEdgeId !== graphEdge ? graphEdge : null;
        render();
        if (keyboard) [...document.querySelectorAll<SVGGElement>("[data-graph-node], [data-graph-edge]")]
          .find((item) => item.dataset.graphNode === graphNode && item.dataset.graphEdge === graphEdge)?.focus({ preventScroll: true });
      };
      el.addEventListener("mouseenter", () => {
        if (!hoverTarget) return;
        hoveredGraphTarget = hoverTarget;
        applyGraphHoverHighlight(scope);
      });
      el.addEventListener("mouseleave", () => {
        if (hoverTarget && hoveredGraphTarget?.kind === hoverTarget.kind && hoveredGraphTarget.id === hoverTarget.id) {
          hoveredGraphTarget = null;
          applyGraphHoverHighlight(scope);
        }
      });
      el.addEventListener("focus", () => {
        if (!hoverTarget) return;
        hoveredGraphTarget = hoverTarget;
        applyGraphHoverHighlight(scope);
      });
      el.addEventListener("blur", () => {
        if (hoverTarget && hoveredGraphTarget?.kind === hoverTarget.kind && hoveredGraphTarget.id === hoverTarget.id) {
          hoveredGraphTarget = null;
          applyGraphHoverHighlight(scope);
        }
      });
      el.addEventListener("click", () => activate());
      el.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          activate(true);
        } else if (event.key === "Escape" && (state.selectedGraphNodeId || state.selectedGraphEdgeId)) {
          event.preventDefault();
          hoveredGraphTarget = null;
          state.selectedGraphNodeId = state.selectedGraphEdgeId = null;
          render();
          document.querySelector<HTMLElement>(".graph-canvas-wrap")?.focus({ preventScroll: true });
        }
      });
    });
    applyGraphHoverHighlight(scope);
  };
  bindGraphSvgElements(document);

  const flowGraphEl = document.querySelector<HTMLElement>(".flow-graph");
  if (flowGraphEl) {
    flowGraphEl.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && (state.selectedGraphNodeId || state.selectedGraphEdgeId)) {
        event.preventDefault();
        hoveredGraphTarget = null;
        state.selectedGraphNodeId = state.selectedGraphEdgeId = null;
        render();
      }
    });
  }

  const graphScrub = document.querySelector<HTMLInputElement>("input[data-graph-scrub]");
  if (graphScrub) {
    graphScrub.addEventListener("input", () => {
      stopGraphReplay();
      const nextCount = Number(graphScrub.value);
      if (!Number.isFinite(nextCount)) return;
      state.graphReplayCount = nextCount;
      const snap = state.snapshot;
      const total = snap?.dispatch_graph?.timeline.length ?? 0;
      const countEl = document.querySelector<HTMLElement>(".graph-scrub-count");
      if (countEl) countEl.textContent = `${nextCount} / ${total}`;
      const replayLabelB = document.querySelector<HTMLElement>(".graph-replay-label b");
      if (replayLabelB) replayLabelB.textContent = `${nextCount} / ${total}`;
      const progressFill = document.querySelector<HTMLElement>(".graph-hud-scrubber .graph-progress-fill");
      if (progressFill) {
        const pct = total > 0 ? Math.round((nextCount / total) * 100) : 0;
        progressFill.style.width = `${pct}%`;
      }
      const wrap = document.querySelector<HTMLElement>(".graph-canvas-wrap");
      if (wrap && snap?.dispatch_graph) {
        const { source, graph, running, liveEdges, mode, selectedNode, selectedEdge, event, entryTags, workerActivities, animated } = computeGraphCanvasRender(snap);
        wrap.innerHTML = renderDispatchGraphSvg(graph, {
          filterMode: mode,
          selectedNodeId: selectedNode?.id,
          selectedEdgeId: selectedEdge?.id,
          activeEdgeIds: liveEdges,
          pulseNodeIds: running,
          zoom: state.graphZoom,
          density: state.graphDensityMode,
          animated,
          replaying: true,
          baseBranch: snap.swarm?.base_branch ?? null,
          entryTags,
          workerActivities,
          reserveEdges: source.edges,
        });
        bindGraphSvgElements(wrap);
        syncGraphFitToDom();
        const eventEl = document.querySelector<HTMLElement>(".graph-hud-event");
        if (eventEl) {
          eventEl.innerHTML = event
            ? `<span class="badge ${edgeKindCssClass(event.kind)}">${event.native_kind ? esc(nativeEventLabel(event)) : getLanguage() === "en" ? esc(event.kind.replaceAll("_", " ")) : esc(graphEdgeKindLabel(event.kind))}</span>
              <span class="graph-event-route">${esc(actorDisplayName(event.from_node, snap))} → ${esc(actorDisplayName(event.to_node, snap))}</span>
              ${event.seq ? `<button class="md-seq-ref" type="button" data-action="scroll-seq" data-seq="${esc(event.seq)}">#${esc(event.seq)} ↗</button>` : ""}
              <time class="muted">${esc(fmtTime(event.created_at))}</time>`
            : `<span class="muted">${tr("从本轮第一条记录开始", "Starting at the first recorded event")}</span>`;
        }
        const tickerEl = document.querySelector<HTMLElement>(".graph-event-ticker");
        if (tickerEl) {
          tickerEl.outerHTML = renderGraphEventTickerHtml(graph, snap, true, source.timeline.length);
          document.querySelectorAll<HTMLButtonElement>('.graph-event-ticker [data-action="scroll-seq"]').forEach((btn) => {
            btn.addEventListener("click", () => {
              const seq = Number(btn.dataset.seq);
              if (Number.isInteger(seq) && seq > 0) scrollToBoardSeq(seq);
            });
          });
        }
      }
    });
    graphScrub.addEventListener("change", () => {
      renderGraphControlChange();
      document.querySelector<HTMLInputElement>("input[data-graph-scrub]")?.focus({ preventScroll: true });
    });
  }

  const graphWrap = document.querySelector<HTMLElement>(".graph-canvas-wrap");
  if (graphWrap) {
    let panState: {
      pointerId: number;
      startX: number;
      startY: number;
      startLeft: number;
      startTop: number;
      moved: boolean;
    } | null = null;

    graphWrap.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const target = e.target as Element | null;
      if (target?.closest("[data-graph-node], [data-graph-edge], button, input")) return;
      panState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startLeft: graphWrap.scrollLeft,
        startTop: graphWrap.scrollTop,
        moved: false,
      };
      try { graphWrap.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });

    graphWrap.addEventListener("pointermove", (e) => {
      if (!panState || e.pointerId !== panState.pointerId) return;
      const dx = e.clientX - panState.startX;
      const dy = e.clientY - panState.startY;
      if (!panState.moved && Math.hypot(dx, dy) > 4) {
        panState.moved = true;
        graphWrap.classList.add("is-panning");
      }
      if (panState.moved) {
        lastUserScrollAt = Date.now();
        graphWrap.scrollLeft = panState.startLeft - dx;
        graphWrap.scrollTop = panState.startTop - dy;
      }
    });

    const endPan = (e: PointerEvent, allowClear: boolean) => {
      if (!panState || e.pointerId !== panState.pointerId) return;
      const wasMoved = panState.moved;
      panState = null;
      graphWrap.classList.remove("is-panning");
      try {
        if (graphWrap.hasPointerCapture(e.pointerId)) graphWrap.releasePointerCapture(e.pointerId);
      } catch { /* ignore */ }
      if (allowClear && !wasMoved && (state.selectedGraphNodeId || state.selectedGraphEdgeId)) {
        const target = e.target as Element | null;
        if (!target?.closest("[data-graph-node], [data-graph-edge], button, input")) {
          hoveredGraphTarget = null;
          state.selectedGraphNodeId = state.selectedGraphEdgeId = null;
          render();
        }
      }
    };

    graphWrap.addEventListener("pointerup", (e) => endPan(e, true));
    graphWrap.addEventListener("pointercancel", (e) => endPan(e, false));
    graphWrap.addEventListener("wheel", (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.1 : -0.1;
      const next = Math.max(0.5, Math.min(1.8, Number((state.graphZoom + delta).toFixed(2))));
      if (next !== state.graphZoom) {
        state.graphFitMode = false;
        state.graphZoom = next;
        render();
      }
    }, { passive: false });
  }
}

function shouldDeferPoll(): boolean {
  if (
    teamBusy ||
    state.developmentPlanBusy ||
    preferencesBusy ||
    isImeComposing ||
    state.actionInFlight ||
    state.switchTargetWorker !== null ||
    mentionPopup.open ||
    state.savingPolicy ||
    state.savingAllConfigs ||
    state.savingBackends.size > 0 ||
    state.agyCompanySaving ||
    state.agyImportOpen ||
    state.staffEditorDraft !== null ||
    Date.now() - lastInputAt < 800 ||
    Date.now() - lastUserScrollAt < 1200
  ) {
    return true;
  }
  const active = document.activeElement;
  return Boolean(
    active?.matches("input, textarea, select, [contenteditable=true]") ||
      active?.closest(".identity-editor, #topo-add-form, [data-layer-backend-card]"),
  );
}

function cleanupGraphObservers(): void {
  if (graphFitRafId !== null) {
    window.cancelAnimationFrame(graphFitRafId);
    graphFitRafId = null;
  }
  stopGraphReplay(true);
  stopTimelineReplay();
  if (graphResizeObserver) {
    graphResizeObserver.disconnect();
    graphResizeObserver = null;
  }
  observedGraphViewport = null;
}

export function disposeEmbeddedWorkbench(): void {
  workbenchDisposed = true;
  nativeDetail = null;
  workbenchEpoch += 1;
  connected = false;
  embeddedSwarmId = null;
  mcpApp = null;
  pollScheduler.dispose();
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (highlightTimer !== null) {
    window.clearTimeout(highlightTimer);
    highlightTimer = null;
  }
  if (mentionBlurTimer !== null) {
    window.clearTimeout(mentionBlurTimer);
    mentionBlurTimer = null;
  }
  cleanupGraphObservers();
  if (visibilityListener) {
    document.removeEventListener("visibilitychange", visibilityListener);
    window.removeEventListener("resize", visibilityListener);
    visibilityListener = null;
  }
  if (dashboardKeydownListener) {
    document.removeEventListener("keydown", dashboardKeydownListener);
    dashboardKeydownListener = null;
  }
  if (dashboardHashchangeListener) {
    window.removeEventListener("hashchange", dashboardHashchangeListener);
    dashboardHashchangeListener = null;
  }
  if (dashboardScrollListener) {
    document.removeEventListener("wheel", dashboardScrollListener);
    document.removeEventListener("touchmove", dashboardScrollListener);
    document.removeEventListener("scroll", dashboardScrollListener, { capture: true });
    dashboardScrollListener = null;
  }
  if (narrowMediaListener) {
    narrow.removeEventListener("change", narrowMediaListener);
    narrowMediaListener = null;
  }
  if (wideMediaListener) {
    wide.removeEventListener("change", wideMediaListener);
    wideMediaListener = null;
  }
  if (colorSchemeMedia && colorSchemeMediaListener) {
    colorSchemeMedia.removeEventListener("change", colorSchemeMediaListener);
  }
  colorSchemeMedia = null;
  colorSchemeMediaListener = null;
  if (reducedMotionMediaListener) {
    reducedMotionMedia.removeEventListener("change", reducedMotionMediaListener);
    reducedMotionMediaListener = null;
  }
  dashboardRequest += 1;
  candidateRequest += 1;
  state.snapshot = null;
  state.lastRenderDigest = "";
  state.selectedSwarmId = null;
  state.selectedTeamId = null;
  state.historySwarmId = null;
  state.historyTeamId = null;
  state.conversationId = null;
  state.repoRoot = null;
  state.canSendMessage = false;
  state.surfaceMode = "workbench";
  state.globalOverride = false;
  state.historyBrowsingMode = false;
  state.historyDrawerOpen = false;
  state.historyFromGlobal = false;
  state.globalTab = "hr";
  state.selectedArchiveConvId = null;
  resetWorkerSelection();
  resetDetailSyncState();
}

export function setEmbeddedWorkbenchHidden(
  hidden: boolean,
  opts?: { forceDetail?: boolean; skipNoopRender?: boolean },
): void {
  if (workbenchDisposed) return;
  if (hidden) {
    cleanupGraphObservers();
    pollScheduler.setHidden(true);
  } else {
    pollScheduler.setHidden(isWorkbenchHidden(), opts);
  }
}

type EmbeddedWorkbench = { app: App; rootId: string; swarmId: string };

export async function openEmbeddedWorkbench(input: EmbeddedWorkbench): Promise<void> {
  const firstOpen = embeddedSwarmId === null;
  if ((!firstOpen && embeddedSwarmId !== input.swarmId) || (firstOpen && state.selectedSwarmId !== input.swarmId)) {
    pollScheduler.bumpEpoch();
    ++dashboardRequest;
    state.selectedSwarmId = input.swarmId;
    state.selectedTeamId = state.historySwarmId = state.historyTeamId = null;
    state.historyBrowsingMode = state.historyDrawerOpen = state.globalOverride = false;
    state.surfaceMode = "workbench";
    state.snapshot = null;
    state.lastRenderDigest = "";
    resetWorkerSelection();
    resetDetailSyncState();
  }
  embeddedSwarmId = input.swarmId;
  workbenchDisposed = false;
  hostTheme = input.app.getHostContext()?.theme ?? hostTheme;
  if (firstOpen) await startDashboard(input);
  else if (connected) {
    setEmbeddedWorkbenchHidden(false, { forceDetail: true, skipNoopRender: false });
  }
}

export async function startDashboard(embedded?: EmbeddedWorkbench, injectedMcpApp?: App | null): Promise<void> {
  const browser = embedded || injectedMcpApp ? null : readBrowserWorkbench();
  isMcpMode = embedded || injectedMcpApp ? true : (browser?.isMcp ?? true);
  if (browser && !browser.isMcp) httpActionToken = readHttpActionToken();
  if (browser && !browser.isMcp && !dashboardHashchangeListener) {
    dashboardHashchangeListener = () => {
      httpActionToken = readHttpActionToken();
    };
    window.addEventListener("hashchange", dashboardHashchangeListener);
  }
  if (embedded) dashboardRootId = embedded.rootId;
  // Dispose any prior scheduler instance and rebuild a fresh active one so re-entry after
  // disposeEmbeddedWorkbench() restores full refresh + periodic polling.
  pollScheduler.dispose();
  pollScheduler = buildPollScheduler();
  workbenchEpoch += 1;
  const sessionEpoch = workbenchEpoch;
  workbenchDisposed = false;
  applyPreferences();
  if (!visibilityListener) {
    let lastHidden = isWorkbenchHidden();
    visibilityListener = () => {
      if (workbenchDisposed || sessionEpoch !== workbenchEpoch) return;
      const hidden = isWorkbenchHidden();
      if (isMcpMode && !embedded && hidden === lastHidden) return;
      lastHidden = hidden;
      if (hidden) cleanupGraphObservers();
      pollScheduler.setHidden(hidden);
    };
    document.addEventListener("visibilitychange", visibilityListener);
    if (isMcpMode && !embedded) window.addEventListener("resize", visibilityListener);
  }
  if (!dashboardKeydownListener) {
    dashboardKeydownListener = (event) => {
      if (event.key === "Escape" && nativeDetail) {
        event.preventDefault();
        closeNativeDetail();
        return;
      }
      if (event.key !== "Escape" || !state.blackboardOpen || !(event.target instanceof Element)
        || !event.target.closest("#coordination-board")) return;
      event.preventDefault();
      state.blackboardOpen = false;
      render();
      document.querySelector<HTMLElement>(".blackboard-toggle")?.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", dashboardKeydownListener);
  }
  if (!dashboardScrollListener) {
    dashboardScrollListener = (event: Event) => {
      if (isRestoringScroll) return;
      const t = event.target;
      if (
        t === document ||
        t === window ||
        (t instanceof Element && (t.matches(ALL_SCROLL_SELECTOR) || Boolean(t.closest(ALL_SCROLL_SELECTOR))))
      ) {
        lastUserScrollAt = Date.now();
      }
    };
    document.addEventListener("wheel", dashboardScrollListener, { passive: true });
    document.addEventListener("touchmove", dashboardScrollListener, { passive: true });
    document.addEventListener("scroll", dashboardScrollListener, { capture: true, passive: true });
  }
  state.officeBannerExpanded = !getPreferences().autoCollapseBannerNarrow || !narrow.matches;
  if (!narrowMediaListener) {
    narrowMediaListener = () => {
      if (getPreferences().autoCollapseBannerNarrow) {
        state.officeBannerExpanded = !narrow.matches;
        render();
      }
    };
    narrow.addEventListener("change", narrowMediaListener);
  }
  if (!wideMediaListener) {
    wideMediaListener = () => {
      if (isWorkbenchHidden()) return;
      render();
      void refreshDashboard(false, false).catch((err) => showToast(String(err)));
    };
    wide.addEventListener("change", wideMediaListener);
  }
  if (!colorSchemeMediaListener) {
    colorSchemeMedia = window.matchMedia("(prefers-color-scheme: light)");
    colorSchemeMediaListener = () => applyPreferences(hostTheme);
    colorSchemeMedia.addEventListener("change", colorSchemeMediaListener);
  }
  if (!reducedMotionMediaListener) {
    reducedMotionMediaListener = () => {
      if (state.activeTab === "graph" && state.flowSection === "graph") render();
    };
    reducedMotionMedia.addEventListener("change", reducedMotionMediaListener);
  }
  if (browser && !browser.isMcp) {
    const query = new URLSearchParams(window.location.search);
    applySessionHints(Object.fromEntries(query));
    state.selectedSwarmId = browser.swarmId;
    state.selectedTeamId = query.get("team_id")?.trim() || null;
    state.surfaceMode = query.get("surface") === "global" ? "global" : "workbench";
    state.globalOverride = false;
  }

  if (embedded) {
    mcpApp = embedded.app;
    applySessionHints(mcpApp.getHostContext());
    state.selectedSwarmId = embedded.swarmId;
    state.surfaceMode = "workbench";
  } else if (isMcpMode) {
    const app = injectedMcpApp ?? new App({ name: "Poly Swarm", version: "0.6.0" });
    mcpApp = app;
    const isCurrentMcpSession = (): boolean =>
      !workbenchDisposed && sessionEpoch === workbenchEpoch && mcpApp === app;
    const consumeResult = (snap: DashboardSnapshot) => {
      if (!isCurrentMcpSession()) return;
      if (snap.active_conversation_id && state.conversationId && snap.active_conversation_id !== state.conversationId) return;
      if (state.historyBrowsingMode && !snap.swarm) return;
      pollScheduler.bumpEpoch();
      ++dashboardRequest;
      if (snap.surface === "global") {
        state.surfaceMode = "global";
        state.globalOverride = false;
        if (!state.historyBrowsingMode && !state.modelsLoaded && !state.modelsLoading) {
          void loadBackendModels(false);
        }
      }
      if (snap.swarm && state.surfaceMode !== "global") {
        if (state.selectedSwarmId !== snap.swarm.id) resetWorkerSelection();
        state.selectedSwarmId = snap.swarm.id;
        state.historyBrowsingMode = state.historyDrawerOpen = false;
        state.historySwarmId = state.historyTeamId = null;
      }
      if (snap.match_reason && state.surfaceMode !== "global") state.matchReason = snap.match_reason;
      acceptSessionSnapshot(snap);
      if (state.surfaceMode !== "global" && snap.ui_focus?.swarm_id && snap.ui_focus.swarm_id === snap.swarm?.id) {
        state.lastFocusSeq = Math.max(state.lastFocusSeq, snap.ui_focus.seq);
        if (snap.ui_focus.worker_name) {
          if (state.selectedWorkerName !== snap.ui_focus.worker_name) {
            selectActiveWorker(snap.ui_focus.worker_name, {
              openDetail: snap.ui_focus.tab === "detail",
              keepDetailOpen: true,
            });
          } else if (snap.ui_focus.tab === "detail") {
            state.workerDetailOpen = true;
          }
        }
        if (!state.globalOverride && snap.ui_focus.tab) applyTab(snap.ui_focus.tab);
      }
      state.snapshot = mergeNativeWindow(snap, state.snapshot ?? undefined);
      reconcileAgySelection();
      render();
    };
    let pending: DashboardSnapshot | null = null;
    app.ontoolinput = ({ arguments: args }) => {
      if (!isCurrentMcpSession()) return;
      applySessionHints(args);
      if (!args) return;
      let epochBumped = false;
      if (args.surface === "global") {
        state.surfaceMode = "global";
        state.globalOverride = false;
      }
      if (typeof args.swarm_id === "string" && args.swarm_id) {
        pollScheduler.bumpEpoch();
        epochBumped = true;
        ++dashboardRequest;
        if (state.selectedSwarmId !== args.swarm_id) resetWorkerSelection();
        state.historyBrowsingMode = state.historyDrawerOpen = state.globalOverride = false;
        state.historySwarmId = state.historyTeamId = null;
        state.selectedTeamId = null;
        state.selectedSwarmId = args.swarm_id;
      }
      if (typeof args.team_id === "string" && args.team_id) {
        pollScheduler.bumpEpoch();
        epochBumped = true;
        ++dashboardRequest;
        if (!args.swarm_id && state.selectedTeamId !== args.team_id) {
          state.selectedSwarmId = null;
          resetWorkerSelection();
        }
        state.selectedTeamId = args.team_id;
      }
      if (typeof args.worker_name === "string" && args.worker_name) {
        if (state.selectedWorkerName !== args.worker_name) {
          selectActiveWorker(args.worker_name, { openDetail: true });
        } else {
          state.workerDetailOpen = true;
        }
      }
      if (typeof args.tab === "string") {
        applyTab(args.tab as WorkbenchTab);
        state.userSelectedTab = true;
      }
      if (epochBumped && connected && !isWorkbenchHidden()) {
        pollScheduler.scheduleNext();
      }
    };

    app.ontoolresult = (result) => {
      if (!isCurrentMcpSession()) return;
      const snap = extractStructured<DashboardSnapshot>(result);
      if (!connected) {
        if (snap && Array.isArray(snap.backends)) pending = snap;
        return;
      }
      if (snap && Array.isArray(snap.backends) && !isWorkbenchHidden()) consumeResult(snap);
      void pollScheduler.trigger({ fromPoll: false, skipNoopRender: true }).catch((err) => {
        if (isCurrentMcpSession()) showToast(String(err));
      });
    };

    app.ontoolcancelled = () => {
      if (!isCurrentMcpSession()) return;
      if (connected && !isWorkbenchHidden()) {
        pollScheduler.scheduleNext();
      }
    };

    app.onhostcontextchanged = (ctx) => {
      if (!isCurrentMcpSession()) return;
      const previous = state.conversationId;
      const previousRepo = state.repoRoot;
      applySessionHints(ctx);
      hostTheme = ctx.theme ?? hostTheme;
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
      applyPreferences(hostTheme);
      if (connected && (previous !== state.conversationId || previousRepo !== state.repoRoot)) {
        void refreshDashboard(false, true).catch((err) => {
          if (isCurrentMcpSession()) showToast(String(err));
        });
      }
    };

    app.onteardown = async () => {
      if (!isCurrentMcpSession()) return {};
      disposeEmbeddedWorkbench();
      return {};
    };

    await app.connect();
    if (!isCurrentMcpSession()) return;
    const ctx = app.getHostContext();
    applySessionHints(ctx);
    hostTheme = ctx?.theme ?? hostTheme;
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    const caps = app.getHostCapabilities() as { message?: unknown; sendMessage?: unknown; canSendMessage?: boolean } | undefined;
    state.canSendMessage = caps?.canSendMessage ?? Boolean(caps?.message ?? caps?.sendMessage);
    const pendingSnap = pending as DashboardSnapshot | null;
    state.surfaceMode = pendingSnap?.surface === "global"
      ? "global"
      : pendingSnap?.surface === "workbench"
        ? "workbench"
        : state.canSendMessage || Boolean(state.conversationId)
          ? "workbench"
          : "global";
    if (pendingSnap) consumeResult(pendingSnap);
  }
  if (workbenchDisposed || sessionEpoch !== workbenchEpoch) return;
  connected = true;
  if (!isWorkbenchHidden()) {
    try {
      const result = await callBackendTool<{ ui_preferences: UiPreferencesRecord }>(
        "app_preferences", { op: "get" }, { method: "GET", url: "/api/preferences" },
      );
      if (workbenchDisposed || sessionEpoch !== workbenchEpoch) return;
      applyServerPreferences(result.ui_preferences);
    } catch (err) {
      console.error("[poly-swarm ui] preferences:", err);
    }
  }
  if (workbenchDisposed || sessionEpoch !== workbenchEpoch) return;
  await refreshDashboard(false, true).catch((err) => showToast(String(err)));
  if (workbenchDisposed || sessionEpoch !== workbenchEpoch) return;
  pollScheduler.scheduleNext();
}

export function reportDashboardError(err: unknown): void {
  showToast(String(err));
}
