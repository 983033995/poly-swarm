/** A host run is not a schedulable WorkerRecord, nor a source of formal verdicts. */
export type NativeHost = "antigravity" | "codex" | "workbuddy" | "gemini-app";

const nativeHostLabels: Record<NativeHost, string> = {
  antigravity: "Antigravity", codex: "Codex", workbuddy: "WorkBuddy", "gemini-app": "Gemini App",
};
export function nativeHostLabel(host: NativeHost): string { return nativeHostLabels[host]; }
export function supportsNativeHooks(host: NativeHost): boolean { return host === "codex" || host === "antigravity"; }
/** A reply alone is not the host task's terminal result. */
export function requiresHostConfirmation(host: NativeHost): boolean { return host === "workbuddy" || host === "gemini-app"; }

export type NativeState = "reserved" | "running" | "stopped" | "completed" | "cancelled" | "failed" | "disconnected" | "unconfirmed";
export type NativeSource = "host_hook" | "self_report";
/** Only user-visible text from a delegated task, never a model input or a tool payload. */
export interface NativeMessageInput {
  kind: "task" | "follow_up" | "reply" | "final";
  text: string;
  trigger_seq?: number;
}
export interface NativeMessage extends NativeMessageInput {
  row_id: number;
  event_id: string;
  /** A workbench follow-up has no turn until the host identifies it. */
  turn_id: string | null;
  source: NativeSource | "workbench";
  created_at: number;
  control_state?: NativeControl["state"];
}
export interface NativeMessagePage {
  messages: NativeMessage[];
  next_before: number | null;
}
export interface NativeUsageInput {
  scope: "request" | "agent_exclusive" | "agent_inclusive" | "session_cumulative" | "unknown";
  total_tokens: number | null;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  reasoning_tokens?: number;
  credits?: number;
  cost_usd?: number;
}
export interface NativeObservation {
  agent_id: string;
  event_id: string;
  kind: "started" | "stopped" | "completed" | "cancelled" | "failed" | "progress" | "tool_started" | "tool_completed" | "model_request" | "model_result" | "disconnected";
  name?: string;
  parent_agent_id?: string;
  model?: string;
  tool?: string;
  turn_id?: string;
  status?: string;
  usage?: NativeUsageInput;
}
export interface NativeUsage {
  known_tokens: number | null;
  reported_tokens: number | null;
  reported_cost_usd?: number;
  reported_credits?: number;
  inclusive_tokens: number | null;
  accuracy: "exact" | "partial" | "reported" | "unknown";
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  reasoning_tokens?: number;
  credits?: number;
  cost_usd?: number;
}
export interface NativeEvent extends NativeObservation {
  source: NativeSource;
  created_at: number;
  summary?: string;
  /** Read-time SQLite cursor; never written into the host event payload. */
  row_id?: number;
}
export interface NativeControl {
  id: string;
  kind: "stop" | "message";
  message?: string;
  record_in_chat?: boolean;
  turn_id?: string;
  state: "requested" | "acknowledged" | "rejected";
  created_at: number;
}
export interface NativeExecution {
  id: string;
  agent_id: string | null;
  parent_agent_id: string | null;
  name: string;
  staff_id: string | null;
  origin: "delegated" | "observed" | "main";
  host: NativeHost;
  state: NativeState;
  source: NativeSource;
  requested_model: string | null;
  actual_model: string | null;
  started_at: number;
  updated_at: number;
  ended_at: number | null;
  usage: NativeUsage;
  tool_calls: number;
  model_requests: number;
  events: NativeEvent[];
  /** Dashboard-only total, including events outside the latest 40. */
  event_count?: number;
  /** Dashboard-only cursor to load events older than this execution's first 40. */
  next_before?: number | null;
  /** Compact dashboard context for events omitted from the latest 40. */
  highlights?: NativeEvent[];
  /** Dashboard-only metadata across all pages; never message text or a board post. */
  message_calls?: { count: number; last_at: number };
  /** Bodies are fetched separately when the user opens the conversation. */
  message_count?: number;
  controls: NativeControl[];
}

export function isNativeMember(execution: NativeExecution): boolean {
  return execution.origin !== "main" && Boolean(execution.agent_id) && execution.agent_id !== "__main__";
}

export interface NativeEventPage {
  events: NativeEvent[];
  next_before: number | null;
}
export interface NativeTotals {
  executions: number;
  known_tokens: number | null;
  unknown_exec_count: number;
  exact_exec_count: number;
  reported_tokens: number | null;
}
export interface NativeSnapshot {
  host: NativeHost;
  can_manage: boolean;
  observing: boolean;
  capture_replies?: boolean;
  executions: NativeExecution[];
  totals: NativeTotals;
  truncated: boolean;
}
export interface NativeHostOverview extends NativeTotals {
  host: NativeHost;
  status: "ok" | "legacy" | "unavailable";
  external_tokens: number | null;
  external_estimated_turns: number;
  external_turns: number;
}
export interface NativeAction {
  swarm_id: string;
  action: "observe" | "capture_replies" | "stop" | "message";
  enabled?: boolean;
  execution_id?: string;
  message?: string;
  record_in_chat?: boolean;
  request_id?: string;
}
