import crypto from "node:crypto";
import { z } from "zod";
import type { HostContext, WorkspaceMode } from "../shared/types.js";
import type { PolySwarmDB } from "./db.js";

const fullOid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/i);

/**
 * Credentials stay with this repository, seat configuration and sandbox layout.
 * Only their fingerprints are persisted, not the underlying paths or settings.
 */
export const EXECUTION_CAPABILITY_CONTEXT = z.strictObject({
  operation: z.literal("git_commit"),
  backend: z.string().min(1).max(80).refine(v => v !== "mock"),
  adapter_protocol: z.enum(["headless_cli", "app_server", "acp"]),
  host: z.enum(["antigravity", "gemini-app", "codex", "workbuddy", "cursor", "claude-code", "http", "unknown"]),
  vendor_family: z.string().min(1).max(80).nullable(),
  service_version: z.string().min(1).max(80),
  adapter_build_sha256: sha256,
  repository_scope_sha256: sha256,
  seat_config_sha256: sha256,
  cli_version: z.string().min(1).max(256),
  cli_binary_sha256: sha256,
  session_lifecycle: z.enum(["new", "resumed"]),
  workspace_mode: z.enum(["inherit", "share", "branch"]),
  write_topology: z.strictObject({
    workspace_device: z.string().min(1).max(64),
    gitdir_device: z.string().min(1).max(64),
    layout: z.enum(["linked_worktree", "isolated_clone", "inherited_repo"]),
    gitdir_relation: z.enum(["inside_workspace", "outside_workspace"]),
  }),
});
export type ExecutionCapabilityContext = z.infer<typeof EXECUTION_CAPABILITY_CONTEXT>;

/** Raw evidence is accepted only by the internal qualification path, never worker input. */
export const EXECUTION_CAPABILITY_OBSERVATION = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("qualified"), source_oid: fullOid, parent_oid: fullOid,
    exit_code: z.literal(0), commit_created: z.literal(true), verified_direct_child: z.literal(true),
    worktree_clean: z.literal(true), commit_command_verified: z.literal(true),
    tool_calls: z.number().int().positive().max(100), observed_at: z.number().int().positive() }),
  z.strictObject({ outcome: z.literal("rejected"), reason: z.enum(["permission_denied", "command_failed", "inconclusive"]),
    exit_code: z.number().int().nullable(), observed_at: z.number().int().positive() }),
]);
export type ExecutionCapabilityObservation = z.infer<typeof EXECUTION_CAPABILITY_OBSERVATION>;
export const EXECUTION_CAPABILITY_QUALIFICATION = z.strictObject({
  schema_version: z.literal(1),
  context: EXECUTION_CAPABILITY_CONTEXT,
  outcome: z.enum(["qualified", "rejected"]),
  proof: EXECUTION_CAPABILITY_OBSERVATION,
});
export type ExecutionCapabilityQualification = z.infer<typeof EXECUTION_CAPABILITY_QUALIFICATION>;

export const EXECUTION_CAPABILITY_TTL_MS = 24 * 60 * 60 * 1000;
const keyFor = (context: ExecutionCapabilityContext) =>
  "execution_capability:" + crypto.createHash("sha256").update(JSON.stringify(context)).digest("hex");

/**
 * Called only after the local controlled probe path produced an observation.
 * The caller must construct `context` from engine-owned host, seat, config and
 * workspace state; never accept context fields from worker input or MCP.
 */
export function recordExecutionCapabilityQualification(
  db: PolySwarmDB,
  context: ExecutionCapabilityContext,
  observation: ExecutionCapabilityObservation,
): void {
  const safeContext = EXECUTION_CAPABILITY_CONTEXT.parse(context);
  const safeObservation = EXECUTION_CAPABILITY_OBSERVATION.parse(observation);
  if (safeObservation.observed_at > Date.now() + 60_000) throw new Error("Qualification observation is from the future.");
  const qualification = EXECUTION_CAPABILITY_QUALIFICATION.parse({
    schema_version: 1, context: safeContext, outcome: safeObservation.outcome, proof: safeObservation,
  });
  const key = keyFor(safeContext);
  db.atomic(() => {
    const old = EXECUTION_CAPABILITY_QUALIFICATION.safeParse(db.getAppKv(key));
    // A late completion from another instance must not undo a newer denial.
    // If two observations share a clock tick, prefer the denial.
    if (old.success && (old.data.proof.observed_at > safeObservation.observed_at ||
        (old.data.proof.observed_at === safeObservation.observed_at && old.data.proof.outcome === "rejected"))) return;
    db.setAppKv(key, qualification);
  });
}

/** Exact context match, with a short lifetime; no fallback across backends or worktree layouts. */
export function hasExecutionCapabilityQualification(
  db: PolySwarmDB,
  context: ExecutionCapabilityContext,
  now = Date.now(),
): boolean {
  const normalized = EXECUTION_CAPABILITY_CONTEXT.safeParse(context);
  if (!normalized.success) return false;
  const qualification = db.getAppKv<ExecutionCapabilityQualification>(keyFor(normalized.data));
  if (!qualification) return false;
  const parsed = EXECUTION_CAPABILITY_QUALIFICATION.safeParse(qualification);
  return parsed.success && keyFor(parsed.data.context) === keyFor(normalized.data) &&
    parsed.data.outcome === "qualified" && parsed.data.proof.outcome === "qualified" &&
    parsed.data.proof.source_oid !== parsed.data.proof.parent_oid && parsed.data.proof.observed_at <= now &&
    now - parsed.data.proof.observed_at <= EXECUTION_CAPABILITY_TTL_MS;
}

export function executionCapabilityContext(input: {
  backend: string;
  adapterProtocol: "headless_cli" | "app_server" | "acp";
  hostContext: HostContext;
  serviceVersion: string;
  adapterBuildSha256: string;
  repositoryScopeSha256: string;
  seatConfigSha256: string;
  cliVersion: string;
  cliBinarySha256: string;
  sessionLifecycle: "new" | "resumed";
  workspaceMode: WorkspaceMode;
  topology: ExecutionCapabilityContext["write_topology"];
}): ExecutionCapabilityContext {
  return EXECUTION_CAPABILITY_CONTEXT.parse({
    operation: "git_commit",
    backend: input.backend,
    adapter_protocol: input.adapterProtocol,
    host: input.hostContext.host,
    vendor_family: input.hostContext.vendor_family,
    service_version: input.serviceVersion,
    adapter_build_sha256: input.adapterBuildSha256,
    repository_scope_sha256: input.repositoryScopeSha256,
    seat_config_sha256: input.seatConfigSha256,
    cli_version: input.cliVersion,
    cli_binary_sha256: input.cliBinarySha256,
    session_lifecycle: input.sessionLifecycle,
    workspace_mode: input.workspaceMode,
    write_topology: input.topology,
  });
}
