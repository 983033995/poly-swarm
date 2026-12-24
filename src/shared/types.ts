import type { WorkerInputs } from "../core/worker_inputs.js";
import type { WorkerAccessSummary } from "./worker_access.js";
import type { StaffAvatarId } from "./avatars.js";
export type { StaffAvatarId };

export type BuiltinRealBackendId =
  | "agy"
  | "claude-code"
  | "codex"
  | "cursor"
  | "grok"
  | "opencode"
  | "qoder"
  | "codebuddy"
  | "trae";

export type CustomBackendId = `custom:${string}`;

export type RealBackendId = BuiltinRealBackendId | CustomBackendId;

export type BackendId = RealBackendId | "mock";

export type WorkerRole = "author" | "verifier" | "researcher" | "worker";

export type CapabilityTag =
  | "architect"
  | "author"
  | "verifier"
  | "research"
  | "enterprise"
  | "fanout";

export type WorkerState = "waiting" | "working" | "stopped" | "error" | "killed";

export type ConfiguredProtocol = "headless_cli" | "acp";

export type ApprovalOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always" | "unknown";

export type ApprovalDecision = "allow_once" | "reject_once" | "cancelled";

export type ApprovalDecisionSource = "policy" | "user" | "system";

export type ApprovalReasonCode =
  | "readonly_safe_tool"
  | "readonly_blocked"
  | "user_approved"
  | "user_rejected"
  | "timeout"
  | "turn_cancelled"
  | "owner_lost"
  | "disconnect"
  | "shutdown";

export type CodexAppServerDecision = "accept" | "decline" | "cancel";

export interface ApprovalOptionItem {
  option_id: string;
  label: string;
  kind: ApprovalOptionKind;
}

export interface ToolApprovalRecord {
  id: string;
  swarm_id: string;
  worker_name: string;
  turn_id: string;
  owner_instance_id: string | null;
  backend: BackendId;
  protocol: "acp" | "app_server";
  connection_id: string;
  rpc_id_json: string;
  session_id: string | null;
  vendor_turn_id: string | null;
  tool_call_id: string | null;
  mode: "readonly" | "write";
  action_kind: string;
  title: string;
  preview: string;
  action_fingerprint: string;
  options_json: string;
  status: "pending" | "resolved";
  decision: ApprovalDecision | null;
  decision_source: ApprovalDecisionSource | null;
  reason_code: ApprovalReasonCode | null;
  selected_option_id: string | null;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
  delivery_status: "pending" | "sent" | "failed" | "unknown";
}

export interface ToolApprovalSummary {
  id: string;
  swarm_id: string;
  worker_name: string;
  turn_id: string;
  backend: BackendId;
  protocol: "acp" | "app_server";
  mode: "readonly" | "write";
  action_kind: string;
  title: string;
  preview: string;
  status: "pending" | "resolved";
  decision: ApprovalDecision | null;
  decision_source: ApprovalDecisionSource | null;
  reason_code: ApprovalReasonCode | null;
  can_allow_once: boolean;
  can_reject_once: boolean;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
}

export interface TerminalTakeoverInfo {
  supported: boolean;
  command: string | null;
  reason: string | null;
}

export type WorkspaceMode = "inherit" | "share" | "branch";

export type ErrorKind =
  | "evidence_missing"
  | "none"
  | "quota_exhausted"
  | "auth_error"
  | "config_error"
  | "connection_error"
  | "timeout"
  | "cancelled"
  | "binary_missing"
  | "permission_denied"
  | "file_lookup_exhausted"
  | "unauthorized_write"
  | "unknown";

export type UsageAccuracy = "exact" | "hook" | "estimated";

export type EventKind =
  | "system"
  | "thought"
  | "tool_call"
  | "tool_result"
  | "text"
  | "error"
  | "usage"
  | "raw";

export type MessageTag =
  | "brief"
  | "update"
  | "done"
  | "blocked"
  | "stall"
  | "review_pass"
  | "review_fail"
  | "merged"
  | "system";

export type SeatLifecycleState = "active" | "retired" | "superseded";

export type DeliverableState =
  | "draft"
  | "submitted"
  | "changes_requested"
  | "approved"
  | "merged"
  | "superseded"
  | "discarded";

export type AssignmentState = "active" | "completed" | "superseded" | "aborted";

export type WorktreeGcStatus = "none" | "clean" | "pending_manual";

export interface WorkerSeatLifecycleRecord {
  worker_id: string;
  swarm_id: string;
  seat_state: SeatLifecycleState;
  replaced_by_worker_id: string | null;
  required_result: number;
  reason: string | null;
  actor: string | null;
  updated_at: number;
}

export interface WorkerDeliverableRecord {
  id: string;
  swarm_id: string;
  worker_id: string;
  revision_no: number;
  state: DeliverableState;
  start_oid: string | null;
  source_oid: string | null;
  target_ref: string | null;
  submit_seq: number | null;
  review_epoch: number;
  origin?: string;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  reason: string | null;
}

export interface WorkerMergeRecord {
  id: string;
  swarm_id: string;
  worker_id: string;
  deliverable_id: string;
  repo_key: string;
  target_ref: string;
  source_oid: string;
  target_before_oid: string;
  merge_oid: string;
  parent1_oid: string;
  parent2_oid: string;
  review_id: string | null;
  board_seq: number | null;
  op_id: string | null;
  origin: string;
  evidence_quality: "verified" | "reachable_only" | "legacy_inferred";
  created_at: number;
}

export interface WorkerAssignmentRecord {
  id: string;
  swarm_id: string;
  worker_id: string;
  generation: number;
  target_deliverable_id: string | null;
  trigger_seq: number | null;
  state: AssignmentState;
  result_kind: string | null;
  result_seq: number | null;
  result_turn_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface WorkerDeliveryReviewRecord {
  id: string;
  swarm_id: string;
  deliverable_id: string;
  assignment_id: string | null;
  reviewed_oid: string;
  review_epoch: number;
  decision: "pass" | "fail";
  reviewer_worker_id: string;
  turn_id: string | null;
  board_seq: number | null;
  applied_to_state?: number;
  /** Read-only enforcement level actually used by the reviewing turn. */
  sandbox_tier?: SandboxTier | null;
  verification_json: string | null;
  created_at: number;
}

export interface WorkerMergeReceiptSummary {
  merge_oid: string;
  parent1_oid: string;
  parent2_oid: string;
  source_oid: string;
  target_ref: string;
  review_seq: number | null;
  board_seq: number | null;
  evidence_quality?: "verified" | "reachable_only" | "legacy_inferred";
  created_at: number;
}

export interface ActiveRiskItem {
  id: string;
  kind: "review_failed" | "worker_blocked" | "backend_cooling" | "close_blocked" | "gc_pending";
  worker_name?: string | null;
  backend?: BackendId | null;
  seq?: number | null;
  summary: string;
  deliverable_id?: string | null;
  assignment_id?: string | null;
}

export interface FinishBlockItem {
  worker_name: string;
  workspace_path: string;
  branch: string | null;
  head_sha: string | null;
  dirty: boolean;
  reason: string;
  suggested_actions: string[];
}

export interface FinishSwarmOptions {
  discardUnmerged?: Array<{
    worker_name: string;
    expected_head?: string | null;
    reason: string;
  }>;
  skipGc?: boolean;
}

export interface SwarmRecord {
  id: string;
  title: string;
  repo_root: string;
  base_branch: string | null;
  status: "active" | "done" | "archived";
  closing_state?: "open" | "closing" | "closed";
  gc_status?: WorktreeGcStatus;
  gc_pending_json?: string | null;
  run_generation?: number;
  plan_json: string | null;
  policy_json?: string | null;
  team_id?: string | null;
  conversation_id?: string | null;
  conversation_source?: string | null;
  wave_index?: number;
  auto_created_by_workflow?: number;
  created_at: number;
  updated_at: number;
}

export type TeamStatus = "active" | "paused" | "archived";

export interface TeamRecord {
  id: string;
  name: string;
  goal: string | null;
  repo_root: string;
  status: TeamStatus;
  active_swarm_id: string | null;
  policy_json?: string | null;
  created_at: number;
  updated_at: number;
}

export interface SessionBindingRecord {
  conversation_id: string;
  team_id: string;
  active_swarm_id: string | null;
  repo_root: string | null;
  window_label: string | null;
  last_opened_at: number;
  updated_at: number;
}

export type SessionMatchReason =
  | "explicit_swarm"
  | "explicit_team"
  | "conversation_binding"
  | "repo_match"
  | "recent_workbench_focus"
  | "recent_active_team"
  | "none";

export interface UiPreferencesRecord {
  language: "zh-CN" | "en";
  theme: "system" | "dark" | "light";
  showOfficeBanner: boolean;
  animatedAvatars: boolean;
  autoCollapseBannerNarrow: boolean;
}

export interface ChannelRecord {
  id: number;
  swarm_id: string;
  name: string;
  topic: string | null;
  archived: number;
  created_at: number;
}

export interface WorkerRecord {
  id: string;
  swarm_id: string;
  name: string;
  role: WorkerRole;
  capability: CapabilityTag;
  backend: BackendId;
  model: string | null;
  effort: string | null;
  state: WorkerState;
  workspace_mode: WorkspaceMode;
  workspace_path: string;
  worktree_branch: string | null;
  session_id: string | null;
  needs_handoff: number;
  auto_fallback: number;
  review_of: string | null;
  channels_json: string;
  last_read_seq: number;
  last_post_seq: number;
  last_error: string | null;
  owner_instance_id?: string | null;
  identity_id?: string | null;
  staff_id?: string | null;
  agy_account_id?: string | null;
  company_id?: string | null;
  parent_node?: string | null;
  policy_source?: PolicyLayer | null;
  resolved_policy_json?: string | null;
  session_protocol?: string | null;
  created_at: number;
  updated_at: number;
}

export interface BoardMessage {
  seq: number;
  swarm_id: string;
  channel: string;
  sender: string;
  tag: MessageTag;
  text: string;
  mentions_json: string;
  refs_json: string;
  turn_id: string | null;
  suppress_wake?: number;
  created_at: number;
}

export type PendingDispatchStatus = "pending" | "claimed" | "uncertain";

export interface PendingDispatchRecord {
  swarm_id: string;
  worker_name: string;
  trigger_seq: number;
  status: PendingDispatchStatus;
  owner_instance_id: string | null;
  claimed_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface TurnRecord {
  id: string;
  swarm_id: string;
  worker_name: string;
  backend: BackendId;
  model: string | null;
  actual_model?: string | null;
  effort?: string | null;
  mode: "readonly" | "write";
  protocol?: "headless_cli" | "app_server" | "acp";
  trigger_seq: number | null;
  assignment_id?: string | null;
  prompt_preview: string;
  status: "running" | "completed" | "failed" | "cancelled";
  error_kind: ErrorKind;
  error_message: string | null;
  output_text: string | null;
  structured_json: string | null;
  session_id_used: string | null;
  session_id_returned: string | null;
  duration_ms: number | null;
  tool_calls_count: number;
  owner_instance_id?: string | null;
  company_id?: string | null;
  started_at: number;
  ended_at: number | null;
}

export interface WorkerEvent {
  id: number;
  turn_id: string;
  swarm_id: string;
  worker_name: string;
  seq_in_turn: number;
  kind: EventKind;
  title: string | null;
  content: string;
  meta_json: string | null;
  created_at: number;
}

export type ProviderCreditsScope = "turn" | "session";
export type ProviderCreditsStatus = "known" | "partial";

export interface UsageRecord {
  id: number;
  turn_id: string;
  swarm_id: string;
  worker_name: string;
  backend: BackendId;
  model: string | null;
  accuracy: UsageAccuracy;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  cost_usd: number | null;
  provider_credits?: number | null;
  provider_credits_scope?: ProviderCreditsScope | null;
  provider_credits_status?: ProviderCreditsStatus | null;
  duration_ms: number;
  tool_calls_count: number;
  company_id?: string | null;
  created_at: number;
}

export interface BackendHealth {
  backend: BackendId;
  installed: number;
  binary_path: string | null;
  version: string | null;
  supports_acp: number;
  cli_supports_acp?: number;
  active_protocol?: "headless_cli" | "app_server" | "acp";
  supports_headless: number;
  supports_resume: number;
  supports_exact_usage: number;
  supports_strict_readonly?: number;
  vendor_family?: string;
  cooldown_until: number | null;
  cooldown_reason: string | null;
  last_checked_at: number;
}

export interface SwarmPlanThread {
  id: string;
  title: string;
  goal: string;
  tasks: string[];
}

export interface SwarmPlan {
  goal: {
    title: string;
    line: string;
  };
  tasks: Record<string, string>;
  threads: SwarmPlanThread[];
}

export interface WorkflowStepDef {
  worker_inputs?: WorkerInputs;
  expected_company_id?: string;
  expected_vendor_family?: string;
  id: string;
  staff_id?: string;
  backend?: BackendId;
  capability?: CapabilityTag;
  model?: string;
  effort?: string;
  readonly?: boolean;
  prompt: string;
  json_schema?: Record<string, unknown>;
  timeout_ms?: number;
}

export interface WorkflowPhaseDef {
  name: string;
  mode: "parallel" | "pipeline";
  steps: WorkflowStepDef[];
}

export interface WorkflowDefinition {
  description: string;
  repo_root?: string;
  swarm_id?: string;
  team_id?: string;
  conversation_id?: string;
  phases: WorkflowPhaseDef[];
}

export interface WorkflowRecord {
  id: string;
  swarm_id: string | null;
  description: string;
  definition_json: string;
  status: "running" | "completed" | "failed";
  results_json: string | null;
  logs_json: string;
  error: string | null;
  started_at: number;
  ended_at: number | null;
}

export interface UsageAggregate {
  key: string;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  cost_usd: number;
  known_cost_usd?: number;
  priced_turns?: number;
  unpriced_turns?: number;
  duration_ms: number;
  tool_calls_count: number;
  exact_turns: number;
  hook_turns: number;
  estimated_turns: number;
}

/** Usage grouped for a dashboard surface. `company_id` is set when the row is a company aggregate. */
export interface UsageSummaryRow extends UsageAggregate {
  company_id?: string | null;
}

export interface RepeatedFindingGateSummary {
  status: "paused" | "scheduled";
  source_oid: string;
  verdict_seq: number;
  finding_ids: string[];
  previous_oid: string;
  previous_seq: number;
  stall_seq: number | null;
  scheduled_seq: number | null;
}

export interface RepairRecoveryInput {
  recipient?: string;
  target_sha?: string;
  verdict_seq?: number;
  finding_id?: string;
  violated_rule?: string;
  blocked_counterexample?: string;
  preserved_positive_case?: string;
  reverification?: string;
  objective?: string;
  constraints?: string;
  request_id?: string;
}

export interface RepairRecoveryDispatchResult {
  author: string;
  status: "scheduled" | "blocked";
  reason: string;
  missing?: string[];
}

export interface WorkerSummary extends WorkerRecord {
  work_access?: WorkerAccessSummary;
  display_name?: string | null;
  staff_avatar?: StaffAvatarId | null;
  channels: string[];
  latest_turn: TurnRecord | null;
  latest_event: WorkerEvent | null;
  pending_dispatch_seq?: number | null;
  usage: UsageAggregate;
  pending_approval_count?: number;
  takeover?: TerminalTakeoverInfo;
  seat_state?: SeatLifecycleState;
  replaced_by?: string | null;
  deliverable_state?: DeliverableState | null;
  merged_count?: number;
  assignment_state?: AssignmentState | null;
  assignment_verdict?: "pass" | "fail" | "done" | null;
  repeat_repair_gate?: RepeatedFindingGateSummary | null;
}

export type WorkbenchTab =
  | "detail"
  | "graph"
  | "board"
  | "usage"
  | "settings"
  | "overview"
  | "members";

export type PolicyLayer =
  | "builtin"
  | "global_ui"
  | "project"
  | "session"
  | "worker_explicit";

export type PromptMergeMode = "replace" | "append";

export type PlannedGraphLinkKind =
  | "dispatch"
  | "review"
  | "reports_to"
  | "depends_on"
  | "handoff";

export interface DispatchIdentitySpec {
  id: string;
  label: string;
  description?: string;
  base_role: WorkerRole;
  capability: CapabilityTag;
  preferred_backends?: BackendId[];
  model?: string;
  effort?: string;
  workspace_mode?: WorkspaceMode;
  auto_fallback?: boolean;
  require_cross_vendor?: boolean;
  reports_to?: string;
  review_by?: string;
  system_prompt?: string;
  skill_paths?: string[];
  prompt_mode?: PromptMergeMode;
  enabled?: boolean;
  weight?: number;
}

export interface DispatchIdentityPatch {
  label?: string | null;
  description?: string | null;
  base_role?: WorkerRole | null;
  capability?: CapabilityTag | null;
  preferred_backends?: BackendId[] | null;
  model?: string | null;
  effort?: string | null;
  workspace_mode?: WorkspaceMode | null;
  auto_fallback?: boolean | null;
  require_cross_vendor?: boolean | null;
  reports_to?: string | null;
  review_by?: string | null;
  system_prompt?: string | null;
  skill_paths?: string[] | null;
  prompt_mode?: PromptMergeMode | null;
  enabled?: boolean | null;
  weight?: number | null;
}

export interface PlannedGraphLink {
  from: string;
  to: string;
  kind: PlannedGraphLinkKind;
  label?: string;
  source?: PolicyLayer;
}

export interface BackendPolicyOverride {
  enabled?: boolean | null;
  defaultModel?: string | null;
  defaultEffort?: string | null;
}

export interface DispatchPolicyLayerConfig {
  routes?: Partial<Record<CapabilityTag, BackendId[] | null>>;
  backends?: Partial<Record<BackendId, BackendPolicyOverride | null>>;
  identities?: Record<string, DispatchIdentityPatch | null>;
  topology?: PlannedGraphLink[];
  /**
   * Opt-in two-tier review gate: when true, formal review selection and formal
   * deliverable merges only accept adapters with `hasOsReadonlySandbox === true`.
   * Defaults to false so existing behavior is unchanged.
   */
  require_os_sandbox_for_formal_merge?: boolean | null;
}

export interface FieldProvenance {
  layer: PolicyLayer;
  weight: number;
  detail?: string;
}

export interface ResolvedDispatchIdentity extends DispatchIdentitySpec {
  source: PolicyLayer;
  weight: number;
  builtin: boolean;
  enabled: boolean;
  field_sources: Record<string, FieldProvenance>;
  prompt_layers?: PolicyLayer[];
}

export interface ResolvedBackendPolicy {
  backend: BackendId;
  enabled: boolean;
  globally_disabled: boolean;
  defaultModel?: string;
  defaultEffort?: string;
  enabled_source: FieldProvenance;
  model_source?: FieldProvenance;
  effort_source?: FieldProvenance;
}

export interface PolicyLayerStatus {
  layer: Exclude<PolicyLayer, "worker_explicit">;
  weight: number;
  label: string;
  active: boolean;
  path?: string | null;
  override_count: number;
  raw?: DispatchPolicyLayerConfig | null;
}

export interface ResolvedDispatchPolicy {
  routes: Record<CapabilityTag, BackendId[]>;
  route_sources: Record<CapabilityTag, FieldProvenance>;
  backends: Partial<Record<BackendId, ResolvedBackendPolicy>>;
  identities: Record<string, ResolvedDispatchIdentity>;
  topology: PlannedGraphLink[];
  layers: PolicyLayerStatus[];
  warnings: string[];
  project_config_path: string | null;
  swarm_id: string | null;
  require_os_sandbox_for_formal_merge?: boolean;
  require_os_sandbox_for_formal_merge_source?: FieldProvenance;
}

export interface WorkerPolicySnapshot {
  work_access?: WorkerAccessSummary;
  identity_id: string;
  base_role: WorkerRole;
  capability: CapabilityTag;
  backend: BackendId;
  model: string | null;
  effort: string | null;
  workspace_mode: WorkspaceMode;
  auto_fallback: boolean;
  reports_to: string | null;
  review_by: string | null;
  policy_source: PolicyLayer;
  field_sources: Record<string, FieldProvenance>;
  automatic_dispatch?: { key: string; phase: "primary" | "review" };
}

export type GraphNodeKind =
  | "coordinator"
  | "user"
  | "worker"
  | "native"
  | "planned"
  | "workflow_step"
  | "repo";

export type GraphEdgeKind =
  | "dispatch"
  | "mention"
  | "handoff"
  | "review"
  | "review_pass"
  | "review_fail"
  | "fallback"
  | "merge"
  | "reports_to"
  | "depends_on";

export interface DispatchEdgeRecord {
  id: number;
  swarm_id: string;
  from_node: string;
  to_node: string;
  kind: GraphEdgeKind;
  seq: number | null;
  turn_id: string | null;
  label: string | null;
  meta_json: string | null;
  created_at: number;
  /** Native timeline marker and bounded display fields; never copy NativeEvent.summary here. */
  native_event_id?: string;
  native_execution_id?: string;
  native_host?: import("./native.js").NativeHost;
  native_kind?: import("./native.js").NativeEvent["kind"];
  native_source?: import("./native.js").NativeSource;
  native_agent_id?: string;
  native_name?: string;
  native_model?: string;
  native_tool?: string;
  native_status?: string;
}

export interface DispatchGraphNode {
  id: string;
  label: string;
  kind: GraphNodeKind;
  layer: number;
  is_planned_only: boolean;
  identity_id?: string | null;
  role?: WorkerRole | null;
  capability?: CapabilityTag | null;
  backend?: BackendId | null;
  model?: string | null;
  effort?: string | null;
  state: WorkerState | "active" | "planned" | "completed" | "failed" | "running" | "merged";
  workspace_mode?: WorkspaceMode | null;
  worktree_branch?: string | null;
  review_of?: string | null;
  reports_to?: string | null;
  policy_source?: PolicyLayer | null;
  turns?: number;
  total_tokens?: number;
  cost_usd?: number;
  review_status?: "pending" | "pass" | "fail" | null;
  /** Native-only identity metadata; kept separate from schedulable worker fields. */
  native_execution_id?: string;
  native_host?: import("./native.js").NativeHost;
  native_state?: import("./native.js").NativeState;
}

export interface DispatchGraphEdge {
  id: string;
  from: string;
  to: string;
  kind: GraphEdgeKind;
  mode: "actual" | "planned";
  count: number;
  label?: string;
  seq?: number | null;
  turn_id?: string | null;
  source_layer?: PolicyLayer | null;
  created_at?: number;
  meta?: Record<string, unknown> | null;
}

export interface DispatchGraphSummary {
  worker_count: number;
  native_count?: number;
  planned_only_count: number;
  actual_edge_count: number;
  planned_edge_count: number;
  review_pass_count: number;
  review_fail_count: number;
  pending_review_count: number;
  fallback_count: number;
  merge_count: number;
}

export interface DispatchGraph {
  swarm_id: string;
  title: string;
  backfilled: boolean;
  nodes: DispatchGraphNode[];
  edges: DispatchGraphEdge[];
  timeline: DispatchEdgeRecord[];
  summary: DispatchGraphSummary;
  generated_at: number;
}

export interface BackendModelOption {
  id: string;
  label?: string;
  source?: "configured" | "detected" | "fallback";
  detected_at?: number | null;
}

export interface BackendConfigEntry {
  enabled: boolean;
  defaultModel?: string;
  defaultEffort?: string;
}

export interface UiFocusState {
  swarm_id: string | null;
  worker_name: string | null;
  tab: WorkbenchTab;
  seq: number;
  updated_at: number;
  workbench_alive: boolean;
}

export interface CandidateGateFailure {
  gate: "G1" | "G2" | "G4" | "G6";
  reason: string;
}

/**
 * How read-only enforcement is achieved for a seat:
 * - `os_sandbox`: the adapter enforces an OS-level read-only sandbox (`capabilities.hasOsReadonlySandbox`).
 * - `policy_readonly`: the adapter only promises policy/prompt-level read-only, which a model can violate.
 */
export type SandboxTier = "os_sandbox" | "policy_readonly";

export interface CandidateEvaluation {
  backend: RealBackendId;
  model: string | null;
  effort: string | null;
  vendor_family: string;
  sandbox_tier: SandboxTier;
  eligible: boolean;
  recommended: boolean;
  reasons: string[];
  gate_failures: CandidateGateFailure[];
}

export interface WorkerDeliverableSummary {
  worker_name: string;
  branch: string | null;
  target_branch: string | null;
  head_sha: string | null;
  head_oid?: string | null;
  git_unverified?: boolean;
  dirty: boolean | null;
  dirty_verified?: boolean;
  dirty_files: string[];
  latest_review: BoardMessage | null;
  latest_review_sandbox_tier?: SandboxTier | null;
  reviewed_sha: string | null;
  needs_independent_reviewer: boolean;
  sha_matches: boolean;
  stale: boolean;
  deliverable_id?: string | null;
  revision_no?: number;
  lifecycle_state?: DeliverableState;
  merged_count?: number;
  merges?: WorkerMergeReceiptSummary[];
  seat_state?: SeatLifecycleState;
  worktree_exists?: boolean;
}

export interface WorkerSwitchRecord {
  swarm_id: string;
  worker_name: string;
  from_backend: BackendId;
  to_backend: BackendId;
  from_model: string | null;
  to_model: string | null;
  auto: boolean;
  reason: string | null;
  seq: number | null;
  created_at: number;
}

export interface SwarmBriefSummary {
  worker_count: number;
  active_worker_count: number;
  backends: BackendId[];
  known_cost_usd: number;
  priced_turns: number;
  unpriced_turns: number;
  total_tokens: number;
}

export interface TeamSummary extends SwarmBriefSummary {
  team: TeamRecord;
  waves: SwarmRecord[];
  wave_count: number;
  bound_conversations: number;
  is_bound_to_current: boolean;
  latest_blackboard: BoardMessage[];
}

export interface BackendUsageBreakdown {
  backend: BackendId;
  model: string | null;
  turns: number;
  total_tokens: number;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_hit_rate: number | null;
  known_cost_usd: number;
  estimated_cost_usd: number;
  priced_turns: number;
  unpriced_turns: number;
  duration_ms: number;
  tool_calls_count: number;
}

export interface UsageBreakdownSummary {
  turns: number;
  tool_calls_count: number;
  duration_ms: number;
  avg_output_tps: number | null;
  total_tokens: number;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_hit_rate: number | null;
  known_cost_usd: number;
  estimated_cost_usd: number;
  priced_turns: number;
  unpriced_turns: number;
  exact_turns: number;
  hook_turns: number;
  estimated_turns: number;
  by_backend: BackendUsageBreakdown[];
}

export interface SessionTurnUsageItem {
  turn_id: string;
  worker_name: string;
  backend: BackendId;
  model: string | null;
  accuracy: UsageAccuracy;
  status: TurnRecord["status"] | null;
  trigger_seq: number | null;
  prompt_preview: string | null;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cache_hit_rate: number | null;
  cost_usd: number | null;
  estimated_cost_usd: number | null;
  provider_credits?: number | null;
  provider_credits_scope?: ProviderCreditsScope | null;
  provider_credits_status?: ProviderCreditsStatus | null;
  duration_ms: number;
  tool_calls_count: number;
  created_at: number;
}

export interface VendorUsageSummary {
  backend: BackendId;
  totals: UsageBreakdownSummary;
  models: BackendUsageBreakdown[];
}

export interface ConversationWaveSummary extends SwarmBriefSummary {
  native_totals?: import("./native.js").NativeTotals;
  swarm: SwarmRecord;
  team_id: string | null;
  team_name: string | null;
  team_status: TeamStatus | null;
  is_workflow: boolean;
  is_manual_assignment: boolean;
  latest_signal: Pick<BoardMessage, "seq" | "tag" | "sender" | "created_at"> | null;
  last_activity_at: number;
  usage: UsageBreakdownSummary;
}

export interface ConversationArchiveSummary {
  native_totals?: import("./native.js").NativeTotals;
  conversation_id: string;
  title: string | null;
  custom_title: string | null;
  host_title: string | null;
  title_source: "custom" | "host" | "binding" | "none";
  is_current: boolean;
  bound_team_id: string | null;
  bound_swarm_id: string | null;
  repo_roots: string[];
  primary_repo_root: string | null;
  team_ids: string[];
  wave_count: number;
  real_wave_count: number;
  workflow_wave_count: number;
  worker_count: number;
  backends: BackendId[];
  known_cost_usd: number;
  priced_turns: number;
  unpriced_turns: number;
  total_tokens: number;
  latest_signal: (Pick<BoardMessage, "seq" | "tag" | "sender" | "created_at"> & { swarm_id: string }) | null;
  last_activity_at: number;
  updated_at: number;
  usage: UsageBreakdownSummary;
  waves: ConversationWaveSummary[];
}

export interface ConversationArchivesPayload {
  sessions: ConversationArchiveSummary[];
  unassigned_waves: ConversationWaveSummary[];
  total_sessions: number;
  total_unassigned: number;
}

export interface AgyAccountOption {
  id: string;
  email: string;
}

export interface AgyCompany {
  id: string;
  name: string;
  enabled: boolean;
  default_model: string | null;
  default_effort: string | null;
  cooldown_until: number | null;
}

export interface AgyCompanyView extends AgyCompany {
  account_available: boolean;
  account_hint?: string;
}

export interface CustomAgentSpec {
  id: CustomBackendId;
  label: string;
  protocol: "acp_stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  default_model?: string | null;
  default_effort?: string | null;
  vendor_family?: string | null;
  supports_strict_readonly?: boolean;
  enabled: boolean;
  created_at: number;
  updated_at: number;
}

/** Redacted custom-agent view. Never includes env values or the full command path. */
export interface CustomAgentSummary {
  id: CustomBackendId;
  label: string;
  protocol: "acp_stdio";
  command_basename: string;
  args_count: number;
  env_keys: string[];
  default_model: string | null;
  default_effort: string | null;
  vendor_family: string | null;
  supports_strict_readonly: boolean;
  enabled: boolean;
  created_at: number;
  updated_at: number;
}

export interface RegisteredCompany {
  id: string;
  backend: RealBackendId;
  name: string;
  account_id: string | null;
  account_email: string | null;
  account_label: string | null;
  profile_dir: string | null;
  env_file: string | null;
  default_model: string | null;
  default_effort: string | null;
  vendor_family: string | null;
  sort_order: number;
  enabled: boolean;
  cooldown_until: number | null;
  cooldown_reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface RegisteredCompanyView {
  id: string;
  backend: RealBackendId;
  name: string;
  account_id: string | null;
  account_email: string | null;
  account_label: string | null;
  profile_hint: string | null;
  has_profile_dir: boolean;
  has_env_file: boolean;
  default_model: string | null;
  default_effort: string | null;
  vendor_family: string | null;
  sort_order: number;
  enabled: boolean;
  cooldown_until: number | null;
  cooldown_reason: string | null;
  status: "ready" | "cooling" | "disabled" | "missing_env";
  usage_summary?: UsageSummaryRow;
  account_available?: boolean;
  account_hint?: string;
}

/** Observed execution outcomes in this service's task database, not a quality score. */
export interface StaffPerformance {
  staff_id: string;
  assignments: number;
  completed_turns: number;
  failed_turns: number;
  cancelled_turns: number;
  running_turns: number;
  average_completed_duration_ms: number | null;
  last_turn_at: number | null;
}

export interface StaffRosterMember {
  id: string;
  name: string;
  title: string;
  avatar: StaffAvatarId;
  backend: RealBackendId;
  model: string;
  effort?: string | null;
  role: WorkerRole;
  capability: CapabilityTag;
  identity_id?: string | null;
  company_id?: string | null;
  bio?: string | null;
  enabled: boolean;
  builtin?: boolean;
  created_at: number;
  updated_at: number;
}

export type TeamTaskTemplate = "reviewed_change";

export type TeamTaskStage =
  | "assigned"
  | "implementing"
  | "reviewing"
  | "revising"
  | "needs_attention"
  | "reviewed"
  | "merged";

export type TeamTaskNextActor = "author" | "reviewer" | "coordinator" | "user" | null;

export type TeamTaskReasonCode =
  | "preparing"
  | "preparation_failed"
  | "preparation_interrupted"
  | "write_outcome_unknown"
  | "review_retry_limit"
  | "repeated_finding"
  | "review_blocked"
  | "same_sha_rereview_blocked"
  | "seat_unavailable"
  | "git_unverified"
  | "dirty_worktree"
  | "wrong_branch"
  | "stale_submission"
  | "no_submitted_commit"
  | "review_queued"
  | "review_running"
  | "review_passed"
  | "changes_requested"
  | "author_running"
  | "author_queued"
  | "review_not_scheduled"
  | "task_evidence_missing"
  | "author_retry_required"
  | "closed_without_delivery"
  | "merge_verified";

export interface TeamTaskProjection {
  template: TeamTaskTemplate;
  acceptance: string[];
  stage: TeamTaskStage;
  next_actor: TeamTaskNextActor;
  reason: TeamTaskReasonCode;
  evidence?: {
    worker_name?: string;
    seq?: number;
    sha?: string;
  };
}

export type TeamFlowMode = "economy" | "balanced" | "rigorous";

export type CouncilMode = "host_plus_one" | "dual_external";

export interface TeamFlowSlotRef {
  staff_id?: string | null;
  backend: RealBackendId;
  company_id?: string | null;
  model?: string | null;
  effort?: string | null;
}

export interface TeamFlowModeConfig {
  council_enabled: boolean;
  council_mode: CouncilMode;
  council_pool: TeamFlowSlotRef[];
  execute_slots: TeamFlowSlotRef[];
  review_slots: TeamFlowSlotRef[];
}

export interface TeamFlowProfile {
  version: 1;
  revision: number;
  enabled: boolean;
  active_mode: TeamFlowMode;
  modes: Record<TeamFlowMode, TeamFlowModeConfig>;
  updated_at: number;
}

export type HostClientKind = "antigravity" | "gemini-app" | "codex" | "workbuddy" | "cursor" | "claude-code" | "http" | "unknown";

export interface HostContext {
  host: HostClientKind;
  vendor_family: string | null;
  client_name?: string | null;
}

export interface CouncilSeatCandidate {
  staff_id: string;
  name: string;
  backend: RealBackendId;
  company_id: string | null;
  role: WorkerRole;
  capability: CapabilityTag;
  model: string | null;
  effort: string | null;
  vendor_family?: string;
}

export interface CouncilResolution<T extends CouncilSeatCandidate = CouncilSeatCandidate> {
  enabled: boolean;
  mode: CouncilMode;
  host_participates: boolean;
  host_context: HostContext;
  primary_external: T | null;
  secondary_external: T | null;
  skipped: Array<{
    staff_id: string;
    name: string;
    vendor_family: string;
    reason: "same_vendor_as_host" | "duplicate_vendor_family" | "ineligible";
  }>;
}

export interface CouncilPlanRecord {
  swarm_id: string;
  plan_id: string;
  revision: number;
  request_id: string;
  summary: string;
  acceptance: string[];
  host_vendor_family: string | null;
  council_workers: string[];
  frozen_at: number;
}

export interface DashboardSnapshot {
  native?: import("./native.js").NativeSnapshot;
  native_overview?: import("./native.js").NativeHostOverview[];
  surface?: "workbench" | "inline" | "global";
  swarm: SwarmRecord | null;
  swarms: SwarmRecord[];
  team?: TeamRecord | null;
  teams?: TeamSummary[];
  conversation_archives?: ConversationArchivesPayload;
  team_waves?: SwarmRecord[];
  match_reason?: SessionMatchReason;
  active_conversation_id?: string | null;
  /** Exact live wave binding for a local workbench link, not a host chat selection. */
  development_conversation_id?: string;
  ui_preferences?: UiPreferencesRecord;
  data_dir?: string;
  plugin_version?: string;
  plan: SwarmPlan | null;
  channels: ChannelRecord[];
  workers: WorkerSummary[];
  board_tail: BoardMessage[];
  backends: BackendHealth[];
  workflows: WorkflowRecord[];
  usage_totals: UsageAggregate;
  usage_by_backend: UsageAggregate[];
  usage_by_worker: UsageAggregate[];
  global_usage_by_backend?: UsageAggregate[];
  global_usage_by_vendor?: Partial<Record<BackendId, VendorUsageSummary>>;
  agy_companies?: AgyCompanyView[];
  agy_company_usage?: UsageAggregate[];
  companies?: RegisteredCompanyView[];
  custom_agents?: CustomAgentSummary[];
  company_usage?: UsageSummaryRow[];
  session_usage_breakdown?: UsageBreakdownSummary;
  session_usage_by_worker?: Record<string, UsageBreakdownSummary>;
  session_turn_usages?: SessionTurnUsageItem[];
  swarm_summaries?: Record<string, SwarmBriefSummary>;
  secondment_history?: WorkerSwitchRecord[];
  deliverables?: Record<string, WorkerDeliverableSummary>;
  blackboard_messages?: BoardMessage[];
  read_only_reason?: string | null;
  pending_approvals?: ToolApprovalSummary[];
  pending_approval_count?: number;
  ui_action_token?: string;
  ui_focus: UiFocusState;
  ui_build_id?: string;
  effective_defaults: Partial<Record<BackendId, { model?: string; effort?: string }>>;
  backend_configs: Partial<Record<RealBackendId, BackendConfigEntry>>;
  staff_roster?: StaffRosterMember[];
  staff_performance?: StaffPerformance[];
  team_flow?: TeamFlowProfile;
  host_context?: HostContext;
  council_plan?: CouncilPlanRecord | null;
  dispatch_policy?: ResolvedDispatchPolicy | null;
  dispatch_graph?: DispatchGraph | null;
  active_risks?: ActiveRiskItem[];
  merge_receipts?: Array<WorkerMergeReceiptSummary & { worker_name: string; revision_no: number }>;
  config_path?: string;
  projected?: boolean;
  inline_mode?: "dispatch" | "recap";
  default_collapsed?: boolean;
  team_task?: TeamTaskProjection | null;
  generated_at: number;
}

export interface TeamAttachResult {
  team: TeamRecord;
  swarm: SwarmRecord | null;
  binding: SessionBindingRecord | null;
  handoff_context: string;
  snapshot: DashboardSnapshot;
}

export interface WorkspaceDiffResult {
  branch: string | null;
  stat: string;
  files: string[];
  patch_preview: string;
  truncated: boolean;
  head_sha?: string | null;
  dirty?: boolean;
  dirty_files?: string[];
  target_branch?: string | null;
  mode?: "live" | "replayed" | "dual";
  merged_count?: number;
  merged_stat?: string;
  merged_files?: string[];
  merged_patch_preview?: string;
  merged_truncated?: boolean;
}

export interface WorkerDetailPayload {
  worker: WorkerSummary;
  turns: TurnRecord[];
  latest_turn_events: WorkerEvent[];
  events_by_turn?: Record<string, WorkerEvent[]>;
  trigger_messages?: Record<number, BoardMessage>;
  diff: WorkspaceDiffResult | null;
  approvals?: ToolApprovalSummary[];
}
