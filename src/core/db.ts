import { initNativeTables } from "./native_store.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { seedDeliverableTaskDraft } from "./deliverable_defaults.js";
import type {
  AgyCompany,
  AssignmentState,
  BackendHealth,
  BackendId,
  RealBackendId,
  RegisteredCompany,
  RegisteredCompanyView,
  UsageSummaryRow,
  BoardMessage,
  CapabilityTag,
  ChannelRecord,
  ConversationArchiveSummary,
  ConversationArchivesPayload,
  ConversationWaveSummary,
  DeliverableState,
  DispatchEdgeRecord,
  DispatchPolicyLayerConfig,
  ErrorKind,
  EventKind,
  GraphEdgeKind,
  MessageTag,
  PendingDispatchRecord,
  PendingDispatchStatus,
  PolicyLayer,
  ProviderCreditsScope,
  ProviderCreditsStatus,
  SandboxTier,
  SeatLifecycleState,
  SessionBindingRecord,
  StaffPerformance,
  StaffRosterMember,
  SwarmBriefSummary,
  TeamFlowProfile,
  SwarmPlan,
  SwarmRecord,
  TeamRecord,
  TeamSummary,
  ToolApprovalRecord,
  TurnRecord,
  UsageAccuracy,
  UsageAggregate,
  UsageRecord,
  VendorUsageSummary,
  WorkerAssignmentRecord,
  WorkerDeliverableRecord,
  WorkerDeliveryReviewRecord,
  WorkerEvent,
  WorkerMergeReceiptSummary,
  WorkerMergeRecord,
  WorkerRecord,
  WorkerRole,
  WorkerSeatLifecycleRecord,
  WorkerState,
  WorkflowDefinition,
  WorkflowRecord,
  WorkspaceMode,
  WorktreeGcStatus,
} from "../shared/types.js";
import type { UsageSnapshotFrame } from "./adapters/base.js";
import { isValidBackendId } from "./config.js";
import {
  aggregateNormalizedUsage,
  aggregateUsageByVendor,
  normalizeProviderCredits,
  normalizeUsageRow,
  type SwarmTurnUsageRow,
} from "./pricing.js";
import {
  nonEmptyId,
  resolveTurnAccounting,
  type CumulativeVector,
  type SnapshotBaselineReason,
  type UsageAccountingMode,
} from "./usage_accounting.js";
import {
  mergeTeamFlowOverride,
  normalizeTeamFlowProfile,
  sanitizeStoredTeamFlowProfile,
  type StoredTeamFlowProfile,
  type TeamFlowSaveInput,
} from "../shared/team_flow.js";

function normalizeRow<T>(row: unknown): T | null {
  if (!row || typeof row !== "object") return null;
  return { ...(row as Record<string, unknown>) } as T;
}

function normalizeRows<T>(rows: unknown[]): T[] {
  return rows.map((r) => ({ ...(r as Record<string, unknown>) }) as T);
}

export const STAFF_ROSTER_KV_KEY = "staff_roster";
export const TEAM_FLOW_PROFILE_KV_KEY = "team_flow_profile_v1";

export class TeamFlowRevisionConflictError extends Error {
  constructor(
    public readonly expectedRevision: number,
    public readonly actualRevision: number,
  ) {
    super(`Team Flow revision conflict: expected ${expectedRevision}, actual ${actualRevision}.`);
    this.name = "TeamFlowRevisionConflictError";
  }
}

function isSharedTalentKvKey(key: string): boolean {
  return key === STAFF_ROSTER_KV_KEY || key === TEAM_FLOW_PROFILE_KV_KEY;
}
const TALENT_IMPORTED_KEY = "legacy_talent_imported";
// 按源路径记录已导入状态，替代旧的全局布尔闩：新宿主（如 WorkBuddy）的独立库
// 在共享 talent.db 已存在时仍应被导入，否则三端花名册无法收敛。
const TALENT_IMPORTED_SOURCES_KEY = "legacy_talent_imported_sources";
const TALENT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS app_kv (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agy_companies (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    default_model TEXT,
    default_effort TEXT,
    cooldown_until INTEGER
  );
  CREATE TABLE IF NOT EXISTS companies (
    id TEXT PRIMARY KEY,
    backend TEXT NOT NULL,
    name TEXT NOT NULL,
    account_id TEXT,
    account_email TEXT,
    account_label TEXT,
    profile_dir TEXT,
    env_file TEXT,
    default_model TEXT,
    default_effort TEXT,
    vendor_family TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    cooldown_until INTEGER,
    cooldown_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_companies_backend ON companies(backend);
`;

export const COMPANY_ID_BACKFILL_KEY = "company_id_agy_backfill_v1";
export const AGY_USAGE_TOTAL_BACKFILL_KEY = "agy_usage_total_backfill_v2";

export interface UsageLedgerRecord extends UsageRecord {
  source_total_tokens?: number | null;
  breakdown_available?: number;
  accounting_mode?: UsageAccountingMode | null;
}

export interface UsageSnapshotRecord {
  id: number;
  turn_id: string;
  swarm_id: string;
  worker_name: string;
  backend: BackendId;
  protocol: string;
  company_id: string;
  session_id: string;
  snapshot_seq: number;
  vendor_turn_id: string | null;
  scope: string;
  accuracy: UsageAccuracy;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  total_tokens: number | null;
  cost_usd: number | null;
  delta_input_tokens: number | null;
  delta_output_tokens: number | null;
  delta_reasoning_tokens: number | null;
  delta_cache_read_tokens: number | null;
  delta_cache_write_tokens: number | null;
  delta_total_tokens: number | null;
  baseline_reason: SnapshotBaselineReason | null;
  is_baseline: number;
  created_at: number;
}

export interface FinalizeTurnCompletionInput {
  status: "completed" | "failed" | "cancelled";
  error_kind: ErrorKind;
  error_message?: string | null;
  output_text?: string | null;
  structured_json?: string | null;
  session_id_returned?: string | null;
  actual_model?: string | null;
  duration_ms: number;
  tool_calls_count: number;
}

export interface FinalizeTurnUsageInput {
  turn_id?: string;
  swarm_id?: string;
  worker_name?: string;
  backend?: BackendId;
  model?: string | null;
  protocol?: "headless_cli" | "app_server" | "acp";
  company_id?: string | null;
  session_id_used?: string | null;
  accuracy: UsageAccuracy;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  total_tokens?: number;
  cost_usd?: number | null;
  provider_credits?: number | null;
  provider_credits_scope?: ProviderCreditsScope | null;
  provider_credits_status?: ProviderCreditsStatus | null;
  duration_ms?: number;
  tool_calls_count?: number;
  usageSnapshots?: UsageSnapshotFrame[];
}

export interface FinalizeTurnAccountingInput {
  turn_id?: string;
  usage: FinalizeTurnUsageInput;
  completion: FinalizeTurnCompletionInput;
  snapshots?: readonly UsageSnapshotFrame[] | null;
}

export interface FinalizeTurnAccountingResult {
  usage: UsageLedgerRecord;
  accounting_mode: UsageAccountingMode;
  idempotent_replay: boolean;
  settled_event_id: number | null;
  diagnostic_event_id: number | null;
  snapshots_written: number;
  session_id: string | null;
}

export function agyCompanyIdFromAccount(accountId: string | null | undefined): string | null {
  if (!accountId) return null;
  return accountId.startsWith("agy-") ? accountId : `agy-${accountId}`;
}

function assertCompanyWrite(id: string, backend: string, name: string): asserts backend is RealBackendId {
  if (!id.trim() || id.includes("\0") || name.trim() === "" || name.includes("\0")) {
    throw new Error("Company id and name must be non-empty strings without NUL.");
  }
  if (!isValidBackendId(backend) || backend === "mock") {
    throw new Error(`Invalid company backend '${backend}'.`);
  }
}

function syncAgyCompaniesIntoCompanies(db: DatabaseSync): void {
  const now = Date.now();
  db.prepare(`
    INSERT INTO companies (
      id, backend, name, account_id, account_email, account_label, profile_dir, env_file,
      default_model, default_effort, vendor_family, sort_order, enabled, cooldown_until,
      cooldown_reason, created_at, updated_at
    )
    SELECT id, 'agy', name, NULL, NULL, NULL, NULL, NULL,
           default_model, default_effort, NULL, 0, enabled, cooldown_until,
           NULL, ?, ?
    FROM agy_companies
    WHERE NOT EXISTS (SELECT 1 FROM companies c WHERE c.id = agy_companies.id)
  `).run(now, now);
}

type CompanySqlRow = Omit<RegisteredCompany, "enabled" | "backend"> & { enabled: number; backend: string };

function mapCompanyRow(row: CompanySqlRow): RegisteredCompany {
  const backend = isValidBackendId(row.backend) && row.backend !== "mock" ? row.backend : "agy";
  return {
    id: row.id,
    backend,
    name: row.name,
    account_id: row.account_id ?? null,
    account_email: row.account_email ?? null,
    account_label: row.account_label ?? null,
    profile_dir: row.profile_dir ?? null,
    env_file: row.env_file ?? null,
    default_model: row.default_model ?? null,
    default_effort: row.default_effort ?? null,
    vendor_family: row.vendor_family ?? null,
    sort_order: Number(row.sort_order ?? 0),
    enabled: Number(row.enabled) === 1,
    cooldown_until: row.cooldown_until == null ? null : Number(row.cooldown_until),
    cooldown_reason: row.cooldown_reason ?? null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

export function companyToView(company: RegisteredCompany, now = Date.now()): RegisteredCompanyView {
  const profileHint = company.profile_dir ? path.basename(company.profile_dir) || null : null;
  let status: RegisteredCompanyView["status"] = "ready";
  if (!company.enabled) status = "disabled";
  else if (company.cooldown_until != null && company.cooldown_until > now) status = "cooling";
  else if (company.env_file && !fs.existsSync(company.env_file)) status = "missing_env";
  return {
    id: company.id,
    backend: company.backend,
    name: company.name,
    account_id: company.account_id,
    account_email: company.account_email,
    account_label: company.account_label,
    profile_hint: profileHint,
    has_profile_dir: Boolean(company.profile_dir),
    has_env_file: Boolean(company.env_file),
    default_model: company.default_model,
    default_effort: company.default_effort,
    vendor_family: company.vendor_family,
    sort_order: company.sort_order,
    enabled: company.enabled,
    cooldown_until: company.cooldown_until,
    cooldown_reason: company.cooldown_reason,
    status,
  };
}

function immediateTransaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function readKv(db: DatabaseSync, key: string): unknown {
  const row = db.prepare("SELECT value_json FROM app_kv WHERE key = ?").get(key);
  return row ? JSON.parse(String(row.value_json)) : null;
}

function writeKv(db: DatabaseSync, key: string, value: unknown): void {
  db.prepare(`
    INSERT INTO app_kv (key, value_json, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value), Date.now());
}

/**
 * Read-only probe used before taking the talent write lock. `null` means the
 * shared talent schema is missing and a write transaction is required; an empty
 * array means schema is present and no listed legacy source still needs import.
 */
function sharedTalentPendingSources(db: DatabaseSync, legacyFiles: string[]): string[] | null {
  const hasTable = (table: string) =>
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) !== undefined;
  if (!hasTable("agy_companies") || !hasTable("app_kv") || !hasTable("companies")) return null;
  const storedSources = readKv(db, TALENT_IMPORTED_SOURCES_KEY);
  const importedSources = new Set<string>(
    Array.isArray(storedSources) ? storedSources.filter((s): s is string => typeof s === "string") : [],
  );
  if (importedSources.size === 0 && readKv(db, TALENT_IMPORTED_KEY)) {
    for (const legacyFile of legacyFiles.slice(0, 2)) importedSources.add(path.resolve(legacyFile));
  }
  const pending: string[] = [];
  for (const legacyFile of new Set(legacyFiles.map((item) => path.resolve(item)))) {
    if (importedSources.has(legacyFile)) continue;
    try {
      fs.statSync(legacyFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    pending.push(legacyFile);
  }
  return pending;
}

function openSharedTalent(file: string, legacyFiles: string[]): DatabaseSync {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(file, "a", 0o600));
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    // Fast path: an initialized catalog with no pending legacy import needs no
    // write lock. Avoid BEGIN IMMEDIATE so another running host keeps writing.
    if (sharedTalentPendingSources(db, legacyFiles)?.length === 0) return db;
    immediateTransaction(db, () => {
      db.exec(TALENT_SCHEMA);
      syncAgyCompaniesIntoCompanies(db);
      // 兼容历史闩：若旧键已置位且无源清单，把旧 Codex/Antigravity 两个源标记为已导入，
      // 但继续处理本次新增的源（如 WorkBuddy），避免新宿主库被旧闩永久忽略。
      const storedSources = readKv(db, TALENT_IMPORTED_SOURCES_KEY);
      const importedSources = new Set<string>(
        Array.isArray(storedSources) ? storedSources.filter((s): s is string => typeof s === "string") : [],
      );
      if (importedSources.size === 0 && readKv(db, TALENT_IMPORTED_KEY)) {
        for (const legacyFile of legacyFiles.slice(0, 2)) importedSources.add(path.resolve(legacyFile));
      }
      const companies = new Map<string, AgyCompany>();
      const employees = new Map<string, Record<string, unknown>>();
      let savedRoster = false;
      const companyFields = (company: AgyCompany) =>
        JSON.stringify([company.name, company.enabled, company.default_model, company.default_effort]);
      const staffFields = (employee: Record<string, unknown>) =>
        JSON.stringify(Object.keys(employee).sort().filter((key) => key !== "created_at" && key !== "updated_at")
          .map((key) => [key, employee[key]]));
      for (const legacyFile of new Set(legacyFiles.map((item) => path.resolve(item)))) {
        if (importedSources.has(legacyFile)) continue;
        try {
          fs.statSync(legacyFile);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw err;
        }
        const legacy = new DatabaseSync(legacyFile, { readOnly: true });
        try {
          legacy.exec("PRAGMA busy_timeout = 5000; BEGIN;");
          const hasTable = (table: string) => legacy.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
          if (hasTable("agy_companies")) {
            const rows = normalizeRows<Omit<AgyCompany, "enabled"> & { enabled: number }>(
              legacy.prepare("SELECT * FROM agy_companies ORDER BY rowid").all(),
            );
            for (const row of rows) {
              const company = { ...row, enabled: row.enabled === 1 };
              const prev = companies.get(company.id);
              if (prev && companyFields(prev) !== companyFields(company)) {
                throw new Error(`Conflicting company records for '${company.id}' in the host talent catalogs.`);
              }
              companies.set(company.id, { ...company, cooldown_until: Math.max(prev?.cooldown_until ?? 0, company.cooldown_until ?? 0) || null });
            }
          }
          const legacyFlow = hasTable("app_kv") ? readKv(legacy, TEAM_FLOW_PROFILE_KV_KEY) : null;
          if (legacyFlow && readKv(db, TEAM_FLOW_PROFILE_KV_KEY) === null) {
            const cleanFlow = sanitizeStoredTeamFlowProfile(legacyFlow);
            if (cleanFlow) {
              writeKv(db, TEAM_FLOW_PROFILE_KV_KEY, cleanFlow);
            }
          }
          const roster = hasTable("app_kv") ? readKv(legacy, STAFF_ROSTER_KV_KEY) : null;
          if (!Array.isArray(roster)) continue;
          savedRoster = true;
          for (const employee of roster) {
            if (!employee || typeof employee.id !== "string" || !employee.id.trim()) continue;
            const prev = employees.get(employee.id);
            if (prev && staffFields(prev) !== staffFields(employee)) {
              throw new Error(`Conflicting employee records for '${employee.id}' in the host talent catalogs.`);
            }
            if (!prev) employees.set(employee.id, employee);
          }
        } finally {
          legacy.close();
        }
      }
      const insert = db.prepare("INSERT INTO agy_companies (id, name, enabled, default_model, default_effort, cooldown_until) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING");
      for (const company of companies.values()) {
        insert.run(company.id, company.name, company.enabled ? 1 : 0, company.default_model, company.default_effort, company.cooldown_until);
      }
      // 增量导入：共享库已有员工优先保留，legacy 只补充缺失项。
      const sharedRoster = readKv(db, STAFF_ROSTER_KV_KEY);
      const mergedRoster = new Map<string, Record<string, unknown>>();
      if (Array.isArray(sharedRoster)) {
        for (const item of sharedRoster) {
          if (item && typeof item.id === "string") mergedRoster.set(item.id, item as Record<string, unknown>);
        }
      }
      if (savedRoster) {
        for (const [id, employee] of employees) {
          if (!mergedRoster.has(id)) mergedRoster.set(id, employee);
        }
        writeKv(db, STAFF_ROSTER_KV_KEY, [...mergedRoster.values()]);
      }
      syncAgyCompaniesIntoCompanies(db);
      writeKv(db, TALENT_IMPORTED_KEY, true);
      // 记录本次实际处理过的源，后续的增量导入据此跳过。
      const nowImported = [...importedSources, ...Array.from(new Set(legacyFiles.map((item) => path.resolve(item))))];
      writeKv(db, TALENT_IMPORTED_SOURCES_KEY, [...new Set(nowImported)]);
    });
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

// s is the candidate swarm. Workflow steps create turns, not roster members.
const REAL_SWARM = `(s.auto_created_by_workflow = 0
  OR EXISTS (SELECT 1 FROM workers w WHERE w.swarm_id = s.id))`;

export interface ParsedMessageSignals {
  mentions: string[];
  channelMentions: string[];
  refs: number[];
  hasAll: boolean;
  tag?: MessageTag;
}

export interface HistoricalMergeResolution {
  merge_oid: string;
  parent1_oid?: string | null;
  parent2_oid?: string | null;
  target_before_oid?: string | null;
  source_oid?: string | null;
  target_ref?: string | null;
  evidence_quality: "verified" | "reachable_only" | "legacy_inferred";
}

export type HistoricalGitResolver =
  | {
      resolveMerge?: (input: {
        swarm: SwarmRecord;
        worker: WorkerRecord;
        mergedCommitHint: string | null;
        edge?: DispatchEdgeRecord;
        boardMessage?: BoardMessage;
      }) => HistoricalMergeResolution | null | undefined;
    }
  | ((input: {
      swarm: SwarmRecord;
      worker: WorkerRecord;
      mergedCommitHint: string | null;
      edge?: DispatchEdgeRecord;
      boardMessage?: BoardMessage;
    }) => HistoricalMergeResolution | null | undefined);

export interface LifecycleBackfillResult {
  seats_backfilled: number;
  deliverables_backfilled: number;
  reviews_backfilled: number;
  merges_backfilled: number;
  assignments_backfilled: number;
}

function sameOid(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function oidsMatchOrPrefix(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const na = a.trim().toLowerCase();
  const nb = b.trim().toLowerCase();
  return na === nb || (Math.min(na.length, nb.length) >= 7 && (na.startsWith(nb) || nb.startsWith(na)));
}

function isPlaceholderOid(oid: string | null | undefined): boolean {
  if (!oid) return true;
  return oid.trim().toLowerCase().startsWith("legacy-");
}

const FULL_HEX_OID_RE = /^[a-f0-9]{40,64}$/i;
const SHORT_OR_FULL_HEX_OID_RE = /^[a-f0-9]{7,64}$/i;

function isFullHexOid(oid: string | null | undefined): boolean {
  return Boolean(oid && FULL_HEX_OID_RE.test(oid.trim()));
}

function isReplayableReceiptRow(row: WorkerMergeReceiptSummary): boolean {
  return (
    row.evidence_quality === "verified" &&
    isFullHexOid(row.merge_oid) &&
    isFullHexOid(row.parent1_oid) &&
    isFullHexOid(row.parent2_oid) &&
    isFullHexOid(row.source_oid)
  );
}

const EVIDENCE_QUALITY_RANK: Record<"verified" | "reachable_only" | "legacy_inferred", number> = {
  legacy_inferred: 1,
  reachable_only: 2,
  verified: 3,
};

const REPLAYABLE_MERGE_FILTER = `
  m.evidence_quality = 'verified'
  AND LENGTH(m.merge_oid) BETWEEN 40 AND 64
  AND LENGTH(m.parent1_oid) BETWEEN 40 AND 64
  AND LENGTH(m.parent2_oid) BETWEEN 40 AND 64
  AND LENGTH(m.source_oid) BETWEEN 40 AND 64
`;

function extractReviewedCommitFromText(text: string): string | null {
  const explicit = [...text.matchAll(/\b(?:sha(?:-?1|-?256)?|commit)\s*(?:[:=]\s*|\s+)`?([a-f0-9]{7,64})\b/gi)];
  const hashes = new Set(
    (explicit.length > 0 ? explicit.map((m) => m[1]!) : text.match(/\b[a-f0-9]{7,64}\b/gi) ?? [])
      .map((sha) => sha.toLowerCase()),
  );
  return hashes.size === 1 ? [...hashes][0]! : null;
}

export function inferMessageTag(text: string): MessageTag {
  const tag = stripMarkdownCode(text).match(
    /^[ \t]*(?:@[a-z0-9_-]+(?:[ \t]*[:：][ \t]*|[ \t]+))*\[(review_fail|review_pass|blocked|stall|done|merged)\]/im,
  )?.[1];
  return (tag?.toLowerCase() as MessageTag | undefined) ?? "update";
}

/**
 * Strips fenced code blocks (``` / ~~~) and paired inline code spans in a single pass
 * while leaving unclosed stray backticks intact so real @mentions are neither leaked nor swallowed.
 */
export function stripMarkdownCode(text: string): string {
  let out = "";
  let i = 0;
  let atLineStart = true;
  const len = text.length;

  while (i < len) {
    if (atLineStart) {
      let sp = 0;
      while (sp < 3 && i + sp < len && text[i + sp] === " ") {
        sp += 1;
      }
      const ch = text[i + sp];
      if (ch === "`" || ch === "~") {
        let fenceLen = 0;
        while (i + sp + fenceLen < len && text[i + sp + fenceLen] === ch) {
          fenceLen += 1;
        }
        if (fenceLen >= 3) {
          const lineBreakIdx = text.indexOf("\n", i + sp + fenceLen);
          const eol = lineBreakIdx === -1 ? len : lineBreakIdx;
          const info = text.slice(i + sp + fenceLen, eol);
          if (ch !== "`" || !info.includes("`")) {
            let pos = eol === len ? len : eol + 1;
            let closedEnd = len;
            while (pos < len) {
              const nextNl = text.indexOf("\n", pos);
              const lineEnd = nextNl === -1 ? len : nextNl;
              const line = text.slice(pos, lineEnd).replace(/\r$/, "");
              const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
              if (
                closeMatch &&
                closeMatch[1]![0] === ch &&
                closeMatch[1]!.length >= fenceLen
              ) {
                closedEnd = nextNl === -1 ? len : nextNl + 1;
                break;
              }
              pos = nextNl === -1 ? len : nextNl + 1;
            }
            out += " \n";
            i = closedEnd;
            atLineStart = true;
            continue;
          }
        }
      }
    }

    if (text[i] === "`") {
      let openLen = 0;
      while (i + openLen < len && text[i + openLen] === "`") {
        openLen += 1;
      }
      let j = i + openLen;
      let closeEnd = -1;
      while (j < len) {
        // Guard against stray single/double backticks swallowing across paragraph breaks
        if (openLen < 3 && text[j] === "\n") {
          const rest = text.slice(j + 1);
          if (/^[ \t]*\r?\n/.test(rest)) {
            break;
          }
        }
        if (text[j] === "`") {
          let closeLen = 0;
          while (j + closeLen < len && text[j + closeLen] === "`") {
            closeLen += 1;
          }
          if (closeLen === openLen) {
            closeEnd = j + closeLen;
            break;
          }
          j += closeLen;
        } else {
          j += 1;
        }
      }
      if (closeEnd !== -1) {
        out += " ";
        i = closeEnd;
        atLineStart = false;
        continue;
      }
      out += text.slice(i, i + openLen);
      i += openLen;
      atLineStart = false;
      continue;
    }

    const cur = text[i]!;
    out += cur;
    atLineStart = cur === "\n";
    i += 1;
  }

  return out;
}

export function parseMessageSignals(text: string): ParsedMessageSignals {
  const channelMentions = new Set<string>();
  const mentions = new Set<string>();
  const refs = new Set<number>();

  const cleaned = stripMarkdownCode(text);

  // Match @#channel first so it isn't also counted as a plain #ref
  const channelRegex = /(?:^|[^a-zA-Z0-9._-])@#([a-z0-9][a-z0-9_-]{0,31})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = channelRegex.exec(cleaned)) !== null) {
    if (m[1]) channelMentions.add(m[1].toLowerCase());
  }

  const mentionRegex = /(?:^|[^a-zA-Z0-9._-])@([a-z0-9][a-z0-9_-]{0,31})\b/gi;
  while ((m = mentionRegex.exec(cleaned)) !== null) {
    if (m[1]) mentions.add(m[1].toLowerCase());
  }

  // Match standalone #123 references (not preceded by @ or identifier char)
  const refRegex = /(?:^|[^a-zA-Z0-9._@-])#(\d{1,7})\b/g;
  while ((m = refRegex.exec(cleaned)) !== null) {
    const seq = Number(m[1]);
    if (Number.isInteger(seq) && seq > 0) refs.add(seq);
  }

  const base: ParsedMessageSignals = {
    mentions: [...mentions],
    channelMentions: [...channelMentions],
    refs: [...refs],
    hasAll: mentions.has("all"),
  };
  if (inferMessageTag(text) === "merged") {
    base.tag = "merged";
  }
  return base;
}

export class PolySwarmDB {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  private readonly talent: DatabaseSync;
  private savepointSeq = 0;

  constructor(dataDir: string, sharedTalent?: { file: string; legacyFiles: string[] }) {
    if (dataDir === ":memory:") {
      this.dbPath = ":memory:";
    } else {
      fs.mkdirSync(dataDir, { recursive: true });
      this.dbPath = path.join(dataDir, "poly-swarm.db");
    }
    this.db = new DatabaseSync(this.dbPath);
    try {
      this.init();
      this.talent = sharedTalent
        ? openSharedTalent(sharedTalent.file, [...sharedTalent.legacyFiles, this.dbPath].filter((file) => file !== ":memory:"))
        : this.db;
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  private init(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
    this.transaction(() => this.migrate());
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS swarms (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        repo_root TEXT NOT NULL,
        base_branch TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        plan_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS teams (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        goal TEXT,
        repo_root TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        active_swarm_id TEXT,
        policy_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_bindings (
        conversation_id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        active_swarm_id TEXT,
        repo_root TEXT,
        window_label TEXT,
        last_opened_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversation_archives (
        conversation_id TEXT PRIMARY KEY,
        custom_title TEXT,
        host_title TEXT,
        host_summary TEXT,
        host_run_state TEXT,
        host_synced_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      ${TALENT_SCHEMA}

      CREATE TABLE IF NOT EXISTS channels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        topic TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        UNIQUE(swarm_id, name)
      );

      CREATE TABLE IF NOT EXISTS workers (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        capability TEXT NOT NULL,
        backend TEXT NOT NULL,
        model TEXT,
        effort TEXT,
        state TEXT NOT NULL DEFAULT 'waiting',
        workspace_mode TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        worktree_branch TEXT,
        session_id TEXT,
        needs_handoff INTEGER NOT NULL DEFAULT 0,
        auto_fallback INTEGER NOT NULL DEFAULT 1,
        review_of TEXT,
        channels_json TEXT NOT NULL DEFAULT '["main"]',
        last_read_seq INTEGER NOT NULL DEFAULT 0,
        last_post_seq INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(swarm_id, name)
      );

      CREATE TABLE IF NOT EXISTS board_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        channel TEXT NOT NULL DEFAULT 'main',
        sender TEXT NOT NULL,
        tag TEXT NOT NULL DEFAULT 'update',
        text TEXT NOT NULL,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        refs_json TEXT NOT NULL DEFAULT '[]',
        turn_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        worker_name TEXT NOT NULL,
        backend TEXT NOT NULL,
        model TEXT,
        mode TEXT NOT NULL,
        trigger_seq INTEGER,
        assignment_id TEXT,
        prompt_preview TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        error_kind TEXT NOT NULL DEFAULT 'none',
        error_message TEXT,
        output_text TEXT,
        structured_json TEXT,
        session_id_used TEXT,
        session_id_returned TEXT,
        duration_ms INTEGER,
        tool_calls_count INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS worker_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        swarm_id TEXT NOT NULL,
        worker_name TEXT NOT NULL,
        seq_in_turn INTEGER NOT NULL,
        kind TEXT NOT NULL,
        title TEXT,
        content TEXT NOT NULL,
        meta_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        swarm_id TEXT NOT NULL,
        worker_name TEXT NOT NULL,
        backend TEXT NOT NULL,
        model TEXT,
        accuracy TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL,
        provider_credits REAL,
        provider_credits_scope TEXT,
        provider_credits_status TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        tool_calls_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS backend_health (
        backend TEXT PRIMARY KEY,
        installed INTEGER NOT NULL DEFAULT 0,
        binary_path TEXT,
        version TEXT,
        supports_acp INTEGER NOT NULL DEFAULT 0,
        supports_headless INTEGER NOT NULL DEFAULT 1,
        supports_resume INTEGER NOT NULL DEFAULT 0,
        supports_exact_usage INTEGER NOT NULL DEFAULT 0,
        cooldown_until INTEGER,
        cooldown_reason TEXT,
        last_checked_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workflows (
        id TEXT PRIMARY KEY,
        swarm_id TEXT,
        description TEXT NOT NULL,
        definition_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        results_json TEXT,
        logs_json TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS server_instances (
        instance_id TEXT PRIMARY KEY,
        pid INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        heartbeat_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dispatch_edges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        from_node TEXT NOT NULL,
        to_node TEXT NOT NULL,
        kind TEXT NOT NULL,
        seq INTEGER,
        turn_id TEXT,
        label TEXT,
        meta_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_dispatches (
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        worker_name TEXT NOT NULL,
        trigger_seq INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        owner_instance_id TEXT,
        claimed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (swarm_id, worker_name)
      );

      CREATE INDEX IF NOT EXISTS idx_board_swarm_seq ON board_messages(swarm_id, seq);
      CREATE INDEX IF NOT EXISTS idx_events_turn_id ON worker_events(turn_id, id);
      CREATE INDEX IF NOT EXISTS idx_turns_worker ON turns(swarm_id, worker_name, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_turns_routing ON turns(backend, model, mode, ended_at DESC);
      CREATE INDEX IF NOT EXISTS idx_usage_swarm ON usage_ledger(swarm_id, backend, worker_name);
      CREATE INDEX IF NOT EXISTS idx_dispatch_edges_swarm ON dispatch_edges(swarm_id, id);
      CREATE INDEX IF NOT EXISTS idx_pending_dispatches_status ON pending_dispatches(status, updated_at ASC);

      CREATE TABLE IF NOT EXISTS tool_approvals (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL,
        worker_name TEXT NOT NULL,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        owner_instance_id TEXT,
        backend TEXT NOT NULL,
        protocol TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        rpc_id_json TEXT NOT NULL,
        session_id TEXT,
        vendor_turn_id TEXT,
        tool_call_id TEXT,
        mode TEXT NOT NULL,
        action_kind TEXT NOT NULL,
        title TEXT NOT NULL,
        preview TEXT NOT NULL,
        action_fingerprint TEXT NOT NULL,
        options_json TEXT NOT NULL,
        status TEXT NOT NULL,
        decision TEXT,
        decision_source TEXT,
        reason_code TEXT,
        selected_option_id TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        resolved_at INTEGER,
        delivery_status TEXT NOT NULL,
        UNIQUE(connection_id, rpc_id_json)
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_swarm_status ON tool_approvals(swarm_id, status);
      CREATE INDEX IF NOT EXISTS idx_approvals_turn ON tool_approvals(turn_id);

      CREATE TABLE IF NOT EXISTS worker_seat_lifecycle (
        worker_id TEXT PRIMARY KEY REFERENCES workers(id) ON DELETE CASCADE,
        swarm_id TEXT NOT NULL,
        seat_state TEXT NOT NULL CHECK(seat_state IN ('active','retired','superseded')),
        replaced_by_worker_id TEXT REFERENCES workers(id),
        required_result INTEGER NOT NULL DEFAULT 0,
        reason TEXT,
        actor TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_seat_lifecycle_swarm ON worker_seat_lifecycle(swarm_id, seat_state);

      CREATE TABLE IF NOT EXISTS worker_deliverables (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL,
        worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
        revision_no INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('draft','submitted','changes_requested','approved','merged','superseded','discarded')),
        start_oid TEXT,
        source_oid TEXT,
        target_ref TEXT,
        submit_seq INTEGER,
        review_epoch INTEGER NOT NULL DEFAULT 1,
        origin TEXT NOT NULL DEFAULT 'live',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        closed_at INTEGER,
        reason TEXT,
        UNIQUE(worker_id, revision_no)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_deliverables_open
        ON worker_deliverables(worker_id)
        WHERE state IN ('draft','submitted','changes_requested','approved');
      CREATE INDEX IF NOT EXISTS idx_worker_deliverables_swarm
        ON worker_deliverables(swarm_id, worker_id, revision_no DESC);

      CREATE TABLE IF NOT EXISTS worker_merges (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL,
        worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
        deliverable_id TEXT NOT NULL UNIQUE REFERENCES worker_deliverables(id) ON DELETE CASCADE,
        repo_key TEXT NOT NULL,
        target_ref TEXT NOT NULL,
        source_oid TEXT NOT NULL,
        target_before_oid TEXT NOT NULL,
        merge_oid TEXT NOT NULL,
        parent1_oid TEXT NOT NULL,
        parent2_oid TEXT NOT NULL,
        review_id TEXT,
        board_seq INTEGER,
        op_id TEXT,
        origin TEXT NOT NULL DEFAULT 'engine',
        evidence_quality TEXT NOT NULL DEFAULT 'verified',
        created_at INTEGER NOT NULL,
        UNIQUE(repo_key, merge_oid)
      );
      CREATE INDEX IF NOT EXISTS idx_worker_merges_swarm
        ON worker_merges(swarm_id, worker_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS worker_assignments (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL,
        worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL,
        target_deliverable_id TEXT,
        trigger_seq INTEGER,
        state TEXT NOT NULL CHECK(state IN ('active','completed','superseded','aborted')),
        result_kind TEXT,
        result_seq INTEGER,
        result_turn_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(worker_id, generation)
      );
      CREATE INDEX IF NOT EXISTS idx_worker_assignments_swarm
        ON worker_assignments(swarm_id, worker_id, generation DESC);

      CREATE TABLE IF NOT EXISTS worker_delivery_reviews (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL,
        deliverable_id TEXT NOT NULL REFERENCES worker_deliverables(id) ON DELETE CASCADE,
        assignment_id TEXT,
        reviewed_oid TEXT NOT NULL,
        review_epoch INTEGER NOT NULL,
        decision TEXT NOT NULL CHECK(decision IN ('pass','fail')),
        reviewer_worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
        turn_id TEXT,
        board_seq INTEGER UNIQUE,
        applied_to_state INTEGER NOT NULL DEFAULT 1,
        sandbox_tier TEXT,
        verification_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_delivery_reviews_lookup
        ON worker_delivery_reviews(deliverable_id, review_epoch, board_seq DESC);
    `);

    const addedAppliedToState = !this.hasColumn("worker_delivery_reviews", "applied_to_state");
    this.ensureColumn("worker_deliverables", "origin", "TEXT NOT NULL DEFAULT 'live'");
    this.ensureColumn("worker_delivery_reviews", "applied_to_state", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("worker_delivery_reviews", "sandbox_tier", "TEXT");
    if (addedAppliedToState) {
      this.backfillMigratedReviewAppliedState();
    }

    this.ensureColumn("board_messages", "suppress_wake", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("turns", "protocol", "TEXT NOT NULL DEFAULT 'headless_cli'");
    this.ensureColumn("turns", "assignment_id", "TEXT");
    this.ensureColumn("workers", "session_protocol", "TEXT");
    this.ensureColumn("workers", "owner_instance_id", "TEXT");
    this.ensureColumn("turns", "owner_instance_id", "TEXT");
    this.ensureColumn("turns", "effort", "TEXT");
    this.ensureColumn("turns", "actual_model", "TEXT");
    this.ensureColumn("backend_health", "supports_strict_readonly", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("backend_health", "cli_supports_acp", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("backend_health", "active_protocol", "TEXT NOT NULL DEFAULT 'headless_cli'");
    this.ensureColumn("swarms", "policy_json", "TEXT");
    this.ensureColumn("swarms", "team_id", "TEXT");
    this.ensureColumn("swarms", "conversation_id", "TEXT");
    this.ensureColumn("swarms", "conversation_source", "TEXT");
    this.ensureColumn("swarms", "wave_index", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("swarms", "auto_created_by_workflow", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("swarms", "closing_state", "TEXT NOT NULL DEFAULT 'open'");
    this.ensureColumn("swarms", "gc_status", "TEXT NOT NULL DEFAULT 'none'");
    this.ensureColumn("swarms", "gc_pending_json", "TEXT");
    this.ensureColumn("swarms", "run_generation", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("workers", "identity_id", "TEXT");
    this.ensureColumn("workers", "staff_id", "TEXT");
    this.ensureColumn("workers", "agy_account_id", "TEXT");
    const companyColumnsAdded = !this.hasColumn("workers", "company_id")
      || !this.hasColumn("turns", "company_id")
      || !this.hasColumn("usage_ledger", "company_id");
    this.ensureColumn("workers", "company_id", "TEXT");
    this.ensureColumn("turns", "company_id", "TEXT");
    this.ensureColumn("usage_ledger", "company_id", "TEXT");
    this.ensureColumn("usage_ledger", "provider_credits", "REAL");
    this.ensureColumn("usage_ledger", "provider_credits_scope", "TEXT");
    this.ensureColumn("usage_ledger", "provider_credits_status", "TEXT");
    this.ensureColumn("usage_ledger", "source_total_tokens", "INTEGER");
    this.ensureColumn("usage_ledger", "breakdown_available", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("usage_ledger", "accounting_mode", "TEXT");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS usage_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        swarm_id TEXT NOT NULL,
        worker_name TEXT NOT NULL,
        backend TEXT NOT NULL,
        protocol TEXT NOT NULL DEFAULT 'headless_cli',
        company_id TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL,
        snapshot_seq INTEGER NOT NULL DEFAULT 1,
        vendor_turn_id TEXT,
        scope TEXT NOT NULL,
        accuracy TEXT NOT NULL DEFAULT 'exact',
        input_tokens INTEGER,
        output_tokens INTEGER,
        reasoning_tokens INTEGER,
        cache_read_tokens INTEGER,
        cache_write_tokens INTEGER,
        total_tokens INTEGER,
        cost_usd REAL,
        delta_input_tokens INTEGER,
        delta_output_tokens INTEGER,
        delta_reasoning_tokens INTEGER,
        delta_cache_read_tokens INTEGER,
        delta_cache_write_tokens INTEGER,
        delta_total_tokens INTEGER,
        baseline_reason TEXT,
        is_baseline INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        UNIQUE(turn_id, snapshot_seq)
      );
      CREATE TABLE IF NOT EXISTS usage_scope_baselines (
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        worker_name TEXT NOT NULL,
        backend TEXT NOT NULL,
        protocol TEXT NOT NULL DEFAULT 'headless_cli',
        company_id TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL,
        last_turn_id TEXT NOT NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        reasoning_tokens INTEGER,
        cache_read_tokens INTEGER,
        cache_write_tokens INTEGER,
        total_tokens INTEGER,
        cost_usd REAL,
        baseline_reason TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (swarm_id, worker_name, backend, protocol, company_id, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_usage_turn_id ON usage_ledger(turn_id);
      CREATE INDEX IF NOT EXISTS idx_usage_snapshots_scope
        ON usage_snapshots(swarm_id, worker_name, backend, protocol, company_id, session_id, is_baseline, id DESC);
      CREATE INDEX IF NOT EXISTS idx_usage_snapshots_turn
        ON usage_snapshots(turn_id, snapshot_seq ASC);
    `);
    this.backfillScopeBaselinesIfNeeded();
    if (readKv(this.db, AGY_USAGE_TOTAL_BACKFILL_KEY) !== true) {
      this.db.exec(`
        UPDATE usage_ledger
        SET
          total_tokens = source_total_tokens,
          breakdown_available = 0
        WHERE backend = 'agy'
          AND accounting_mode IS NULL
          AND source_total_tokens IS NOT NULL
          AND source_total_tokens > total_tokens
          AND (
            MAX(0, input_tokens) +
            MAX(0, output_tokens) +
            MAX(0, reasoning_tokens) +
            MAX(0, cache_read_tokens) +
            MAX(0, cache_write_tokens)
          ) < source_total_tokens;

        UPDATE usage_ledger
        SET
          source_total_tokens = COALESCE(source_total_tokens, total_tokens),
          total_tokens =
            MAX(0, input_tokens) +
            MAX(0, output_tokens) +
            MAX(0, reasoning_tokens) +
            MAX(0, cache_read_tokens) +
            MAX(0, cache_write_tokens),
          breakdown_available = 1
        WHERE backend = 'agy'
          AND accounting_mode IS NULL
          AND (cache_read_tokens > 0 OR reasoning_tokens > 0)
          AND (
            MAX(0, input_tokens) +
            MAX(0, output_tokens) +
            MAX(0, reasoning_tokens) +
            MAX(0, cache_read_tokens) +
            MAX(0, cache_write_tokens)
          ) > total_tokens;

        UPDATE usage_ledger
        SET
          source_total_tokens = COALESCE(source_total_tokens, total_tokens),
          breakdown_available = 0
        WHERE backend = 'agy'
          AND accounting_mode IS NULL
          AND (
            MAX(0, input_tokens) +
            MAX(0, output_tokens) +
            MAX(0, reasoning_tokens) +
            MAX(0, cache_read_tokens) +
            MAX(0, cache_write_tokens)
          ) < total_tokens
          AND total_tokens > 0;
      `);
      writeKv(this.db, AGY_USAGE_TOTAL_BACKFILL_KEY, true);
    }
    if (companyColumnsAdded || readKv(this.db, COMPANY_ID_BACKFILL_KEY) !== true) {
      this.db.exec(`
        UPDATE workers
        SET company_id = CASE
          WHEN agy_account_id LIKE 'agy-%' THEN agy_account_id
          ELSE 'agy-' || agy_account_id
        END
        WHERE (company_id IS NULL OR company_id = '')
          AND agy_account_id IS NOT NULL
          AND agy_account_id <> '';
        UPDATE turns
        SET company_id = (
          SELECT CASE
            WHEN w.agy_account_id LIKE 'agy-%' THEN w.agy_account_id
            ELSE 'agy-' || w.agy_account_id
          END
          FROM workers w
          WHERE w.swarm_id = turns.swarm_id AND w.name = turns.worker_name
        )
        WHERE (company_id IS NULL OR company_id = '')
          AND EXISTS (
            SELECT 1 FROM workers w
            WHERE w.swarm_id = turns.swarm_id AND w.name = turns.worker_name
              AND w.agy_account_id IS NOT NULL AND w.agy_account_id <> ''
          );
        UPDATE usage_ledger
        SET company_id = (
          SELECT t.company_id FROM turns t WHERE t.id = usage_ledger.turn_id
        )
        WHERE (company_id IS NULL OR company_id = '')
          AND EXISTS (
            SELECT 1 FROM turns t
            WHERE t.id = usage_ledger.turn_id
              AND t.company_id IS NOT NULL AND t.company_id <> ''
          );
      `);
      writeKv(this.db, COMPANY_ID_BACKFILL_KEY, true);
    }
    syncAgyCompaniesIntoCompanies(this.db);
    this.ensureColumn("workers", "parent_node", "TEXT");
    this.ensureColumn("workers", "policy_source", "TEXT");
    this.ensureColumn("workers", "resolved_policy_json", "TEXT");
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_workers_staff ON workers(staff_id) WHERE staff_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_swarms_status_updated ON swarms(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_swarms_team ON swarms(team_id, wave_index DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_swarms_conversation ON swarms(conversation_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_teams_repo_updated ON teams(repo_root, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_session_bindings_team ON session_bindings(team_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_session_bindings_repo ON session_bindings(repo_root, last_opened_at DESC);
    `);
    initNativeTables(this.db);
    this.backfillLegacySwarmsToTeams();
  }

  private hasColumn(table: string, column: string): boolean {
    const cols = normalizeRows<{ name: string }>(this.db.prepare(`PRAGMA table_info(${table})`).all());
    return cols.some((c) => c.name === column);
  }

  private ensureColumn(table: string, column: string, columnDef: string): void {
    if (!this.hasColumn(table, column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${columnDef}`);
    }
  }

  private backfillMigratedReviewAppliedState(): void {
    // Strictly conservative migration for legacy DBs lacking applied_to_state:
    // Promote ONLY:
    // 1) reviews directly cited by worker_merges.review_id, OR
    // 2) the sole (COUNT(*) = 1) review on (deliverable_id, review_epoch) that matches the deliverable's
    //    terminal/decided state in the current epoch AND has a valid, un-overtaken active/completed assignment.
    this.db.exec(`
      UPDATE worker_delivery_reviews AS r
      SET applied_to_state = 1
      WHERE EXISTS (
        SELECT 1
        FROM worker_deliverables d
        WHERE d.id = r.deliverable_id
          AND (
            EXISTS (SELECT 1 FROM worker_merges m WHERE m.review_id = r.id)
            OR (
              COALESCE(r.verification_json, '') NOT LIKE '%"unpinned":true%'
              AND COALESCE(d.reason, '') NOT IN ('backfill_unpinned_review', 'backfill_historical_revision')
              AND (
                COALESCE(r.verification_json, '') NOT LIKE '%"backfill":true%'
                OR d.origin = 'backfill'
              )
              AND r.review_epoch = d.review_epoch
              AND (
                (d.state = 'approved' AND r.decision = 'pass')
                OR (d.state = 'changes_requested' AND r.decision = 'fail')
              )
              AND NOT EXISTS (
                SELECT 1 FROM worker_delivery_reviews r2
                WHERE r2.deliverable_id = r.deliverable_id
                  AND r2.review_epoch = r.review_epoch
                  AND r2.id <> r.id
              )
              AND r.assignment_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM worker_assignments a
                WHERE a.id = r.assignment_id
                  AND a.swarm_id = d.swarm_id
                  AND a.worker_id = r.reviewer_worker_id
                  AND (a.target_deliverable_id IS NULL OR a.target_deliverable_id = d.id)
                  AND a.state IN ('active', 'completed')
                  AND NOT EXISTS (
                    SELECT 1 FROM worker_assignments a2
                    WHERE a2.swarm_id = r.swarm_id
                      AND a2.state IN ('active', 'completed')
                      AND (
                        (a2.worker_id = r.reviewer_worker_id AND a2.generation > a.generation)
                        OR (a2.target_deliverable_id = d.id AND a2.rowid > a.rowid)
                      )
                  )
              )
            )
          )
      )
    `);
  }

  private backfillLegacySwarmsToTeams(): void {
    const swarms = normalizeRows<SwarmRecord>(
      this.db.prepare("SELECT * FROM swarms WHERE team_id IS NULL ORDER BY created_at ASC").all(),
    );
    const insertTeam = this.db.prepare(`
      INSERT INTO teams (id, name, repo_root, status, active_swarm_id, policy_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
    `);
    const assignTeam = this.db.prepare(`
      UPDATE swarms SET team_id = ?, auto_created_by_workflow = CASE
        WHEN title GLOB 'Workflow:*' AND NOT EXISTS (SELECT 1 FROM workers WHERE swarm_id = swarms.id) THEN 1
        ELSE auto_created_by_workflow END
      WHERE id = ?
    `);
    for (const swarm of swarms) {
      const teamId = `tm-${swarm.id.replace(/^sw-/, "")}`;
      const status = swarm.status === "done" ? "paused" : swarm.status;
      insertTeam.run(teamId, swarm.title, path.resolve(swarm.repo_root), status, swarm.id,
        swarm.policy_json ?? null, swarm.created_at, swarm.updated_at);
      assignTeam.run(teamId, swarm.id);
    }
  }

  transaction<T>(operation: () => T): T {
    return immediateTransaction(this.db, operation);
  }

  atomic<T>(operation: () => T): T {
    return this.runAtomic(operation);
  }

  talentTransaction<T>(operation: () => T): T {
    return this.runTalentAtomic(operation);
  }

  private runTalentAtomic<T>(fn: () => T): T {
    if (!(this.talent as { isTransaction?: boolean }).isTransaction) return immediateTransaction(this.talent, fn);
    const name = `sp_company_${++this.savepointSeq}`;
    this.talent.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      this.talent.exec(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (err) {
      this.talent.exec(`ROLLBACK TO SAVEPOINT ${name}`);
      this.talent.exec(`RELEASE SAVEPOINT ${name}`);
      throw err;
    }
  }

  initializeSharedRoster(makeDefault: () => unknown): void {
    if (this.talent === this.db) return;
    this.talentTransaction(() => {
      if (readKv(this.talent, STAFF_ROSTER_KV_KEY) === null) {
        writeKv(this.talent, STAFF_ROSTER_KV_KEY, makeDefault());
      }
    });
  }

  registerInstance(instanceId: string, pid = process.pid, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO server_instances (instance_id, pid, started_at, heartbeat_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(instance_id) DO UPDATE SET
           pid = excluded.pid,
           heartbeat_at = excluded.heartbeat_at`,
      )
      .run(instanceId, pid, now, now);
  }

  heartbeatInstance(instanceId: string, now = Date.now()): void {
    this.db
      .prepare(`UPDATE server_instances SET heartbeat_at = ? WHERE instance_id = ?`)
      .run(now, instanceId);
  }

  unregisterInstance(instanceId: string): void {
    this.db.prepare(`DELETE FROM server_instances WHERE instance_id = ?`).run(instanceId);
  }

  listInstances(): Array<{ instance_id: string; pid: number; started_at: number; heartbeat_at: number }> {
    const rows = this.db.prepare(`SELECT * FROM server_instances ORDER BY started_at ASC`).all();
    return normalizeRows<{ instance_id: string; pid: number; started_at: number; heartbeat_at: number }>(rows);
  }

  listLiveInstanceIds(staleHeartbeatMs = 60_000): Set<string> {
    const now = Date.now();
    const live = new Set<string>();
    const checkPid = (pid: number): boolean => {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException)?.code === "EPERM";
      }
    };
    for (const row of this.listInstances()) {
      const pidAlive = checkPid(row.pid);
      const heartbeatFresh = now - row.heartbeat_at <= staleHeartbeatMs;
      if (pidAlive && heartbeatFresh) {
        live.add(row.instance_id);
      }
    }
    return live;
  }

  close(): void {
    if (this.talent !== this.db) this.talent.close();
    this.db.close();
  }

  // --- Teams and session bindings ---

  createTeam(input: {
    id?: string;
    name: string;
    goal?: string | null;
    repo_root: string;
    status?: TeamRecord["status"];
    active_swarm_id?: string | null;
    policy_json?: string | null;
  }): TeamRecord {
    const id = input.id ?? `tm-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO teams (id, name, goal, repo_root, status, active_swarm_id, policy_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.name, input.goal ?? null, path.resolve(input.repo_root), input.status ?? "active",
      input.active_swarm_id ?? null, input.policy_json ?? null, now, now);
    return this.getTeam(id)!;
  }

  getTeam(id: string): TeamRecord | null {
    return normalizeRow<TeamRecord>(this.db.prepare("SELECT * FROM teams WHERE id = ?").get(id));
  }

  listTeams(limit = 30): TeamRecord[] {
    return normalizeRows<TeamRecord>(this.db.prepare(`
      SELECT * FROM teams ORDER BY updated_at DESC, rowid DESC LIMIT ?
    `).all(limit));
  }

  updateTeam(
    id: string,
    patch: Partial<Pick<TeamRecord, "name" | "goal" | "repo_root" | "status" | "active_swarm_id" | "policy_json">>,
  ): TeamRecord {
    const team = this.getTeam(id);
    if (!team) throw new Error(`Team '${id}' not found.`);
    this.db.prepare(`
      UPDATE teams SET name = ?, goal = ?, repo_root = ?, status = ?, active_swarm_id = ?, policy_json = ?,
        updated_at = ? WHERE id = ?
    `).run(patch.name ?? team.name, patch.goal === undefined ? team.goal : patch.goal,
      patch.repo_root === undefined ? team.repo_root : path.resolve(patch.repo_root), patch.status ?? team.status,
      patch.active_swarm_id === undefined ? team.active_swarm_id : patch.active_swarm_id,
      patch.policy_json === undefined ? team.policy_json ?? null : patch.policy_json, Date.now(), id);
    return this.getTeam(id)!;
  }

  listTeamSwarms(teamId: string): SwarmRecord[] {
    return normalizeRows<SwarmRecord>(this.db.prepare(`
      SELECT * FROM swarms WHERE team_id = ? ORDER BY wave_index DESC, updated_at DESC, rowid DESC
    `).all(teamId));
  }

  findLatestTeamByRepo(repoRoot: string, options?: { excludeEmptyWorkflow?: boolean }): TeamRecord | null {
    return normalizeRow<TeamRecord>(this.db.prepare(`
      SELECT t.* FROM teams t WHERE t.repo_root = ?
      ${options?.excludeEmptyWorkflow ? `AND (
        NOT EXISTS (SELECT 1 FROM swarms WHERE team_id = t.id)
        OR EXISTS (SELECT 1 FROM swarms s WHERE s.team_id = t.id AND ${REAL_SWARM})
      )` : ""}
      ORDER BY (t.status = 'active') DESC, t.updated_at DESC, t.rowid DESC LIMIT 1
    `).get(path.resolve(repoRoot)));
  }

  upsertSessionBinding(input: {
    conversation_id: string;
    team_id: string;
    active_swarm_id?: string | null;
    repo_root?: string | null;
    window_label?: string | null;
    last_opened_at?: number;
  }): SessionBindingRecord {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO session_bindings
        (conversation_id, team_id, active_swarm_id, repo_root, window_label, last_opened_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET team_id = excluded.team_id,
        active_swarm_id = excluded.active_swarm_id, repo_root = excluded.repo_root,
        window_label = CASE WHEN ? THEN excluded.window_label ELSE session_bindings.window_label END,
        last_opened_at = excluded.last_opened_at, updated_at = excluded.updated_at
    `).run(input.conversation_id, input.team_id, input.active_swarm_id ?? null,
      input.repo_root ? path.resolve(input.repo_root) : null, input.window_label ?? null, input.last_opened_at ?? now,
      now, input.window_label !== undefined ? 1 : 0);
    return this.getSessionBinding(input.conversation_id)!;
  }

  getSessionBinding(conversationId: string): SessionBindingRecord | null {
    return normalizeRow<SessionBindingRecord>(
      this.db.prepare("SELECT * FROM session_bindings WHERE conversation_id = ?").get(conversationId),
    );
  }

  listSessionBindingsByTeam(teamId: string): SessionBindingRecord[] {
    return normalizeRows<SessionBindingRecord>(this.db.prepare(`
      SELECT * FROM session_bindings WHERE team_id = ? ORDER BY updated_at DESC, rowid DESC
    `).all(teamId));
  }

  findLatestBindingByRepo(repoRoot: string): SessionBindingRecord | null {
    return normalizeRow<SessionBindingRecord>(this.db.prepare(`
      SELECT b.* FROM session_bindings b
      JOIN teams t ON t.id = b.team_id
      LEFT JOIN swarms s ON s.id = b.active_swarm_id AND s.team_id = t.id
      WHERE b.repo_root = ? AND (s.id IS NULL OR ${REAL_SWARM})
      ORDER BY (t.status = 'active') DESC, b.last_opened_at DESC, b.rowid DESC LIMIT 1
    `).get(path.resolve(repoRoot)));
  }

  getAppKv<T>(key: string): T | null {
    return readKv(isSharedTalentKvKey(key) ? this.talent : this.db, key) as T | null;
  }

  setAppKv<T>(key: string, value: T): void {
    writeKv(isSharedTalentKvKey(key) ? this.talent : this.db, key, value);
  }

  deleteAppKv(key: string): void {
    (isSharedTalentKvKey(key) ? this.talent : this.db)
      .prepare("DELETE FROM app_kv WHERE key = ?")
      .run(key);
  }

  getRawTeamFlowProfile(): StoredTeamFlowProfile | null {
    return sanitizeStoredTeamFlowProfile(readKv(this.talent, TEAM_FLOW_PROFILE_KV_KEY));
  }

  getTeamFlowProfile(
    fallbackRoster: readonly StaffRosterMember[] = [],
    identities?: Record<string, { enabled?: boolean; base_role?: WorkerRole } | undefined> | null,
  ): TeamFlowProfile | null {
    const raw = this.getRawTeamFlowProfile();
    if (!raw) return null;
    return normalizeTeamFlowProfile(raw, fallbackRoster, identities);
  }

  saveTeamFlowProfile(
    profile: TeamFlowSaveInput | TeamFlowProfile,
    expectedRevision?: number,
    fallbackRoster: readonly StaffRosterMember[] = [],
    identities?: Record<string, { enabled?: boolean; base_role?: WorkerRole } | undefined> | null,
  ): TeamFlowProfile {
    return this.talentTransaction(() => {
      const existingRaw = readKv(this.talent, TEAM_FLOW_PROFILE_KV_KEY);
      const currentRevision =
        existingRaw && typeof existingRaw === "object" && typeof (existingRaw as { revision?: unknown }).revision === "number"
          ? Math.trunc((existingRaw as { revision: number }).revision)
          : 0;
      if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
        throw new TeamFlowRevisionConflictError(expectedRevision, currentRevision);
      }
      const nextStored = mergeTeamFlowOverride(existingRaw, profile, currentRevision + 1, Date.now());
      writeKv(this.talent, TEAM_FLOW_PROFILE_KV_KEY, nextStored);
      return normalizeTeamFlowProfile(nextStored, fallbackRoster, identities);
    });
  }

  resetTeamFlowProfile(
    expectedRevision?: number,
    fallbackRoster: readonly StaffRosterMember[] = [],
    identities?: Record<string, { enabled?: boolean; base_role?: WorkerRole } | undefined> | null,
  ): TeamFlowProfile {
    return this.talentTransaction(() => {
      const existingRaw = readKv(this.talent, TEAM_FLOW_PROFILE_KV_KEY);
      const currentRevision =
        existingRaw && typeof existingRaw === "object" && typeof (existingRaw as { revision?: unknown }).revision === "number"
          ? Math.trunc((existingRaw as { revision: number }).revision)
          : 0;
      if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
        throw new TeamFlowRevisionConflictError(expectedRevision, currentRevision);
      }
      const nextStored: StoredTeamFlowProfile = {
        version: 1,
        revision: currentRevision + 1,
        enabled: false,
        active_mode: "balanced",
        modes: {},
        updated_at: Date.now(),
      };
      writeKv(this.talent, TEAM_FLOW_PROFILE_KV_KEY, nextStored);
      return normalizeTeamFlowProfile(nextStored, fallbackRoster, identities);
    });
  }

  listPreparingStaffScheduleKeys(): string[] {
    return this.db.prepare(`SELECT key FROM app_kv WHERE key GLOB 'staff_schedule:*'
      AND json_extract(value_json, '$.status') = 'preparing'`).all().map((row) => String(row.key));
  }

  listTeamBlackboard(teamId: string, limit = 3): BoardMessage[] {
    return normalizeRows<BoardMessage>(this.db.prepare(`
      SELECT * FROM (
        SELECT m.* FROM board_messages m JOIN swarms s ON s.id = m.swarm_id
        WHERE s.team_id = ? AND m.tag IN ('brief','done','review_pass','review_fail','blocked','stall','merged')
        ORDER BY m.seq DESC LIMIT ?
      ) ORDER BY seq ASC
    `).all(teamId, limit));
  }

  listTeamSummaries(limit = 30, currentConversationId?: string | null): TeamSummary[] {
    const currentTeamId = currentConversationId ? this.getSessionBinding(currentConversationId)?.team_id : null;
    return this.listTeams(limit).map((team) => {
      const waves = this.listTeamSwarms(team.id);
      const stats = Object.values(this.listSwarmBriefSummaries(waves.map((s) => s.id)));
      const sum = (key: Exclude<keyof SwarmBriefSummary, "backends">) =>
        stats.reduce((total, s) => total + s[key], 0);
      return {
        team, waves, wave_count: waves.length,
        worker_count: sum("worker_count"), active_worker_count: sum("active_worker_count"),
        backends: [...new Set(stats.flatMap((s) => s.backends))].sort(),
        known_cost_usd: sum("known_cost_usd"), priced_turns: sum("priced_turns"),
        unpriced_turns: sum("unpriced_turns"), total_tokens: sum("total_tokens"),
        bound_conversations: this.listSessionBindingsByTeam(team.id).length,
        is_bound_to_current: team.id === currentTeamId,
        latest_blackboard: this.listTeamBlackboard(team.id),
      };
    });
  }

  ensureConversationArchive(conversationId: string, now = Date.now()): void {
    const id = conversationId.trim();
    if (!id) return;
    this.db.prepare(`
      INSERT INTO conversation_archives (conversation_id, created_at, updated_at)
      VALUES (?, ?, ?) ON CONFLICT(conversation_id) DO NOTHING
    `).run(id, now, now);
  }

  getConversationArchiveMeta(conversationId: string): {
    conversation_id: string;
    custom_title: string | null;
    host_title: string | null;
    host_summary: string | null;
    host_run_state: string | null;
    host_synced_at: number | null;
    created_at: number;
    updated_at: number;
  } | null {
    return normalizeRow(
      this.db.prepare("SELECT * FROM conversation_archives WHERE conversation_id = ?").get(conversationId),
    );
  }

  upsertConversationMeta(
    conversationId: string,
    patch: {
      custom_title?: string | null;
      host_title?: string | null;
      host_summary?: string | null;
      host_run_state?: string | null;
      host_synced_at?: number | null;
    },
  ): void {
    const id = conversationId.trim();
    if (!id) return;
    const now = Date.now();
    this.ensureConversationArchive(id, now);
    const cur = this.getConversationArchiveMeta(id);
    if (!cur) return;
    const clean = (v: string | null | undefined, fallback: string | null): string | null => {
      if (v === undefined) return fallback;
      if (v === null) return null;
      const trimmed = v.trim();
      return trimmed.length > 0 ? trimmed : null;
    };
    this.db.prepare(`
      UPDATE conversation_archives
      SET custom_title = ?, host_title = ?, host_summary = ?, host_run_state = ?, host_synced_at = ?, updated_at = ?
      WHERE conversation_id = ?
    `).run(
      clean(patch.custom_title, cur.custom_title),
      clean(patch.host_title, cur.host_title),
      clean(patch.host_summary, cur.host_summary),
      clean(patch.host_run_state, cur.host_run_state),
      patch.host_synced_at === undefined ? cur.host_synced_at : patch.host_synced_at,
      now,
      id,
    );
  }

  assignSwarmConversation(swarmId: string, targetConversationId: string | null): SwarmRecord {
    const swarm = this.getSwarm(swarmId);
    if (!swarm) throw new Error(`Swarm '${swarmId}' not found.`);
    const target = targetConversationId?.trim() || null;
    if (target) {
      if (swarm.conversation_id && swarm.conversation_id !== target && swarm.conversation_source !== "manual") {
        throw new Error(`Swarm '${swarmId}' already belongs to conversation '${swarm.conversation_id}'.`);
      }
      this.transaction(() => {
        this.ensureConversationArchive(target);
        this.db.prepare(`
          UPDATE swarms SET conversation_id = ?, conversation_source = 'manual' WHERE id = ?
        `).run(target, swarmId);
      });
    } else {
      if (swarm.conversation_id && swarm.conversation_source !== "manual") {
        throw new Error(`Swarm '${swarmId}' has native conversation ownership and cannot be unassigned.`);
      }
      this.db.prepare(`
        UPDATE swarms SET conversation_id = NULL, conversation_source = NULL WHERE id = ?
      `).run(swarmId);
    }
    return this.getSwarm(swarmId)!;
  }

  listConversationArchives(currentConversationId?: string | null, swarmLimit = 500): ConversationArchivesPayload {
    const swarms = normalizeRows<SwarmRecord>(
      this.db.prepare(`SELECT * FROM swarms ORDER BY updated_at DESC, rowid DESC LIMIT ?`).all(swarmLimit),
    );
    const teams = normalizeRows<TeamRecord>(this.db.prepare(`SELECT * FROM teams`).all());
    const teamMap = new Map(teams.map((t) => [t.id, t]));
    const bindings = normalizeRows<SessionBindingRecord>(
      this.db.prepare(`SELECT * FROM session_bindings ORDER BY updated_at DESC`).all(),
    );
    const bindingMap = new Map(bindings.map((b) => [b.conversation_id, b]));
    const metas = normalizeRows<{
      conversation_id: string;
      custom_title: string | null;
      host_title: string | null;
      host_summary: string | null;
      host_run_state: string | null;
      host_synced_at: number | null;
      created_at: number;
      updated_at: number;
    }>(this.db.prepare(`SELECT * FROM conversation_archives`).all());
    const metaMap = new Map(metas.map((m) => [m.conversation_id, m]));

    const swarmIds = swarms.map((s) => s.id);
    const briefBySwarm = this.listSwarmBriefSummaries(swarmIds);
    const signalBySwarm = new Map<string, Pick<BoardMessage, "seq" | "tag" | "sender" | "created_at">>();
    const turnAtBySwarm = new Map<string, number>();
    const usageRowsBySwarm = new Map<string, UsageRecord[]>();

    if (swarmIds.length > 0) {
      const placeholders = swarmIds.map(() => "?").join(", ");
      const signalRows = normalizeRows<Pick<BoardMessage, "swarm_id" | "seq" | "tag" | "sender" | "created_at">>(
        this.db.prepare(`
          SELECT m.swarm_id, m.seq, m.tag, m.sender, m.created_at
          FROM board_messages m
          JOIN (
            SELECT swarm_id, MAX(seq) AS max_seq
            FROM board_messages
            WHERE swarm_id IN (${placeholders})
              AND tag IN ('brief','done','review_pass','review_fail','blocked','stall','merged')
            GROUP BY swarm_id
          ) latest ON latest.swarm_id = m.swarm_id AND latest.max_seq = m.seq
        `).all(...swarmIds),
      );
      for (const row of signalRows) {
        signalBySwarm.set(row.swarm_id, {
          seq: row.seq,
          tag: row.tag,
          sender: row.sender,
          created_at: row.created_at,
        });
      }

      const turnRows = normalizeRows<{ swarm_id: string; last_turn_at: number | null }>(
        this.db.prepare(`
          SELECT swarm_id, MAX(COALESCE(ended_at, started_at)) AS last_turn_at
          FROM turns
          WHERE swarm_id IN (${placeholders})
          GROUP BY swarm_id
        `).all(...swarmIds),
      );
      for (const row of turnRows) {
        if (typeof row.last_turn_at === "number" && row.last_turn_at > 0) {
          turnAtBySwarm.set(row.swarm_id, row.last_turn_at);
        }
      }

      const usageRows = normalizeRows<UsageRecord>(
        this.db.prepare(`SELECT * FROM usage_ledger WHERE swarm_id IN (${placeholders})`).all(...swarmIds),
      );
      for (const row of usageRows) {
        const list = usageRowsBySwarm.get(row.swarm_id);
        if (list) list.push(row);
        else usageRowsBySwarm.set(row.swarm_id, [row]);
      }
    }

    const toWave = (swarm: SwarmRecord): ConversationWaveSummary => {
      const brief = briefBySwarm[swarm.id] ?? {
        worker_count: 0,
        active_worker_count: 0,
        backends: [],
        known_cost_usd: 0,
        priced_turns: 0,
        unpriced_turns: 0,
        total_tokens: 0,
      };
      const rawUsageRows = usageRowsBySwarm.get(swarm.id) ?? [];
      const usage = aggregateNormalizedUsage(rawUsageRows);
      const team = swarm.team_id ? teamMap.get(swarm.team_id) ?? null : null;
      const latestSignal = signalBySwarm.get(swarm.id) ?? null;
      const lastTurnAt = turnAtBySwarm.get(swarm.id) ?? 0;
      const lastActivityAt = Math.max(swarm.updated_at, lastTurnAt, latestSignal?.created_at ?? 0);
      const backends = [...new Set([...brief.backends, ...usage.by_backend.map((b) => b.backend)])].sort();
      return {
        ...brief,
        backends,
        total_tokens: usage.total_tokens,
        known_cost_usd: usage.known_cost_usd,
        priced_turns: usage.priced_turns,
        unpriced_turns: usage.unpriced_turns,
        swarm,
        team_id: swarm.team_id ?? null,
        team_name: team?.name ?? null,
        team_status: team?.status ?? null,
        is_workflow: swarm.auto_created_by_workflow === 1,
        is_manual_assignment: swarm.conversation_source === "manual",
        latest_signal: latestSignal,
        last_activity_at: lastActivityAt,
        usage,
      };
    };

    const grouped = new Map<string, ConversationWaveSummary[]>();
    const unassigned: ConversationWaveSummary[] = [];
    for (const s of swarms) {
      const wave = toWave(s);
      const cid = s.conversation_id?.trim() || null;
      if (cid) {
        const list = grouped.get(cid);
        if (list) list.push(wave);
        else grouped.set(cid, [wave]);
      } else {
        unassigned.push(wave);
      }
    }

    const allConvIds = new Set<string>([...grouped.keys(), ...bindings.map((b) => b.conversation_id)]);
    const currentId = currentConversationId?.trim() || null;
    const sessions: ConversationArchiveSummary[] = [];

    for (const cid of allConvIds) {
      const waves = (grouped.get(cid) ?? []).sort((a, b) => b.last_activity_at - a.last_activity_at);
      const binding = bindingMap.get(cid) ?? null;
      const meta = metaMap.get(cid) ?? null;
      if (waves.length === 0 && !binding) continue;

      const customTitle = meta?.custom_title?.trim() || null;
      const hostTitle = meta?.host_title?.trim() || meta?.host_summary?.trim() || null;
      const bindingTitle = binding?.window_label?.trim() || null;
      const title = customTitle ?? hostTitle ?? bindingTitle ?? null;
      const titleSource: ConversationArchiveSummary["title_source"] = customTitle
        ? "custom"
        : hostTitle
          ? "host"
          : bindingTitle
            ? "binding"
            : "none";

      const repoSet = new Set<string>();
      const teamIdSet = new Set<string>();
      const backendSet = new Set<BackendId>();
      const sessionUsageRows: UsageRecord[] = [];
      let workerCount = 0;
      let workflowWaveCount = 0;
      let latestSignal: ConversationArchiveSummary["latest_signal"] = null;
      let lastActivityAt = binding?.last_opened_at ?? binding?.updated_at ?? meta?.updated_at ?? 0;
      let updatedAt = binding?.updated_at ?? meta?.updated_at ?? 0;

      for (const w of waves) {
        if (w.swarm.repo_root) repoSet.add(path.resolve(w.swarm.repo_root));
        if (w.team_id) teamIdSet.add(w.team_id);
        for (const b of w.backends) backendSet.add(b);
        const rowsForWave = usageRowsBySwarm.get(w.swarm.id);
        if (rowsForWave) sessionUsageRows.push(...rowsForWave);
        workerCount += w.worker_count;
        if (w.is_workflow) workflowWaveCount += 1;
        if (w.last_activity_at > lastActivityAt) lastActivityAt = w.last_activity_at;
        if (w.swarm.updated_at > updatedAt) updatedAt = w.swarm.updated_at;
        if (w.latest_signal && (!latestSignal || w.latest_signal.seq > latestSignal.seq)) {
          latestSignal = { ...w.latest_signal, swarm_id: w.swarm.id };
        }
      }
      const sessionUsage = aggregateNormalizedUsage(sessionUsageRows);

      if (repoSet.size === 0 && binding?.repo_root) {
        repoSet.add(path.resolve(binding.repo_root));
      }
      if (teamIdSet.size === 0 && binding?.team_id) {
        teamIdSet.add(binding.team_id);
      }

      const repoRoots = [...repoSet];
      const primaryRepo =
        (binding?.repo_root ? path.resolve(binding.repo_root) : null) ??
        waves[0]?.swarm.repo_root ??
        repoRoots[0] ??
        null;

      sessions.push({
        conversation_id: cid,
        title,
        custom_title: customTitle,
        host_title: meta?.host_title ?? null,
        title_source: titleSource,
        is_current: Boolean(currentId && cid === currentId),
        bound_team_id: binding?.team_id ?? waves.find((w) => !w.is_workflow && w.team_id)?.team_id ?? waves[0]?.team_id ?? null,
        bound_swarm_id: binding?.active_swarm_id ?? waves.find((w) => !w.is_workflow)?.swarm.id ?? waves[0]?.swarm.id ?? null,
        repo_roots: repoRoots,
        primary_repo_root: primaryRepo,
        team_ids: [...teamIdSet],
        wave_count: waves.length,
        real_wave_count: waves.length - workflowWaveCount,
        workflow_wave_count: workflowWaveCount,
        worker_count: workerCount,
        backends: [...backendSet].sort(),
        known_cost_usd: sessionUsage.known_cost_usd,
        priced_turns: sessionUsage.priced_turns,
        unpriced_turns: sessionUsage.unpriced_turns,
        total_tokens: sessionUsage.total_tokens,
        latest_signal: latestSignal,
        last_activity_at: lastActivityAt,
        updated_at: updatedAt,
        usage: sessionUsage,
        waves,
      });
    }

    sessions.sort((a, b) => b.last_activity_at - a.last_activity_at);
    unassigned.sort((a, b) => b.last_activity_at - a.last_activity_at);

    return {
      sessions,
      unassigned_waves: unassigned,
      total_sessions: sessions.length,
      total_unassigned: unassigned.length,
    };
  }

  // --- Swarms ---

  createSwarm(input: {
    id?: string;
    title: string;
    repo_root: string;
    base_branch?: string | null;
    policy?: DispatchPolicyLayerConfig | null;
    team_id?: string | null;
    conversation_id?: string | null;
    wave_index?: number;
    auto_created_by_workflow?: boolean | number;
    skip_deliverable_seed?: boolean;
  }): SwarmRecord {
    return this.runAtomic(() => {
      const now = Date.now();
      const id = input.id || `sw-${crypto.randomUUID().slice(0, 8)}`;
      const policyJson = input.policy ? JSON.stringify(input.policy) : null;
      this.db
        .prepare(
          `INSERT INTO swarms (id, title, repo_root, base_branch, status, policy_json, created_at, updated_at,
            team_id, conversation_id, wave_index, auto_created_by_workflow)
           VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.title, input.repo_root, input.base_branch ?? null, policyJson, now, now,
          input.team_id ?? null, input.conversation_id ?? null, input.wave_index ?? 1, input.auto_created_by_workflow ? 1 : 0);

      this.createChannel(id, "main", "Shared coordinator and cross-area channel");
      const swarm = this.getSwarm(id)!;
      if (swarm.team_id && !input.auto_created_by_workflow && !input.skip_deliverable_seed) seedDeliverableTaskDraft(this, swarm);
      return swarm;
    });
  }

  updateSwarmPolicy(swarmId: string, policy: DispatchPolicyLayerConfig | null): void {
    const policyJson = policy ? JSON.stringify(policy) : null;
    this.db
      .prepare(`UPDATE swarms SET policy_json = ?, updated_at = ? WHERE id = ?`)
      .run(policyJson, Date.now(), swarmId);
  }

  getSwarm(id: string): SwarmRecord | null {
    const row = this.db.prepare(`SELECT * FROM swarms WHERE id = ?`).get(id);
    return normalizeRow<SwarmRecord>(row);
  }

  getLatestActiveSwarm(): SwarmRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM swarms ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`,
      )
      .get();
    return normalizeRow<SwarmRecord>(row);
  }

  getLatestRealActiveSwarm(teamId?: string): SwarmRecord | null {
    return normalizeRow<SwarmRecord>(this.db.prepare(`
      SELECT s.* FROM swarms s WHERE ${REAL_SWARM} ${teamId ? "AND s.team_id = ?" : ""}
      ORDER BY (s.status = 'active') DESC, s.updated_at DESC, s.rowid DESC LIMIT 1
    `).get(...(teamId ? [teamId] : [])));
  }

  isRealSwarm(swarmId: string): boolean {
    return normalizeRow(this.db.prepare(`
      SELECT s.id FROM swarms s WHERE s.id = ? AND ${REAL_SWARM}
    `).get(swarmId)) !== null;
  }

  listSwarms(limit = 30): SwarmRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM swarms ORDER BY updated_at DESC LIMIT ?`)
      .all(limit);
    return normalizeRows<SwarmRecord>(rows);
  }

  /**
   * Active swarms only. Same set and ordering as
   * `listSwarms(-1).filter((s) => s.status === "active")`, but backed by
   * `idx_swarms_status_updated` so background reconcile/watchdog scans never
   * page through (or get truncated by) closed history.
   */
  listActiveSwarms(): SwarmRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM swarms WHERE status = 'active' ORDER BY updated_at DESC, rowid ASC`)
      .all();
    return normalizeRows<SwarmRecord>(rows);
  }

  listSwarmBriefSummaries(swarmIds: string[]): Record<string, SwarmBriefSummary> {
    if (!swarmIds.length) return {};
    const ids = [...new Set(swarmIds)];
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db.prepare(`
      WITH selected AS (SELECT id FROM swarms WHERE id IN (${placeholders})),
      members AS (
        SELECT swarm_id, COUNT(*) AS worker_count,
               SUM(CASE WHEN state <> 'killed' THEN 1 ELSE 0 END) AS active_worker_count,
               GROUP_CONCAT(DISTINCT backend ORDER BY backend) AS backends_csv
        FROM workers WHERE swarm_id IN (SELECT id FROM selected) GROUP BY swarm_id
      ), native_seats AS (
        SELECT swarm_id, COUNT(*) AS participants, SUM(state='running') AS running
        FROM native_executions WHERE swarm_id IN (SELECT id FROM selected)
          AND origin<>'main' AND agent_id IS NOT NULL AND agent_id NOT IN ('','__main__') GROUP BY swarm_id
      ), spend AS (
        SELECT swarm_id, SUM(cost_usd) AS known_cost_usd, COUNT(cost_usd) AS priced_turns,
               COUNT(*) - COUNT(cost_usd) AS unpriced_turns, SUM(total_tokens) AS total_tokens
        FROM usage_ledger WHERE swarm_id IN (SELECT id FROM selected) GROUP BY swarm_id
      )
      SELECT id, COALESCE(worker_count, 0) + COALESCE(participants, 0) AS worker_count,
             COALESCE(active_worker_count, 0) + COALESCE(running, 0) AS active_worker_count, backends_csv,
             COALESCE(known_cost_usd, 0) AS known_cost_usd, COALESCE(priced_turns, 0) AS priced_turns,
             COALESCE(unpriced_turns, 0) AS unpriced_turns, COALESCE(total_tokens, 0) AS total_tokens
      FROM selected LEFT JOIN members ON members.swarm_id = id LEFT JOIN native_seats ON native_seats.swarm_id = id
        LEFT JOIN spend ON spend.swarm_id = id
    `).all(...ids);
    return Object.fromEntries(
      normalizeRows<Omit<SwarmBriefSummary, "backends"> & { id: string; backends_csv: string | null }>(rows)
        .map(({ id, backends_csv, ...summary }) => [
          id,
          { ...summary, backends: backends_csv ? backends_csv.split(",") as BackendId[] : [] },
        ]),
    );
  }

  updateSwarmPlan(swarmId: string, plan: SwarmPlan): void {
    this.db
      .prepare(`UPDATE swarms SET plan_json = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(plan), Date.now(), swarmId);
  }

  updateSwarmStatus(swarmId: string, status: "active" | "done" | "archived"): void {
    this.db
      .prepare(`UPDATE swarms SET status = ?, updated_at = ? WHERE id = ?`)
      .run(status, Date.now(), swarmId);
  }

  // --- Channels ---

  createChannel(swarmId: string, name: string, topic?: string | null): ChannelRecord {
    const now = Date.now();
    const normalized = name.toLowerCase().replace(/^#/, "");
    this.db
      .prepare(
        `INSERT OR IGNORE INTO channels (swarm_id, name, topic, archived, created_at)
         VALUES (?, ?, ?, 0, ?)`,
      )
      .run(swarmId, normalized, topic ?? null, now);
    const row = this.db
      .prepare(`SELECT * FROM channels WHERE swarm_id = ? AND name = ?`)
      .get(swarmId, normalized);
    return normalizeRow<ChannelRecord>(row)!;
  }

  listChannels(swarmId: string): ChannelRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM channels WHERE swarm_id = ? ORDER BY id ASC`)
      .all(swarmId);
    return normalizeRows<ChannelRecord>(rows);
  }

  archiveChannel(swarmId: string, name: string): void {
    this.db
      .prepare(`UPDATE channels SET archived = 1 WHERE swarm_id = ? AND name = ?`)
      .run(swarmId, name.toLowerCase().replace(/^#/, ""));
  }

  // --- Workers ---

  addWorker(input: {
    swarm_id: string;
    name: string;
    role: WorkerRole;
    capability: CapabilityTag;
    backend: BackendId;
    model?: string | null;
    effort?: string | null;
    workspace_mode: WorkspaceMode;
    workspace_path: string;
    worktree_branch?: string | null;
    auto_fallback?: boolean;
    review_of?: string | null;
    channels?: string[];
    identity_id?: string | null;
    staff_id?: string | null;
    agy_account_id?: string | null;
    company_id?: string | null;
    parent_node?: string | null;
    policy_source?: PolicyLayer | null;
    resolved_policy_json?: string | null;
  }): WorkerRecord {
    const now = Date.now();
    const id = `wk-${crypto.randomUUID().slice(0, 8)}`;
    const channels = [...new Set(["main", ...(input.channels ?? []).map((c) => c.toLowerCase())])];
    for (const ch of channels) {
      this.createChannel(input.swarm_id, ch);
    }
    this.db
      .prepare(
        `INSERT INTO workers (
          id, swarm_id, name, role, capability, backend, model, effort,
          state, workspace_mode, workspace_path, worktree_branch, session_id,
          needs_handoff, auto_fallback, review_of, channels_json,
          last_read_seq, last_post_seq, identity_id, staff_id, agy_account_id, company_id, parent_node, policy_source, resolved_policy_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?, NULL, 0, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.swarm_id,
        input.name,
        input.role,
        input.capability,
        input.backend,
        input.model ?? null,
        input.effort ?? null,
        input.workspace_mode,
        input.workspace_path,
        input.worktree_branch ?? null,
        input.auto_fallback === false ? 0 : 1,
        input.review_of ?? null,
        JSON.stringify(channels),
        input.identity_id ?? null,
        input.staff_id ?? null,
        input.agy_account_id ?? null,
        input.company_id !== undefined ? input.company_id : agyCompanyIdFromAccount(input.agy_account_id),
        input.parent_node ?? null,
        input.policy_source ?? null,
        input.resolved_policy_json ?? null,
        now,
        now,
      );
    this.touchSwarm(input.swarm_id);
    return this.getWorker(input.swarm_id, input.name)!;
  }

  listStaffPerformance(): StaffPerformance[] {
    return normalizeRows<StaffPerformance>(this.db.prepare(`
      SELECT w.staff_id,
             COUNT(DISTINCT w.id) AS assignments,
             SUM(CASE WHEN t.status = 'completed' THEN 1 ELSE 0 END) AS completed_turns,
             SUM(CASE WHEN t.status = 'failed' THEN 1 ELSE 0 END) AS failed_turns,
             SUM(CASE WHEN t.status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_turns,
             SUM(CASE WHEN t.status = 'running' THEN 1 ELSE 0 END) AS running_turns,
             AVG(CASE WHEN t.status = 'completed' THEN t.duration_ms END) AS average_completed_duration_ms,
             MAX(t.started_at) AS last_turn_at
      FROM workers w
      LEFT JOIN turns t ON t.swarm_id = w.swarm_id AND t.worker_name = w.name
      WHERE w.staff_id IS NOT NULL AND w.staff_id <> ''
      GROUP BY w.staff_id
      ORDER BY w.staff_id
    `).all());
  }

  getWorker(swarmId: string, name: string): WorkerRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM workers WHERE swarm_id = ? AND name = ?`)
      .get(swarmId, name);
    return normalizeRow<WorkerRecord>(row);
  }

  listWorkers(swarmId: string): WorkerRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM workers WHERE swarm_id = ? ORDER BY created_at ASC`)
      .all(swarmId);
    return normalizeRows<WorkerRecord>(rows);
  }

  updateWorker(
    swarmId: string,
    name: string,
    patch: { company_id?: string | null },
  ): void {
    if (patch.company_id === undefined) return;
    this.db
      .prepare(`UPDATE workers SET company_id = ?, updated_at = ? WHERE swarm_id = ? AND name = ?`)
      .run(patch.company_id, Date.now(), swarmId, name);
  }

  updateWorkerState(
    swarmId: string,
    name: string,
    state: WorkerState,
    lastError?: string | null,
    ownerInstanceId?: string | null,
  ): void {
    const owner = state === "working" ? (ownerInstanceId ?? null) : null;
    this.db
      .prepare(
        `UPDATE workers SET state = ?, last_error = ?, owner_instance_id = ?, updated_at = ? WHERE swarm_id = ? AND name = ?`,
      )
      .run(state, lastError ?? null, owner, Date.now(), swarmId, name);
  }

  updateWorkerSession(
    swarmId: string,
    name: string,
    sessionId: string | null,
    needsHandoff: boolean,
    sessionProtocol?: string | null,
  ): void {
    if (sessionProtocol !== undefined) {
      this.db
        .prepare(
          `UPDATE workers SET session_id = ?, needs_handoff = ?, session_protocol = ?, updated_at = ? WHERE swarm_id = ? AND name = ?`,
        )
        .run(sessionId, needsHandoff ? 1 : 0, sessionProtocol, Date.now(), swarmId, name);
      return;
    }
    this.db
      .prepare(
        `UPDATE workers SET session_id = ?, needs_handoff = ?, updated_at = ? WHERE swarm_id = ? AND name = ?`,
      )
      .run(sessionId, needsHandoff ? 1 : 0, Date.now(), swarmId, name);
  }

  updateWorkerBackend(
    swarmId: string,
    name: string,
    backend: BackendId,
    model?: string | null,
    effort?: string | null,
    resolvedPolicyJson?: string | null,
  ): void {
    if (resolvedPolicyJson !== undefined) {
      this.db
        .prepare(
          `UPDATE workers
           SET backend = ?, model = ?, effort = CASE WHEN ? THEN effort ELSE ? END,
               session_id = NULL, needs_handoff = 1, state = 'waiting',
               last_error = NULL, resolved_policy_json = ?, updated_at = ?
           WHERE swarm_id = ? AND name = ?`,
        )
        .run(backend, model ?? null, effort === undefined ? 1 : 0, effort ?? null, resolvedPolicyJson, Date.now(), swarmId, name);
      return;
    }
    this.db
      .prepare(
        `UPDATE workers
         SET backend = ?, model = ?, effort = CASE WHEN ? THEN effort ELSE ? END,
             session_id = NULL, needs_handoff = 1, state = 'waiting',
             last_error = NULL, updated_at = ?
         WHERE swarm_id = ? AND name = ?`,
      )
      .run(backend, model ?? null, effort === undefined ? 1 : 0, effort ?? null, Date.now(), swarmId, name);
  }

  updateWorkerChannels(swarmId: string, name: string, channels: string[]): void {
    const normalized = [...new Set(["main", ...channels.map((c) => c.toLowerCase())])];
    this.db
      .prepare(`UPDATE workers SET channels_json = ?, updated_at = ? WHERE swarm_id = ? AND name = ?`)
      .run(JSON.stringify(normalized), Date.now(), swarmId, name);
  }

  updateWorkerCursors(
    swarmId: string,
    name: string,
    cursors: { last_read_seq?: number; last_post_seq?: number },
  ): void {
    if (cursors.last_read_seq !== undefined) {
      this.db
        .prepare(`UPDATE workers SET last_read_seq = MAX(last_read_seq, ?) WHERE swarm_id = ? AND name = ?`)
        .run(cursors.last_read_seq, swarmId, name);
    }
    if (cursors.last_post_seq !== undefined) {
      this.db
        .prepare(`UPDATE workers SET last_post_seq = MAX(last_post_seq, ?) WHERE swarm_id = ? AND name = ?`)
        .run(cursors.last_post_seq, swarmId, name);
    }
  }

  // --- Board Messages ---

  postBoardMessage(input: {
    swarm_id: string;
    sender: string;
    channel?: string;
    tag?: MessageTag;
    text: string;
    turn_id?: string | null;
    suppress_wake?: boolean;
  }): { message: BoardMessage; signals: ParsedMessageSignals } {
    const now = Date.now();
    const channel = (input.channel || "main").toLowerCase().replace(/^#/, "");
    this.createChannel(input.swarm_id, channel);
    const signals = parseMessageSignals(input.text);

    const res = this.db
      .prepare(
        `INSERT INTO board_messages (
          swarm_id, channel, sender, tag, text, mentions_json, refs_json, turn_id, suppress_wake, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.swarm_id,
        channel,
        input.sender,
        input.tag ?? (signals.tag === "merged" ? "merged" : "update"),
        input.text,
        JSON.stringify(signals.mentions),
        JSON.stringify(signals.refs),
        input.turn_id ?? null,
        input.suppress_wake ? 1 : 0,
        now,
      );

    const seq = Number(res.lastInsertRowid);
    if (input.sender !== "coordinator" && input.sender !== "watchdog") {
      this.updateWorkerCursors(input.swarm_id, input.sender, { last_post_seq: seq });
    }
    this.touchSwarm(input.swarm_id);

    const row = this.db.prepare(`SELECT * FROM board_messages WHERE seq = ?`).get(seq);
    return {
      message: normalizeRow<BoardMessage>(row)!,
      signals,
    };
  }

  postBoardMessageIfStateChanged(
    input: Parameters<PolySwarmDB["postBoardMessage"]>[0],
    stateKey: string,
    state: string,
    expectedFailure?: { worker_id: string; worker_name: string; turn_id: string; trigger_seq: number | null },
  ): { message: BoardMessage; signals: ParsedMessageSignals } | null {
    if (!stateKey.trim() || !state.trim()) throw new Error("A non-empty idempotency key and state are required.");
    return this.runAtomic(() => {
      const swarm = this.getSwarm(input.swarm_id);
      if (!swarm || swarm.status !== "active" || swarm.closing_state === "closing" || swarm.closing_state === "closed") {
        return null;
      }
      if (expectedFailure) {
        const worker = this.getWorker(input.swarm_id, expectedFailure.worker_name);
        if (!worker || worker.id !== expectedFailure.worker_id || worker.state !== "error") return null;
        const seat = this.getSeatLifecycle(worker.id);
        if (seat && seat.seat_state !== "active") return null;
        const latest = this.getLatestWorkerTurn(input.swarm_id, worker.name);
        if (!latest || latest.id !== expectedFailure.turn_id || latest.status !== "failed" ||
            (latest.error_kind !== "quota_exhausted" && latest.error_kind !== "auth_error")) return null;
        if (this.getPendingDispatch(input.swarm_id, worker.name)) return null;
        if (latest.trigger_seq != null) {
          const laterBriefs = normalizeRows<{ text: string }>(this.db.prepare(`
            SELECT text FROM board_messages
            WHERE swarm_id = ? AND sender = 'coordinator' AND tag = 'brief' AND suppress_wake = 0 AND seq > ?
            ORDER BY seq ASC
          `).all(input.swarm_id, latest.trigger_seq));
          if (laterBriefs.some((message) => {
            const signals = parseMessageSignals(message.text);
            return signals.hasAll || signals.mentions.includes(worker.name.toLowerCase());
          })) return null;
        }
      }
      if (this.getAppKv<string>(stateKey) === state) return null;
      const posted = this.postBoardMessage(input);
      this.setAppKv(stateKey, state);
      return posted;
    });
  }

  enqueuePendingDispatch(swarmId: string, workerName: string, triggerSeq: number, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO pending_dispatches (
           swarm_id, worker_name, trigger_seq, status, owner_instance_id, claimed_at, created_at, updated_at
         ) VALUES (?, ?, ?, 'pending', NULL, NULL, ?, ?)
         ON CONFLICT(swarm_id, worker_name) DO UPDATE SET
           trigger_seq = MAX(pending_dispatches.trigger_seq, excluded.trigger_seq),
           status = 'pending',
           owner_instance_id = NULL,
           claimed_at = NULL,
           updated_at = excluded.updated_at`,
      )
      .run(swarmId, workerName, triggerSeq, now, now);
  }

  postBoardMessageWithWakes(
    input: Parameters<PolySwarmDB["postBoardMessage"]>[0],
    wakeWorkerNames: string[],
    reviewRevisions?: ReadonlyMap<string, string>,
  ): { message: BoardMessage; signals: ParsedMessageSignals; woken: string[] } {
    const uniqueTargets = [...new Set(wakeWorkerNames.map((w) => w.trim()).filter(Boolean))];
    return this.transaction(() => {
      const posted = this.postBoardMessage(input);
      const woken: string[] = [];
      if (!input.suppress_wake && uniqueTargets.length > 0) {
        const now = Date.now();
        for (const workerName of uniqueTargets) {
          const revision = reviewRevisions?.get(workerName);
          if (revision) {
            const key = `scheduled_review:${input.swarm_id}:${workerName}`;
            if (this.getAppKv<string>(key) === revision) continue;
            this.setAppKv(key, revision);
          }
          this.enqueuePendingDispatch(input.swarm_id, workerName, posted.message.seq, now);
          woken.push(workerName);
        }
      }
      return { ...posted, woken };
    });
  }

  claimPendingDispatch(swarmId: string, workerName: string, instanceId: string): PendingDispatchRecord | null {
    return this.runAtomic(() => {
      const existing = normalizeRow<PendingDispatchRecord>(
        this.db
          .prepare(
            `SELECT * FROM pending_dispatches
             WHERE swarm_id = ? AND worker_name = ? AND status = 'pending'`,
          )
          .get(swarmId, workerName),
      );
      if (!existing) return null;
      const now = Date.now();
      this.db
        .prepare(
          `UPDATE pending_dispatches
           SET status = 'claimed', owner_instance_id = ?, claimed_at = ?, updated_at = ?
           WHERE swarm_id = ? AND worker_name = ?`,
        )
        .run(instanceId, now, now, swarmId, workerName);
      return normalizeRow<PendingDispatchRecord>(
        this.db
          .prepare(`SELECT * FROM pending_dispatches WHERE swarm_id = ? AND worker_name = ?`)
          .get(swarmId, workerName),
      );
    });
  }

  completePendingDispatch(
    swarmId: string,
    workerName: string,
    claimedTriggerSeq: number,
    expectedOwnerInstanceId?: string,
  ): number {
    if (expectedOwnerInstanceId !== undefined) {
      const info = this.db
        .prepare(
          `DELETE FROM pending_dispatches
           WHERE swarm_id = ? AND worker_name = ? AND trigger_seq <= ?
             AND status = 'claimed' AND owner_instance_id = ?`,
        )
        .run(swarmId, workerName, claimedTriggerSeq, expectedOwnerInstanceId);
      return Number(info.changes ?? 0);
    }
    const info = this.db
      .prepare(
        `DELETE FROM pending_dispatches
         WHERE swarm_id = ? AND worker_name = ? AND trigger_seq <= ?`,
      )
      .run(swarmId, workerName, claimedTriggerSeq);
    return Number(info.changes ?? 0);
  }

  clearPendingDispatch(swarmId: string, workerName?: string): void {
    if (workerName) {
      this.db
        .prepare(`DELETE FROM pending_dispatches WHERE swarm_id = ? AND worker_name = ?`)
        .run(swarmId, workerName);
    } else {
      this.db.prepare(`DELETE FROM pending_dispatches WHERE swarm_id = ?`).run(swarmId);
    }
  }

  clearUncertainPendingDispatch(swarmId: string, workerName: string, expectedTriggerSeq: number): number {
    const info = this.db
      .prepare(`DELETE FROM pending_dispatches WHERE swarm_id = ? AND worker_name = ? AND trigger_seq = ?`)
      .run(swarmId, workerName, expectedTriggerSeq);
    return Number(info.changes ?? 0);
  }

  getPendingDispatch(swarmId: string, workerName: string): PendingDispatchRecord | null {
    return normalizeRow<PendingDispatchRecord>(
      this.db
        .prepare(`SELECT * FROM pending_dispatches WHERE swarm_id = ? AND worker_name = ?`)
        .get(swarmId, workerName),
    );
  }

  listPendingDispatches(status?: PendingDispatchStatus, swarmId?: string): PendingDispatchRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    if (swarmId) {
      clauses.push("swarm_id = ?");
      params.push(swarmId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return normalizeRows<PendingDispatchRecord>(
      this.db.prepare(`SELECT * FROM pending_dispatches ${where} ORDER BY updated_at ASC`).all(...params),
    );
  }

  readBoardMessages(input: {
    swarm_id: string;
    since?: number;
    channel?: string;
    limit?: number;
  }): BoardMessage[] {
    const since = input.since ?? 0;
    const limit = input.limit ?? 100;
    if (input.channel && input.channel !== "*") {
      const ch = input.channel.toLowerCase().replace(/^#/, "");
      const rows = this.db
        .prepare(
          `SELECT * FROM board_messages
           WHERE swarm_id = ? AND seq > ? AND channel = ?
           ORDER BY seq ASC LIMIT ?`,
        )
        .all(input.swarm_id, since, ch, limit);
      return normalizeRows<BoardMessage>(rows);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM board_messages
         WHERE swarm_id = ? AND seq > ?
         ORDER BY seq ASC LIMIT ?`,
      )
      .all(input.swarm_id, since, limit);
    return normalizeRows<BoardMessage>(rows);
  }

  getBoardMessage(swarmId: string, seq: number): BoardMessage | null {
    return normalizeRow<BoardMessage>(
      this.db
        .prepare(`SELECT * FROM board_messages WHERE swarm_id = ? AND seq = ?`)
        .get(swarmId, seq),
    );
  }

  getInitialWorkerBrief(swarmId: string, name: string): BoardMessage | null {
    const row = this.db.prepare(
      `SELECT m.* FROM dispatch_edges e JOIN board_messages m ON m.swarm_id=e.swarm_id AND m.seq=e.seq
       WHERE e.swarm_id=? AND e.from_node='coordinator' AND e.to_node=? AND e.kind='dispatch'
       AND m.sender='coordinator' AND m.tag='brief' ORDER BY e.seq LIMIT 1`,
    ).get(swarmId, name);
    return normalizeRow<BoardMessage>(row);
  }

  listBlackboardMessages(swarmId: string, limit = 30): BoardMessage[] {
    const rows = this.db.prepare(`
      SELECT * FROM (
        SELECT * FROM board_messages WHERE swarm_id = ?
          AND tag IN ('brief','done','review_pass','review_fail','blocked','stall','merged')
        ORDER BY seq DESC LIMIT ?
      ) ORDER BY seq ASC
    `).all(swarmId, limit);
    return normalizeRows<BoardMessage>(rows);
  }

  listBoardMessagesByFilter(
    swarmId: string,
    options: {
      sender?: string;
      tags?: MessageTag[];
      sinceSeq?: number;
      beforeSeq?: number;
    },
  ): BoardMessage[] {
    const clauses = ["swarm_id = ?"];
    const params: Array<string | number> = [swarmId];
    if (options.sender !== undefined) {
      clauses.push("sender = ?");
      params.push(options.sender);
    }
    if (options.tags && options.tags.length > 0) {
      clauses.push(`tag IN (${options.tags.map(() => "?").join(",")})`);
      params.push(...options.tags);
    }
    if (options.sinceSeq !== undefined) {
      clauses.push("seq > ?");
      params.push(options.sinceSeq);
    }
    if (options.beforeSeq !== undefined) {
      clauses.push("seq < ?");
      params.push(options.beforeSeq);
    }
    const rows = this.db
      .prepare(`SELECT * FROM board_messages WHERE ${clauses.join(" AND ")} ORDER BY seq ASC`)
      .all(...params);
    return normalizeRows<BoardMessage>(rows);
  }

  listLatestDeliverableReviews(swarmId: string): Array<BoardMessage & { review_of: string }> {
    const rows = this.db.prepare(`
      WITH latest AS (
        SELECT w.review_of, MAX(m.seq) AS seq
        FROM workers w JOIN board_messages m ON m.swarm_id = w.swarm_id AND m.sender = w.name
        WHERE w.swarm_id = ? AND w.review_of IS NOT NULL AND m.tag IN ('review_pass','review_fail')
          AND NOT EXISTS (
            SELECT 1 FROM worker_delivery_reviews r
            WHERE r.swarm_id = m.swarm_id AND r.board_seq = m.seq AND r.applied_to_state = 0
          )
        GROUP BY w.review_of
      )
      SELECT m.*, latest.review_of FROM latest JOIN board_messages m ON m.seq = latest.seq
    `).all(swarmId);
    return normalizeRows<BoardMessage & { review_of: string }>(rows);
  }

  readBoardTail(swarmId: string, limit = 60, channel?: string): BoardMessage[] {
    if (channel && channel !== "*") {
      const ch = channel.toLowerCase().replace(/^#/, "");
      const rows = this.db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM board_messages WHERE swarm_id = ? AND channel = ? ORDER BY seq DESC LIMIT ?
           ) ORDER BY seq ASC`,
        )
        .all(swarmId, ch, limit);
      return normalizeRows<BoardMessage>(rows);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM board_messages WHERE swarm_id = ? ORDER BY seq DESC LIMIT ?
         ) ORDER BY seq ASC`,
      )
      .all(swarmId, limit);
    return normalizeRows<BoardMessage>(rows);
  }

  getMessagesBySeqs(swarmId: string, seqs: number[]): BoardMessage[] {
    if (seqs.length === 0) return [];
    const placeholders = seqs.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT * FROM board_messages WHERE swarm_id = ? AND seq IN (${placeholders}) ORDER BY seq ASC`,
      )
      .all(swarmId, ...seqs);
    return normalizeRows<BoardMessage>(rows);
  }

  getLatestBoardSeq(swarmId: string): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM board_messages WHERE swarm_id = ?`)
      .get(swarmId) as { max_seq: number } | undefined;
    return Number(row?.max_seq ?? 0);
  }

  // --- Turns & Events ---

  createTurn(input: {
    id?: string;
    swarm_id: string;
    worker_name: string;
    backend: BackendId;
    model?: string | null;
    effort?: string | null;
    mode: "readonly" | "write";
    trigger_seq?: number | null;
    assignment_id?: string | null;
    prompt_preview: string;
    session_id_used?: string | null;
    owner_instance_id?: string | null;
    protocol?: "headless_cli" | "app_server" | "acp";
    company_id?: string | null;
  }): TurnRecord {
    const now = Date.now();
    const id = input.id || `turn-${crypto.randomUUID().slice(0, 10)}`;
    const worker = this.getWorker(input.swarm_id, input.worker_name);
    const companyId = input.company_id !== undefined
      ? input.company_id
      : (worker?.company_id ?? null);
    this.db
      .prepare(
        `INSERT INTO turns (
          id, swarm_id, worker_name, backend, model, effort, mode, protocol, trigger_seq, assignment_id,
          prompt_preview, status, error_kind, session_id_used, owner_instance_id, company_id, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', 'none', ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.swarm_id,
        input.worker_name,
        input.backend,
        input.model ?? null,
        input.effort ?? null,
        input.mode,
        input.protocol ?? "headless_cli",
        input.trigger_seq ?? null,
        input.assignment_id ?? null,
        input.prompt_preview.slice(0, 4000),
        input.session_id_used ?? null,
        input.owner_instance_id ?? null,
        companyId,
        now,
      );
    return this.getTurn(id)!;
  }

  insertToolApproval(record: ToolApprovalRecord): ToolApprovalRecord {
    this.db
      .prepare(
        `INSERT INTO tool_approvals (
          id, swarm_id, worker_name, turn_id, owner_instance_id, backend, protocol,
          connection_id, rpc_id_json, session_id, vendor_turn_id, tool_call_id, mode,
          action_kind, title, preview, action_fingerprint, options_json, status, decision,
          decision_source, reason_code, selected_option_id, created_at, expires_at,
          resolved_at, delivery_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.swarm_id,
        record.worker_name,
        record.turn_id,
        record.owner_instance_id,
        record.backend,
        record.protocol,
        record.connection_id,
        record.rpc_id_json,
        record.session_id,
        record.vendor_turn_id,
        record.tool_call_id,
        record.mode,
        record.action_kind,
        record.title,
        record.preview,
        record.action_fingerprint,
        record.options_json,
        record.status,
        record.decision,
        record.decision_source,
        record.reason_code,
        record.selected_option_id,
        record.created_at,
        record.expires_at,
        record.resolved_at,
        record.delivery_status,
      );
    return this.getToolApproval(record.id)!;
  }

  insertToolApprovalIfTurnRunning(record: ToolApprovalRecord): boolean {
    const res = this.db
      .prepare(
        `INSERT INTO tool_approvals (
          id, swarm_id, worker_name, turn_id, owner_instance_id, backend, protocol,
          connection_id, rpc_id_json, session_id, vendor_turn_id, tool_call_id, mode,
          action_kind, title, preview, action_fingerprint, options_json, status, decision,
          decision_source, reason_code, selected_option_id, created_at, expires_at,
          resolved_at, delivery_status
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM turns WHERE id = ? AND status = 'running')`,
      )
      .run(
        record.id,
        record.swarm_id,
        record.worker_name,
        record.turn_id,
        record.owner_instance_id,
        record.backend,
        record.protocol,
        record.connection_id,
        record.rpc_id_json,
        record.session_id,
        record.vendor_turn_id,
        record.tool_call_id,
        record.mode,
        record.action_kind,
        record.title,
        record.preview,
        record.action_fingerprint,
        record.options_json,
        record.status,
        record.decision,
        record.decision_source,
        record.reason_code,
        record.selected_option_id,
        record.created_at,
        record.expires_at,
        record.resolved_at,
        record.delivery_status,
        record.turn_id,
      );
    return Number(res.changes ?? 0) === 1;
  }

  getToolApproval(id: string): ToolApprovalRecord | null {
    const row = this.db.prepare(`SELECT * FROM tool_approvals WHERE id = ?`).get(id);
    return normalizeRow<ToolApprovalRecord>(row);
  }

  resolveToolApprovalAtomic(patch: {
    id: string;
    status: "resolved";
    decision: ToolApprovalRecord["decision"];
    decision_source: ToolApprovalRecord["decision_source"];
    reason_code: ToolApprovalRecord["reason_code"];
    selected_option_id: string | null;
    resolved_at: number;
  }): boolean {
    const res = this.db
      .prepare(
        `UPDATE tool_approvals
         SET status = 'resolved', decision = ?, decision_source = ?, reason_code = ?,
             selected_option_id = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending'
           AND (
             ? <> 'allow_once'
             OR EXISTS (
               SELECT 1 FROM turns
               WHERE turns.id = tool_approvals.turn_id AND turns.status = 'running'
             )
           )`,
      )
      .run(
        patch.decision,
        patch.decision_source,
        patch.reason_code,
        patch.selected_option_id,
        patch.resolved_at,
        patch.id,
        patch.decision,
      );
    return Number(res.changes ?? 0) === 1;
  }

  updateToolApprovalDelivery(id: string, deliveryStatus: ToolApprovalRecord["delivery_status"]): boolean {
    const res = this.db
      .prepare(`UPDATE tool_approvals SET delivery_status = ? WHERE id = ?`)
      .run(deliveryStatus, id);
    return Number(res.changes ?? 0) === 1;
  }

  listSwarmApprovals(
    swarmId: string,
    options?: { status?: "pending" | "resolved"; turnId?: string; limit?: number },
  ): ToolApprovalRecord[] {
    const status = options?.status ?? null;
    const turnId = options?.turnId ?? null;
    const limit = options?.limit ?? 200;
    const rows = this.db
      .prepare(
        `SELECT * FROM tool_approvals
         WHERE swarm_id = ?
           AND (? IS NULL OR status = ?)
           AND (? IS NULL OR turn_id = ?)
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
      .all(swarmId, status, status, turnId, turnId, limit);
    return normalizeRows<ToolApprovalRecord>(rows);
  }

  listTurnApprovals(turnId: string): ToolApprovalRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM tool_approvals WHERE turn_id = ? ORDER BY created_at ASC, id ASC`)
      .all(turnId);
    return normalizeRows<ToolApprovalRecord>(rows);
  }

  settleOrphanedApprovalsOnRecovery(liveInstanceIds: Set<string>, now: number): number {
    const ids = [...liveInstanceIds].filter((id) => id.length > 0);
    const params: Array<string | number> = [now];
    let ownerClause = "owner_instance_id IS NULL OR owner_instance_id IS NOT NULL";
    if (ids.length > 0) {
      ownerClause = `owner_instance_id IS NULL OR owner_instance_id NOT IN (${ids.map(() => "?").join(",")})`;
      params.push(...ids);
    }
    const res = this.db
      .prepare(
        `UPDATE tool_approvals
         SET status = 'resolved', decision = 'cancelled', decision_source = 'system',
             reason_code = 'owner_lost', resolved_at = ?
         WHERE status = 'pending' AND (${ownerClause})`,
      )
      .run(...params);
    return Number(res.changes ?? 0);
  }

  getTurn(turnId: string): TurnRecord | null {
    const row = this.db.prepare(`SELECT * FROM turns WHERE id = ?`).get(turnId);
    return normalizeRow<TurnRecord>(row);
  }

  completeTurn(
    turnId: string,
    patch: {
      status: "completed" | "failed" | "cancelled";
      error_kind: ErrorKind;
      error_message?: string | null;
      output_text?: string | null;
      structured_json?: string | null;
      session_id_returned?: string | null;
      actual_model?: string | null;
      duration_ms: number;
      tool_calls_count: number;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE turns
         SET status = ?, error_kind = ?, error_message = ?, output_text = ?,
             structured_json = ?, session_id_returned = ?, actual_model = COALESCE(?, actual_model),
             duration_ms = ?, tool_calls_count = ?, ended_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status,
        patch.error_kind,
        patch.error_message ?? null,
        patch.output_text ?? null,
        patch.structured_json ?? null,
        patch.session_id_returned ?? null,
        patch.actual_model ?? null,
        patch.duration_ms,
        patch.tool_calls_count,
        Date.now(),
        turnId,
      );
  }

  listWorkerWriteBackends(swarmId: string, workerName: string): Array<Pick<TurnRecord, "backend" | "model" | "actual_model">> {
    return normalizeRows<Pick<TurnRecord, "backend" | "model" | "actual_model">>(this.db.prepare(
      "SELECT DISTINCT backend, model, actual_model FROM turns WHERE swarm_id = ? AND worker_name = ? AND mode = 'write'",
    ).all(swarmId, workerName));
  }

  listWorkerTurns(swarmId: string, workerName: string, limit = 25): TurnRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM turns WHERE swarm_id = ? AND worker_name = ? ORDER BY started_at DESC LIMIT ?`,
      )
      .all(swarmId, workerName, limit);
    return normalizeRows<TurnRecord>(rows);
  }

  /** Bounded, project-local terminal observations for the exact requested execution profile. */
  listRoutingObservations(input: { repoRoot: string; capability: CapabilityTag; mode: "readonly" | "write";
    backend: BackendId; model: string; effort: string | null; since: number; now: number }): Array<Pick<TurnRecord, "swarm_id" | "worker_name" | "status">> {
    return normalizeRows<Pick<TurnRecord, "swarm_id" | "worker_name" | "status">>(this.db.prepare(`
      SELECT t.swarm_id, t.worker_name, t.status
      FROM turns t JOIN workers w ON w.swarm_id = t.swarm_id AND w.name = t.worker_name
      JOIN swarms s ON s.id = t.swarm_id
      WHERE s.repo_root = ? AND w.capability = ? AND t.mode = ?
        AND t.backend = ? AND t.model = ? AND t.effort IS ?
        AND t.status IN ('completed', 'failed') AND t.ended_at >= ? AND t.ended_at <= ?
      ORDER BY t.ended_at DESC, t.id DESC LIMIT 30
    `).all(path.resolve(input.repoRoot), input.capability, input.mode, input.backend, input.model,
      input.effort, input.since, input.now));
  }

  getLatestWorkerTurn(swarmId: string, workerName: string): TurnRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM turns WHERE swarm_id = ? AND worker_name = ? ORDER BY started_at DESC LIMIT 1`,
      )
      .get(swarmId, workerName);
    return normalizeRow<TurnRecord>(row);
  }

  hasStartedWorkerTriggerTurn(swarmId: string, workerName: string, triggerSeq: number): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS found FROM turns
         WHERE swarm_id = ? AND worker_name = ? AND trigger_seq = ?
         LIMIT 1`,
      )
      .get(swarmId, workerName, triggerSeq);
    return Boolean(row);
  }

  insertEvent(input: {
    turn_id: string;
    swarm_id: string;
    worker_name: string;
    seq_in_turn: number;
    kind: EventKind;
    title?: string | null;
    content: string;
    meta?: Record<string, unknown> | null;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO worker_events (
          turn_id, swarm_id, worker_name, seq_in_turn, kind, title, content, meta_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.turn_id,
        input.swarm_id,
        input.worker_name,
        input.seq_in_turn,
        input.kind,
        input.title ?? null,
        input.content,
        input.meta ? JSON.stringify(input.meta) : null,
        Date.now(),
      );
    return Number(res.lastInsertRowid);
  }

  listTurnEvents(turnId: string, afterEventId = 0, limit = 300): WorkerEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM worker_events
         WHERE turn_id = ? AND id > ?
         ORDER BY id ASC LIMIT ?`,
      )
      .all(turnId, afterEventId, limit);
    return normalizeRows<WorkerEvent>(rows);
  }

  getLatestWorkerEvent(swarmId: string, workerName: string): WorkerEvent | null {
    const row = this.db
      .prepare(
        `SELECT * FROM worker_events WHERE swarm_id = ? AND worker_name = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(swarmId, workerName);
    return normalizeRow<WorkerEvent>(row);
  }

  // --- Usage Ledger ---

  insertUsage(input: {
    turn_id: string;
    swarm_id: string;
    worker_name: string;
    backend: BackendId;
    model?: string | null;
    accuracy: UsageAccuracy;
    input_tokens: number;
    output_tokens: number;
    reasoning_tokens?: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
    total_tokens?: number;
    cost_usd?: number | null;
    provider_credits?: number | null;
    provider_credits_scope?: ProviderCreditsScope | null;
    provider_credits_status?: ProviderCreditsStatus | null;
    duration_ms: number;
    tool_calls_count: number;
    company_id?: string | null;
  }): void {
    const reasoning = input.reasoning_tokens ?? 0;
    const cacheRead = input.cache_read_tokens ?? 0;
    const cacheWrite = input.cache_write_tokens ?? 0;
    const sourceTotalTokens =
      input.total_tokens !== undefined && input.total_tokens !== null && Number.isFinite(input.total_tokens)
        ? Math.max(0, input.total_tokens)
        : null;
    const normalized = normalizeUsageRow({
      backend: input.backend,
      input_tokens: input.input_tokens,
      output_tokens: input.output_tokens,
      reasoning_tokens: reasoning,
      cache_read_tokens: cacheRead,
      cache_write_tokens: cacheWrite,
      total_tokens: sourceTotalTokens,
    });
    const total = normalized.effective_total_tokens;
    const breakdownAvailable = normalized.breakdown_available ? 1 : 0;
    const accountingMode: UsageAccountingMode = normalized.breakdown_available ? "direct" : "total_only";
    const credits = normalizeProviderCredits(input);
    const companyId = input.company_id !== undefined
      ? input.company_id
      : (this.getTurn(input.turn_id)?.company_id ?? null);
    this.db
      .prepare(
        `INSERT INTO usage_ledger (
          turn_id, swarm_id, worker_name, backend, model, accuracy,
          input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens,
          total_tokens, source_total_tokens, breakdown_available, accounting_mode,
          cost_usd, provider_credits, provider_credits_scope, provider_credits_status,
          duration_ms, tool_calls_count, company_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.turn_id,
        input.swarm_id,
        input.worker_name,
        input.backend,
        input.model ?? null,
        input.accuracy,
        input.input_tokens,
        input.output_tokens,
        reasoning,
        cacheRead,
        cacheWrite,
        total,
        sourceTotalTokens,
        breakdownAvailable,
        accountingMode,
        input.cost_usd ?? null,
        credits.provider_credits,
        credits.provider_credits_scope,
        credits.provider_credits_status,
        input.duration_ms,
        input.tool_calls_count,
        companyId,
        Date.now(),
      );
  }

  private backfillScopeBaselinesIfNeeded(): void {
    const scopes = normalizeRows<{
      swarm_id: string;
      worker_name: string;
      backend: BackendId;
      protocol: string;
      company_id: string;
      session_id: string;
    }>(
      this.db
        .prepare(
          `SELECT DISTINCT swarm_id, worker_name, backend, protocol, company_id, session_id
           FROM usage_snapshots s
           WHERE s.is_baseline = 1
             AND s.session_id <> ''
             AND NOT EXISTS (
               SELECT 1 FROM usage_scope_baselines b
               WHERE b.swarm_id = s.swarm_id
                 AND b.worker_name = s.worker_name
                 AND b.backend = s.backend
                 AND b.protocol = s.protocol
                 AND b.company_id = s.company_id
                 AND b.session_id = s.session_id
             )`,
        )
        .all(),
    );
    if (scopes.length === 0) return;

    const upsert = this.db.prepare(
      `INSERT INTO usage_scope_baselines (
        swarm_id, worker_name, backend, protocol, company_id, session_id,
        last_turn_id, input_tokens, output_tokens, reasoning_tokens,
        cache_read_tokens, cache_write_tokens, total_tokens, cost_usd,
        baseline_reason, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(swarm_id, worker_name, backend, protocol, company_id, session_id) DO NOTHING`,
    );

    for (const scope of scopes) {
      const merged = this.scanSnapshotHistoryBaseline(scope);
      if (!merged) continue;
      upsert.run(
        scope.swarm_id,
        scope.worker_name,
        scope.backend,
        scope.protocol,
        scope.company_id,
        scope.session_id,
        merged.lastTurnId,
        merged.vector.input_tokens,
        merged.vector.output_tokens,
        merged.vector.reasoning_tokens,
        merged.vector.cache_read_tokens,
        merged.vector.cache_write_tokens,
        merged.vector.total_tokens,
        merged.vector.cost_usd,
        merged.baselineReason,
        merged.updatedAt,
      );
    }
  }

  private scanSnapshotHistoryBaseline(scope: {
    swarm_id: string;
    worker_name: string;
    backend: BackendId;
    protocol: string;
    company_id: string;
    session_id: string;
  }): {
    vector: CumulativeVector;
    lastTurnId: string;
    baselineReason: SnapshotBaselineReason | null;
    updatedAt: number;
  } | null {
    const stmt = this.db.prepare(
      `SELECT * FROM usage_snapshots
       WHERE swarm_id = ?
         AND worker_name = ?
         AND backend = ?
         AND protocol = ?
         AND company_id = ?
         AND session_id = ?
         AND is_baseline = 1
       ORDER BY id DESC`,
    );
    const vec: CumulativeVector = {
      input_tokens: null,
      output_tokens: null,
      reasoning_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      total_tokens: null,
      cost_usd: null,
    };
    let latest: UsageSnapshotRecord | null = null;
    for (const rawRow of stmt.iterate(
      scope.swarm_id,
      scope.worker_name,
      scope.backend,
      scope.protocol,
      scope.company_id,
      scope.session_id,
    )) {
      const row = normalizeRow<UsageSnapshotRecord>(rawRow);
      if (!row) continue;
      if (!latest) latest = row;
      if (vec.input_tokens === null && row.input_tokens !== null) vec.input_tokens = Number(row.input_tokens);
      if (vec.output_tokens === null && row.output_tokens !== null) vec.output_tokens = Number(row.output_tokens);
      if (vec.reasoning_tokens === null && row.reasoning_tokens !== null) vec.reasoning_tokens = Number(row.reasoning_tokens);
      if (vec.cache_read_tokens === null && row.cache_read_tokens !== null) vec.cache_read_tokens = Number(row.cache_read_tokens);
      if (vec.cache_write_tokens === null && row.cache_write_tokens !== null) vec.cache_write_tokens = Number(row.cache_write_tokens);
      if (vec.total_tokens === null && row.total_tokens !== null) vec.total_tokens = Number(row.total_tokens);
      if (vec.cost_usd === null && row.cost_usd !== null) vec.cost_usd = Number(row.cost_usd);
      // A total-only snapshot that advanced total_tokens invalidated earlier components
      // so fallback scans must stop here just like counter_reset.
      const isTotalOnlyAdvancingBarrier =
        row.input_tokens === null &&
        row.output_tokens === null &&
        row.reasoning_tokens === null &&
        row.cache_read_tokens === null &&
        row.cache_write_tokens === null &&
        row.total_tokens !== null &&
        Number(row.delta_total_tokens ?? 0) > 0;
      if (
        (row.baseline_reason === "new_session_or_no_baseline" || row.baseline_reason === "counter_reset") ||
        isTotalOnlyAdvancingBarrier ||
        (vec.input_tokens !== null &&
          vec.output_tokens !== null &&
          vec.reasoning_tokens !== null &&
          vec.cache_read_tokens !== null &&
          vec.cache_write_tokens !== null &&
          vec.total_tokens !== null &&
          vec.cost_usd !== null)
      ) {
        break;
      }
    }
    if (!latest) return null;
    return {
      vector: vec,
      lastTurnId: latest.turn_id,
      baselineReason: latest.baseline_reason,
      updatedAt: Number(latest.created_at),
    };
  }

  private loadScopeBaseline(scope: {
    swarm_id: string;
    worker_name: string;
    backend: BackendId;
    protocol: string;
    company_id: string;
    session_id: string;
  }): CumulativeVector | null {
    const persisted = normalizeRow<{
      input_tokens: number | null;
      output_tokens: number | null;
      reasoning_tokens: number | null;
      cache_read_tokens: number | null;
      cache_write_tokens: number | null;
      total_tokens: number | null;
      cost_usd: number | null;
    }>(
      this.db
        .prepare(
          `SELECT input_tokens, output_tokens, reasoning_tokens,
                  cache_read_tokens, cache_write_tokens, total_tokens, cost_usd
           FROM usage_scope_baselines
           WHERE swarm_id = ?
             AND worker_name = ?
             AND backend = ?
             AND protocol = ?
             AND company_id = ?
             AND session_id = ?`,
        )
        .get(
          scope.swarm_id,
          scope.worker_name,
          scope.backend,
          scope.protocol,
          scope.company_id,
          scope.session_id,
        ),
    );
    if (persisted) {
      return {
        input_tokens: persisted.input_tokens !== null ? Number(persisted.input_tokens) : null,
        output_tokens: persisted.output_tokens !== null ? Number(persisted.output_tokens) : null,
        reasoning_tokens: persisted.reasoning_tokens !== null ? Number(persisted.reasoning_tokens) : null,
        cache_read_tokens: persisted.cache_read_tokens !== null ? Number(persisted.cache_read_tokens) : null,
        cache_write_tokens: persisted.cache_write_tokens !== null ? Number(persisted.cache_write_tokens) : null,
        total_tokens: persisted.total_tokens !== null ? Number(persisted.total_tokens) : null,
        cost_usd: persisted.cost_usd !== null ? Number(persisted.cost_usd) : null,
      };
    }

    return this.scanSnapshotHistoryBaseline(scope)?.vector ?? null;
  }

  /**
   * Atomically settles turn accounting inside one SQLite transaction:
   * - Idempotent on `turn_id`
   * - Vector-differences credible Codex `headless_cli` `thread_cumulative` snapshots
   * - Writes `usage_snapshots`, `usage_ledger`, turn completion state, and final `usage` event
   */
  finalizeTurnAccounting(input: FinalizeTurnAccountingInput): FinalizeTurnAccountingResult {
    return this.runAtomic(() => {
      const turnId = nonEmptyId(input.turn_id ?? input.usage.turn_id);
      if (!turnId) {
        throw new Error("finalizeTurnAccounting requires a non-empty turn_id.");
      }
      const turn = this.getTurn(turnId);
      if (!turn) {
        throw new Error(`Turn '${turnId}' was not found for accounting finalization.`);
      }

      const existingUsage = this.listUsageForTurn(turnId);
      if (existingUsage) {
        return {
          usage: existingUsage,
          accounting_mode: existingUsage.accounting_mode ?? "direct",
          idempotent_replay: true,
          settled_event_id: null,
          diagnostic_event_id: null,
          snapshots_written: 0,
          session_id: nonEmptyId(turn.session_id_returned) ?? nonEmptyId(turn.session_id_used),
        };
      }

      const swarmId = input.usage.swarm_id ?? turn.swarm_id;
      const workerName = input.usage.worker_name ?? turn.worker_name;
      const backend = input.usage.backend ?? turn.backend;
      const model = input.usage.model !== undefined ? input.usage.model : turn.model;
      const protocol = input.usage.protocol ?? turn.protocol ?? "headless_cli";
      const companyId = input.usage.company_id !== undefined ? input.usage.company_id : (turn.company_id ?? null);
      const scopeCompanyKey = companyId ?? "";
      const sessionIdUsed =
        input.usage.session_id_used !== undefined ? input.usage.session_id_used : (turn.session_id_used ?? null);
      const sessionIdReturned = input.completion.session_id_returned ?? null;
      const durationMs = input.usage.duration_ms ?? input.completion.duration_ms;
      const toolCallsCount = input.usage.tool_calls_count ?? input.completion.tool_calls_count;
      const snapshots = input.snapshots ?? input.usage.usageSnapshots ?? null;

      const settled = resolveTurnAccounting({
        backend,
        protocol,
        usage: input.usage,
        snapshots,
        sessionIdUsed,
        sessionIdReturned,
        loadBaseline: (sid) =>
          this.loadScopeBaseline({
            swarm_id: swarmId,
            worker_name: workerName,
            backend,
            protocol,
            company_id: scopeCompanyKey,
            session_id: sid,
          }),
      });

      const now = Date.now();
      const insertSnapshot = this.db.prepare(
        `INSERT INTO usage_snapshots (
          turn_id, swarm_id, worker_name, backend, protocol, company_id, session_id,
          snapshot_seq, vendor_turn_id, scope, accuracy,
          input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, total_tokens, cost_usd,
          delta_input_tokens, delta_output_tokens, delta_reasoning_tokens, delta_cache_read_tokens, delta_cache_write_tokens, delta_total_tokens,
          baseline_reason, is_baseline, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      const upsertBaseline = this.db.prepare(
        `INSERT INTO usage_scope_baselines (
          swarm_id, worker_name, backend, protocol, company_id, session_id,
          last_turn_id, input_tokens, output_tokens, reasoning_tokens,
          cache_read_tokens, cache_write_tokens, total_tokens, cost_usd,
          baseline_reason, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(swarm_id, worker_name, backend, protocol, company_id, session_id) DO UPDATE SET
          last_turn_id = excluded.last_turn_id,
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          reasoning_tokens = excluded.reasoning_tokens,
          cache_read_tokens = excluded.cache_read_tokens,
          cache_write_tokens = excluded.cache_write_tokens,
          total_tokens = excluded.total_tokens,
          cost_usd = excluded.cost_usd,
          baseline_reason = excluded.baseline_reason,
          updated_at = excluded.updated_at`,
      );

      settled.steps.forEach((step, idx) => {
        const snap = step.snapshot;
        insertSnapshot.run(
          turnId,
          swarmId,
          workerName,
          backend,
          protocol,
          scopeCompanyKey,
          step.sessionId ?? "",
          idx + 1,
          nonEmptyId(snap.vendorTurnId),
          snap.scope,
          snap.accuracy,
          snap.input_tokens ?? null,
          snap.output_tokens ?? null,
          snap.reasoning_tokens ?? null,
          snap.cache_read_tokens ?? null,
          snap.cache_write_tokens ?? null,
          snap.total_tokens ?? null,
          snap.cost_usd ?? null,
          step.delta.input_tokens,
          step.delta.output_tokens,
          step.delta.reasoning_tokens,
          step.delta.cache_read_tokens,
          step.delta.cache_write_tokens,
          step.delta.effective_total_tokens,
          step.reason,
          step.sessionId ? 1 : 0,
          now,
        );
        if (step.sessionId) {
          upsertBaseline.run(
            swarmId,
            workerName,
            backend,
            protocol,
            scopeCompanyKey,
            step.sessionId,
            turnId,
            step.nextBaseline.input_tokens,
            step.nextBaseline.output_tokens,
            step.nextBaseline.reasoning_tokens,
            step.nextBaseline.cache_read_tokens,
            step.nextBaseline.cache_write_tokens,
            step.nextBaseline.total_tokens,
            step.nextBaseline.cost_usd,
            step.reason,
            now,
          );
        }
      });

      const credits = normalizeProviderCredits(input.usage);
      this.db
        .prepare(
          `INSERT INTO usage_ledger (
            turn_id, swarm_id, worker_name, backend, model, accuracy,
            input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens,
            total_tokens, source_total_tokens, breakdown_available, accounting_mode,
            cost_usd, provider_credits, provider_credits_scope, provider_credits_status,
            duration_ms, tool_calls_count, company_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          turnId,
          swarmId,
          workerName,
          backend,
          model ?? null,
          settled.accuracy,
          settled.input_tokens,
          settled.output_tokens,
          settled.reasoning_tokens,
          settled.cache_read_tokens,
          settled.cache_write_tokens,
          settled.total_tokens,
          settled.source_total_tokens,
          settled.breakdown_available ? 1 : 0,
          settled.accounting_mode,
          settled.cost_usd,
          credits.provider_credits,
          credits.provider_credits_scope,
          credits.provider_credits_status,
          durationMs,
          toolCallsCount,
          companyId,
          now,
        );

      this.completeTurn(turnId, input.completion);

      const resolvedSessionId =
        nonEmptyId(sessionIdReturned) ??
        nonEmptyId(settled.steps.at(-1)?.sessionId) ??
        nonEmptyId(sessionIdUsed);

      const maxSeqRow = this.db
        .prepare(`SELECT COALESCE(MAX(seq_in_turn), 0) AS max_seq FROM worker_events WHERE turn_id = ?`)
        .get(turnId) as { max_seq: number } | undefined;
      const nextSeq = Number(maxSeqRow?.max_seq ?? 0) + 1;

      let settledEventId: number | null = null;
      let diagnosticEventId: number | null = null;

      if (settled.diagnostic_missing_frame) {
        diagnosticEventId = this.insertEvent({
          turn_id: turnId,
          swarm_id: swarmId,
          worker_name: workerName,
          seq_in_turn: nextSeq,
          kind: "usage",
          title: "Codex Usage (Estimated Diagnostic)",
          content: `[diagnostic missing_frame] est_in=${settled.diagnostic_estimated_usage?.input_tokens ?? 0} est_out=${settled.diagnostic_estimated_usage?.output_tokens ?? 0} est_total=${settled.diagnostic_estimated_usage?.total_tokens ?? 0} (excluded from ledger)`,
          meta: {
            diagnostic: true,
            settled: false,
            final: false,
            missing_frame: true,
            accounting_mode: settled.accounting_mode,
            backend,
            protocol,
            session_id: resolvedSessionId,
            estimated_usage: settled.diagnostic_estimated_usage,
          },
        });
      } else if (settled.settled_event_needed) {
        const parts = [
          `in=${settled.input_tokens}`,
          `cached_r=${settled.cache_read_tokens}`,
          ...(settled.cache_write_tokens > 0 ? [`cached_w=${settled.cache_write_tokens}`] : []),
          `out=${settled.output_tokens}`,
          ...(settled.reasoning_tokens > 0 ? [`rsn=${settled.reasoning_tokens}`] : []),
          `total=${settled.total_tokens}`,
        ];
        settledEventId = this.insertEvent({
          turn_id: turnId,
          swarm_id: swarmId,
          worker_name: workerName,
          seq_in_turn: nextSeq,
          kind: "usage",
          title: "Settled Usage",
          content: parts.join(" "),
          meta: {
            settled: true,
            final: true,
            diagnostic: false,
            accounting_mode: settled.accounting_mode,
            backend,
            protocol,
            session_id: resolvedSessionId,
            accuracy: settled.accuracy,
            input_tokens: settled.input_tokens,
            output_tokens: settled.output_tokens,
            reasoning_tokens: settled.reasoning_tokens,
            cache_read_tokens: settled.cache_read_tokens,
            cache_write_tokens: settled.cache_write_tokens,
            total_tokens: settled.total_tokens,
            source_total_tokens: settled.source_total_tokens,
            breakdown_available: settled.breakdown_available,
            cost_usd: settled.cost_usd,
          },
        });
      }

      return {
        usage: this.listUsageForTurn(turnId)!,
        accounting_mode: settled.accounting_mode,
        idempotent_replay: false,
        settled_event_id: settledEventId,
        diagnostic_event_id: diagnosticEventId,
        snapshots_written: settled.steps.length,
        session_id: resolvedSessionId,
      };
    });
  }

  listTurnUsageSnapshots(turnId: string): UsageSnapshotRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM usage_snapshots WHERE turn_id = ? ORDER BY snapshot_seq ASC`)
      .all(turnId);
    return normalizeRows<UsageSnapshotRecord>(rows);
  }

  getLatestUsageBaseline(scope: {
    swarm_id: string;
    worker_name: string;
    backend: BackendId;
    protocol?: string;
    company_id?: string | null;
    session_id: string;
  }): UsageSnapshotRecord | null {
    const protocol = scope.protocol ?? "headless_cli";
    const companyId = scope.company_id ?? "";
    const row = normalizeRow<UsageSnapshotRecord>(
      this.db
        .prepare(
          `SELECT * FROM usage_snapshots
           WHERE swarm_id = ?
             AND worker_name = ?
             AND backend = ?
             AND protocol = ?
             AND company_id = ?
             AND session_id = ?
             AND is_baseline = 1
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get(
          scope.swarm_id,
          scope.worker_name,
          scope.backend,
          protocol,
          companyId,
          scope.session_id,
        ),
    );
    if (!row) return null;
    const merged = this.loadScopeBaseline({
      swarm_id: scope.swarm_id,
      worker_name: scope.worker_name,
      backend: scope.backend,
      protocol,
      company_id: companyId,
      session_id: scope.session_id,
    });
    if (!merged) return row;
    return {
      ...row,
      input_tokens: merged.input_tokens,
      output_tokens: merged.output_tokens,
      reasoning_tokens: merged.reasoning_tokens,
      cache_read_tokens: merged.cache_read_tokens,
      cache_write_tokens: merged.cache_write_tokens,
      total_tokens: merged.total_tokens,
      cost_usd: merged.cost_usd,
    };
  }

  listUsageForTurn(turnId: string): UsageLedgerRecord | null {
    const row = this.db.prepare(`SELECT * FROM usage_ledger WHERE turn_id = ? ORDER BY id ASC LIMIT 1`).get(turnId);
    return normalizeRow<UsageLedgerRecord>(row);
  }

  aggregateUsage(swarmId: string, groupBy: "all" | "backend" | "worker"): UsageAggregate[] {
    return this.queryUsage(groupBy, swarmId);
  }

  aggregateGlobalUsageByBackend(): UsageAggregate[] {
    return this.queryUsage("backend");
  }

  listAgyCompanies(): AgyCompany[] {
    const rows = this.talent.prepare("SELECT * FROM agy_companies ORDER BY rowid").all();
    return normalizeRows<Omit<AgyCompany, "enabled"> & { enabled: number }>(rows)
      .map((row) => ({ ...row, enabled: row.enabled === 1 }));
  }

  addAgyCompany(id: string, name: string): void {
    this.runTalentAtomic(() => {
      this.assertAgyCompanySlot(id);
      this.talent.prepare("INSERT OR IGNORE INTO agy_companies (id, name) VALUES (?, ?)").run(id, name);
      this.mirrorAgyCompany(id);
    });
  }

  updateAgyCompany(company: AgyCompany): void {
    this.runTalentAtomic(() => {
      this.assertAgyCompanySlot(company.id);
      this.talent.prepare("UPDATE agy_companies SET name = ?, enabled = ?, default_model = ?, default_effort = ? WHERE id = ?")
        .run(company.name, company.enabled ? 1 : 0, company.default_model, company.default_effort, company.id);
      this.mirrorAgyCompany(company.id);
    });
  }

  setAgyCompanyCooldown(id: string, until: number): void {
    this.runTalentAtomic(() => {
      this.assertAgyCompanySlot(id);
      this.talent.prepare("UPDATE agy_companies SET cooldown_until = ? WHERE id = ?").run(until, id);
      this.mirrorAgyCompany(id);
    });
  }

  disableAgyCompany(id: string): void {
    this.runTalentAtomic(() => {
      this.assertAgyCompanySlot(id);
      this.talent.prepare("UPDATE agy_companies SET enabled = 0 WHERE id = ?").run(id);
      this.mirrorAgyCompany(id);
    });
  }

  listCompanies(backend?: RealBackendId): RegisteredCompany[] {
    const rows = backend
      ? this.talent.prepare("SELECT * FROM companies WHERE backend = ? ORDER BY sort_order ASC, name ASC, id ASC").all(backend)
      : this.talent.prepare("SELECT * FROM companies ORDER BY sort_order ASC, name ASC, id ASC").all();
    return normalizeRows<CompanySqlRow>(rows).map(mapCompanyRow);
  }

  getCompany(id: string): RegisteredCompany | null {
    const row = normalizeRow<CompanySqlRow>(this.talent.prepare("SELECT * FROM companies WHERE id = ?").get(id));
    return row ? mapCompanyRow(row) : null;
  }

  upsertCompany(input: {
    id: string;
    backend: RealBackendId;
    name: string;
    account_id?: string | null;
    account_email?: string | null;
    account_label?: string | null;
    profile_dir?: string | null;
    env_file?: string | null;
    default_model?: string | null;
    default_effort?: string | null;
    vendor_family?: string | null;
    sort_order?: number;
    enabled?: boolean;
    cooldown_until?: number | null;
    cooldown_reason?: string | null;
  }): RegisteredCompany {
    assertCompanyWrite(input.id, input.backend, input.name);
    const existing = this.getCompany(input.id);
    if (existing && existing.backend !== input.backend) {
      throw new Error(`Company '${input.id}' is already registered on backend '${existing.backend}'.`);
    }
    const now = Date.now();
    const company: RegisteredCompany = {
      id: input.id,
      backend: input.backend,
      name: input.name.trim(),
      account_id: input.account_id ?? null,
      account_email: input.account_email ?? null,
      account_label: input.account_label ?? null,
      profile_dir: input.profile_dir ?? null,
      env_file: input.env_file ?? null,
      default_model: input.default_model ?? null,
      default_effort: input.default_effort ?? null,
      vendor_family: input.vendor_family ?? null,
      sort_order: input.sort_order ?? existing?.sort_order ?? 0,
      enabled: input.enabled !== false,
      cooldown_until: input.cooldown_until ?? null,
      cooldown_reason: input.cooldown_reason ?? null,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    this.writeCompany(company);
    return this.getCompany(company.id)!;
  }

  updateCompany(id: string, patch: Partial<Omit<RegisteredCompany, "id" | "created_at" | "updated_at">>): RegisteredCompany {
    return this.runTalentAtomic(() => {
      const existing = this.getCompany(id);
      if (!existing) throw new Error(`Company '${id}' was not found.`);
      if (patch.backend !== undefined && patch.backend !== existing.backend) {
        throw new Error(`Company '${id}' is already registered on backend '${existing.backend}'.`);
      }
      const next: RegisteredCompany = {
        ...existing,
        ...patch,
        id: existing.id,
        created_at: existing.created_at,
        updated_at: Date.now(),
      };
      assertCompanyWrite(next.id, next.backend, next.name);
      next.name = next.name.trim();
      this.writeCompany(next);
      return this.getCompany(id)!;
    });
  }

  deleteCompany(id: string): boolean {
    return this.runTalentAtomic(() => {
      const existing = this.getCompany(id);
      if (!existing) return false;
      this.talent.prepare("DELETE FROM companies WHERE id = ?").run(id);
      this.talent.prepare("DELETE FROM agy_companies WHERE id = ?").run(id);
      return true;
    });
  }

  setCompanyCooldown(id: string, cooldownUntil: number | null, reason?: string | null): RegisteredCompany {
    const existing = this.getCompany(id);
    if (!existing) throw new Error(`Company '${id}' was not found.`);
    return this.updateCompany(id, {
      cooldown_until: cooldownUntil,
      cooldown_reason: reason === undefined ? existing.cooldown_reason : reason,
    });
  }

  aggregateCompanyUsage(swarmId?: string): UsageSummaryRow[] {
    return this.queryUsage("company", swarmId);
  }

  listHistoricalAgyAccountIds(): string[] {
    const rows = this.db.prepare("SELECT DISTINCT agy_account_id FROM workers WHERE agy_account_id IS NOT NULL").all();
    return rows.map((row) => String(row.agy_account_id));
  }

  aggregateAgyCompanyUsage(): UsageAggregate[] {
    return this.queryUsage("agy-company");
  }

  listSwarmUsageWithTurns(swarmId: string, limit = 80): SwarmTurnUsageRow[] {
    const rows = this.db
      .prepare(
        `SELECT
           u.*,
           t.status AS turn_status,
           t.trigger_seq AS trigger_seq,
           COALESCE(substr(m.text, 1, 4000), t.prompt_preview) AS prompt_preview,
           COALESCE(
             NULLIF(TRIM(u.model), ''),
             NULLIF(TRIM(t.actual_model), ''),
             NULLIF(TRIM(t.model), ''),
             NULLIF(TRIM(w.model), '')
           ) AS resolved_model
         FROM usage_ledger u
         LEFT JOIN turns t ON t.id = u.turn_id
         LEFT JOIN board_messages m ON m.swarm_id = u.swarm_id AND m.seq = t.trigger_seq
         LEFT JOIN workers w ON w.swarm_id = u.swarm_id AND w.name = u.worker_name
         WHERE u.swarm_id = ?
         ORDER BY u.created_at DESC, u.id DESC
         LIMIT ?`,
      )
      .all(swarmId, limit);
    return normalizeRows<SwarmTurnUsageRow>(rows);
  }

  listGlobalUsageByVendor(): Partial<Record<BackendId, VendorUsageSummary>> {
    const rows = this.db
      .prepare(
        `SELECT
           u.id, u.turn_id, u.swarm_id, u.worker_name, u.backend,
           COALESCE(
             NULLIF(TRIM(u.model), ''),
             NULLIF(TRIM(t.actual_model), ''),
             NULLIF(TRIM(t.model), ''),
             NULLIF(TRIM(w.model), '')
           ) AS model,
           u.accuracy, u.input_tokens, u.output_tokens, u.reasoning_tokens,
           u.cache_read_tokens, u.cache_write_tokens, u.total_tokens,
           u.breakdown_available, u.accounting_mode,
           u.cost_usd, u.duration_ms, u.tool_calls_count, u.created_at
         FROM usage_ledger u
         LEFT JOIN turns t ON t.id = u.turn_id
         LEFT JOIN workers w ON w.swarm_id = u.swarm_id AND w.name = u.worker_name
         ORDER BY u.created_at DESC, u.id DESC`,
      )
      .all();
    return aggregateUsageByVendor(normalizeRows<UsageRecord>(rows));
  }

  private queryUsage(groupBy: "all" | "backend" | "worker" | "agy-company" | "company", swarmId?: string): UsageSummaryRow[] {
    if (groupBy === "company") {
      const where = ["u.company_id IS NOT NULL", "u.company_id <> ''"];
      const params: string[] = [];
      if (swarmId !== undefined) {
        where.push("u.swarm_id = ?");
        params.push(swarmId);
      }
      const rows = this.db.prepare(`
        SELECT
           u.company_id AS key,
           COUNT(*) AS turns,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
           COALESCE(SUM(total_tokens), 0) AS total_tokens,
           COALESCE(SUM(COALESCE(cost_usd, 0)), 0) AS cost_usd,
           COALESCE(SUM(cost_usd), 0) AS known_cost_usd,
           COALESCE(SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS priced_turns,
           COALESCE(SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS unpriced_turns,
           COALESCE(SUM(duration_ms), 0) AS duration_ms,
           COALESCE(SUM(tool_calls_count), 0) AS tool_calls_count,
           COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN 1 ELSE 0 END), 0) AS exact_turns,
           COALESCE(SUM(CASE WHEN accuracy = 'hook' THEN 1 ELSE 0 END), 0) AS hook_turns,
           COALESCE(SUM(CASE WHEN accuracy = 'estimated' THEN 1 ELSE 0 END), 0) AS estimated_turns
         FROM usage_ledger u
         WHERE ${where.join(" AND ")}
         GROUP BY u.company_id
         ORDER BY total_tokens DESC, key ASC
      `).all(...params);
      return normalizeRows<UsageAggregate>(rows).map((row) => ({ ...row, company_id: row.key }));
    }
    const byCompany = groupBy === "agy-company";
    const col = byCompany ? "COALESCE('agy-' || w.agy_account_id, 'agy')"
      : groupBy === "all" ? "'total'" : groupBy === "backend" ? "u.backend" : "u.worker_name";
    const rows = this.db
      .prepare(
        `SELECT
           ${col} AS key,
           COUNT(*) AS turns,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
           COALESCE(SUM(total_tokens), 0) AS total_tokens,
           COALESCE(SUM(COALESCE(cost_usd, 0)), 0) AS cost_usd,
           COALESCE(SUM(cost_usd), 0) AS known_cost_usd,
           COALESCE(SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS priced_turns,
           COALESCE(SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS unpriced_turns,
           COALESCE(SUM(duration_ms), 0) AS duration_ms,
           COALESCE(SUM(tool_calls_count), 0) AS tool_calls_count,
           COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN 1 ELSE 0 END), 0) AS exact_turns,
           COALESCE(SUM(CASE WHEN accuracy = 'hook' THEN 1 ELSE 0 END), 0) AS hook_turns,
           COALESCE(SUM(CASE WHEN accuracy = 'estimated' THEN 1 ELSE 0 END), 0) AS estimated_turns
         FROM usage_ledger u ${byCompany
           ? "LEFT JOIN workers w ON w.swarm_id = u.swarm_id AND w.name = u.worker_name WHERE u.backend = 'agy'"
           : swarmId === undefined ? "" : "WHERE u.swarm_id = ?"}
         ${groupBy === "all" ? "" : `GROUP BY ${col} ORDER BY total_tokens DESC, key ASC`}`,
      )
      .all(...(swarmId === undefined ? [] : [swarmId]));
    return normalizeRows<UsageAggregate>(rows);
  }

  // --- Backend Health ---

  upsertBackendHealth(health: Omit<BackendHealth, "cooldown_until" | "cooldown_reason">): void {
    this.db
      .prepare(
        `INSERT INTO backend_health (
          backend, installed, binary_path, version, supports_acp, cli_supports_acp, active_protocol,
          supports_headless, supports_resume, supports_exact_usage, supports_strict_readonly, last_checked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(backend) DO UPDATE SET
          installed = excluded.installed,
          binary_path = excluded.binary_path,
          version = excluded.version,
          supports_acp = excluded.supports_acp,
          cli_supports_acp = excluded.cli_supports_acp,
          active_protocol = excluded.active_protocol,
          supports_headless = excluded.supports_headless,
          supports_resume = excluded.supports_resume,
          supports_exact_usage = excluded.supports_exact_usage,
          supports_strict_readonly = excluded.supports_strict_readonly,
          last_checked_at = excluded.last_checked_at`,
      )
      .run(
        health.backend,
        health.installed,
        health.binary_path,
        health.version,
        health.supports_acp,
        health.cli_supports_acp ?? 0,
        health.active_protocol ?? "headless_cli",
        health.supports_headless,
        health.supports_resume,
        health.supports_exact_usage,
        health.supports_strict_readonly ?? 1,
        health.last_checked_at,
      );
  }

  setBackendCooldown(backend: BackendId, cooldownUntil: number | null, reason: string | null): void {
    this.db
      .prepare(
        `INSERT INTO backend_health (backend, installed, last_checked_at, cooldown_until, cooldown_reason)
         VALUES (?, 1, ?, ?, ?)
         ON CONFLICT(backend) DO UPDATE SET
           cooldown_until = excluded.cooldown_until,
           cooldown_reason = excluded.cooldown_reason`,
      )
      .run(backend, Date.now(), cooldownUntil, reason);
  }

  listBackendHealth(): BackendHealth[] {
    const rows = this.db.prepare(`SELECT * FROM backend_health ORDER BY backend ASC`).all();
    return normalizeRows<BackendHealth>(rows);
  }

  getBackendHealth(backend: BackendId): BackendHealth | null {
    const row = this.db.prepare(`SELECT * FROM backend_health WHERE backend = ?`).get(backend);
    return normalizeRow<BackendHealth>(row);
  }

  isCoolingDown(backend: BackendId, now = Date.now()): boolean {
    const h = this.getBackendHealth(backend);
    return Boolean(h?.cooldown_until && h.cooldown_until > now);
  }

  // --- Workflows ---

  createWorkflow(input: {
    id?: string;
    swarm_id?: string | null;
    description: string;
    definition: WorkflowDefinition;
  }): WorkflowRecord {
    const id = input.id || `wf-${crypto.randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO workflows (id, swarm_id, description, definition_json, status, logs_json, started_at)
         VALUES (?, ?, ?, ?, 'running', '[]', ?)`,
      )
      .run(id, input.swarm_id ?? null, input.description, JSON.stringify(input.definition), Date.now());
    return this.getWorkflow(id)!;
  }

  getWorkflow(id: string): WorkflowRecord | null {
    const row = this.db.prepare(`SELECT * FROM workflows WHERE id = ?`).get(id);
    return normalizeRow<WorkflowRecord>(row);
  }

  /** A global dashboard has no task scope. Account-bound workflow prompts contain task materials. */
  listDashboardWorkflows(limit = 20): WorkflowRecord[] {
    return this.listWorkflows(null, limit).map(row => {
      const definition = JSON.parse(row.definition_json) as WorkflowDefinition;
      if (!definition.phases.some(phase => phase.steps.some(step => step.expected_company_id))) return row;
      return { ...row, definition_json: JSON.stringify({description: row.description, phases: []}), results_json: null, logs_json: "[]", error: null };
    });
  }

  listWorkflows(swarmId?: string | null, limit = 20): WorkflowRecord[] {
    if (swarmId) {
      const rows = this.db
        .prepare(`SELECT * FROM workflows WHERE swarm_id = ? ORDER BY started_at DESC LIMIT ?`)
        .all(swarmId, limit);
      return normalizeRows<WorkflowRecord>(rows);
    }
    const rows = this.db
      .prepare(`SELECT * FROM workflows ORDER BY started_at DESC LIMIT ?`)
      .all(limit);
    return normalizeRows<WorkflowRecord>(rows);
  }

  appendWorkflowLog(id: string, line: string): void {
    const wf = this.getWorkflow(id);
    if (!wf) return;
    const logs = JSON.parse(wf.logs_json || "[]") as string[];
    logs.push(line);
    this.db
      .prepare(`UPDATE workflows SET logs_json = ? WHERE id = ?`)
      .run(JSON.stringify(logs.slice(-200)), id);
  }

  completeWorkflow(
    id: string,
    patch: { status: "completed" | "failed"; results?: Record<string, unknown>; error?: string | null },
  ): void {
    this.db
      .prepare(
        `UPDATE workflows SET status = ?, results_json = ?, error = ?, ended_at = ? WHERE id = ?`,
      )
      .run(
        patch.status,
        patch.results ? JSON.stringify(patch.results) : null,
        patch.error ?? null,
        Date.now(),
        id,
      );
  }

  recoverStaleRunningState(options?: {
    currentInstanceId?: string;
    staleHeartbeatMs?: number;
    isPidAlive?: (pid: number) => boolean;
    now?: number;
  }): {
    recoveredWorkers: number;
    recoveredTurns: number;
    pendingDispatches: PendingDispatchRecord[];
    uncertainDispatches: PendingDispatchRecord[];
  } {
    const now = options?.now ?? Date.now();
    const staleHeartbeatMs = options?.staleHeartbeatMs ?? 60_000;
    const checkPid =
      options?.isPidAlive ??
      ((pid: number) => {
        if (!Number.isInteger(pid) || pid <= 0) return false;
        try {
          process.kill(pid, 0);
          return true;
        } catch (err) {
          return (err as NodeJS.ErrnoException)?.code === "EPERM";
        }
      });

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const instances = this.listInstances();
      const liveIds: string[] = [];
      const deadIds: string[] = [];
      for (const inst of instances) {
        if (options?.currentInstanceId && inst.instance_id === options.currentInstanceId) {
          continue;
        }
        const fresh = now - inst.heartbeat_at <= staleHeartbeatMs;
        if (fresh && checkPid(inst.pid)) {
          liveIds.push(inst.instance_id);
        } else {
          deadIds.push(inst.instance_id);
        }
      }
      if (deadIds.length > 0) {
        const delPlaceholders = deadIds.map(() => "?").join(",");
        this.db
          .prepare(`DELETE FROM server_instances WHERE instance_id IN (${delPlaceholders})`)
          .run(...deadIds);
      }

      let workerRes: { changes?: number | bigint };
      let turnRes: { changes?: number | bigint };
      if (liveIds.length > 0) {
        const placeholders = liveIds.map(() => "?").join(",");
        workerRes = this.db
          .prepare(
            `UPDATE workers
             SET state = 'stopped',
                 last_error = COALESCE(last_error, 'Recovered after owner server restart while turn was running'),
                 owner_instance_id = NULL,
                 updated_at = ?
             WHERE state = 'working'
               AND owner_instance_id IS NOT NULL
               AND owner_instance_id NOT IN (${placeholders})`,
          )
          .run(now, ...liveIds);
        turnRes = this.db
          .prepare(
            `UPDATE turns
             SET status = 'failed',
                 error_kind = 'cancelled',
                 error_message = COALESCE(error_message, 'Recovered after owner server restart while turn was running'),
                 ended_at = COALESCE(ended_at, ?)
             WHERE status = 'running'
               AND owner_instance_id IS NOT NULL
               AND owner_instance_id NOT IN (${placeholders})`,
          )
          .run(now, ...liveIds);
      } else {
        workerRes = this.db
          .prepare(
            `UPDATE workers
             SET state = 'stopped',
                 last_error = COALESCE(last_error, 'Recovered after server restart while turn was running'),
                 owner_instance_id = NULL,
                 updated_at = ?
             WHERE state = 'working'`,
          )
          .run(now);
        turnRes = this.db
          .prepare(
            `UPDATE turns
             SET status = 'failed',
                 error_kind = 'cancelled',
                 error_message = COALESCE(error_message, 'Recovered after server restart while turn was running'),
                 ended_at = COALESCE(ended_at, ?)
             WHERE status = 'running'`,
          )
          .run(now);
      }

      // Clean orphaned pending_dispatches for inactive swarms or missing/killed workers
      this.db
        .prepare(
          `DELETE FROM pending_dispatches
           WHERE NOT EXISTS (
             SELECT 1 FROM swarms s
             JOIN workers w ON w.swarm_id = s.id AND w.name = pending_dispatches.worker_name
             WHERE s.id = pending_dispatches.swarm_id
               AND s.status = 'active'
               AND w.state != 'killed'
           )`,
        )
        .run();

      const protectedIds = options?.currentInstanceId ? [...liveIds, options.currentInstanceId] : liveIds;
      const staleClaimedSql = protectedIds.length > 0
        ? `SELECT pd.*, w.role AS worker_role
           FROM pending_dispatches pd
           JOIN workers w ON w.swarm_id = pd.swarm_id AND w.name = pd.worker_name
           WHERE pd.status = 'claimed'
             AND (pd.owner_instance_id IS NULL OR pd.owner_instance_id NOT IN (${protectedIds.map(() => "?").join(",")}))`
        : `SELECT pd.*, w.role AS worker_role
           FROM pending_dispatches pd
           JOIN workers w ON w.swarm_id = pd.swarm_id AND w.name = pd.worker_name
           WHERE pd.status = 'claimed'`;
      const staleClaimed = normalizeRows<PendingDispatchRecord & { worker_role: WorkerRole }>(
        this.db.prepare(staleClaimedSql).all(...protectedIds),
      );
      for (const row of staleClaimed) {
        if (row.worker_role === "researcher" || row.worker_role === "verifier") {
          this.db
            .prepare(
              `UPDATE pending_dispatches
               SET status = 'pending', owner_instance_id = NULL, claimed_at = NULL, updated_at = ?
               WHERE swarm_id = ? AND worker_name = ?`,
            )
            .run(now, row.swarm_id, row.worker_name);
        } else {
          const completedTurn = normalizeRow<{ id: string }>(
            this.db
              .prepare(
                `SELECT id FROM turns
                 WHERE swarm_id = ? AND worker_name = ? AND trigger_seq = ? AND status = 'completed'
                 LIMIT 1`,
              )
              .get(row.swarm_id, row.worker_name, row.trigger_seq),
          );
          if (completedTurn) {
            this.db
              .prepare(`DELETE FROM pending_dispatches WHERE swarm_id = ? AND worker_name = ?`)
              .run(row.swarm_id, row.worker_name);
          } else {
            this.db
              .prepare(
                `UPDATE pending_dispatches
                 SET status = 'uncertain', owner_instance_id = NULL, updated_at = ?
                 WHERE swarm_id = ? AND worker_name = ?`,
              )
              .run(now, row.swarm_id, row.worker_name);
          }
        }
      }

      const pendingDispatches = normalizeRows<PendingDispatchRecord>(
        this.db
          .prepare(
            `SELECT pd.* FROM pending_dispatches pd
             JOIN swarms s ON s.id = pd.swarm_id
             WHERE pd.status = 'pending' AND s.status = 'active'
             ORDER BY pd.updated_at ASC`,
          )
          .all(),
      );
      const uncertainDispatches = normalizeRows<PendingDispatchRecord>(
        this.db
          .prepare(
            `SELECT pd.* FROM pending_dispatches pd
             JOIN swarms s ON s.id = pd.swarm_id
             WHERE pd.status = 'uncertain' AND s.status = 'active'
             ORDER BY pd.updated_at ASC`,
          )
          .all(),
      );

      this.db.exec("COMMIT");
      return {
        recoveredWorkers: Number(workerRes.changes ?? 0),
        recoveredTurns: Number(turnRes.changes ?? 0),
        pendingDispatches,
        uncertainDispatches,
      };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  // --- Dispatch Graph Edges ---

  insertDispatchEdge(input: {
    swarm_id: string;
    from_node: string;
    to_node: string;
    kind: GraphEdgeKind;
    seq?: number | null;
    turn_id?: string | null;
    label?: string | null;
    meta?: Record<string, unknown> | null;
  }): DispatchEdgeRecord {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO dispatch_edges (
          swarm_id, from_node, to_node, kind, seq, turn_id, label, meta_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.swarm_id,
        input.from_node,
        input.to_node,
        input.kind,
        input.seq ?? null,
        input.turn_id ?? null,
        input.label ?? null,
        input.meta ? JSON.stringify(input.meta) : null,
        now,
      );
    const row = this.db
      .prepare(`SELECT * FROM dispatch_edges WHERE id = ?`)
      .get(Number(res.lastInsertRowid));
    return normalizeRow<DispatchEdgeRecord>(row)!;
  }

  listDispatchEdges(swarmId: string, limit = 500): DispatchEdgeRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM dispatch_edges WHERE swarm_id = ? ORDER BY id ASC LIMIT ?`)
      .all(swarmId, limit);
    return normalizeRows<DispatchEdgeRecord>(rows);
  }

  listWorkerSwitchEdges(swarmId: string, limit = 100): DispatchEdgeRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM dispatch_edges WHERE swarm_id = ? AND kind = 'fallback' ORDER BY id DESC LIMIT ?
    `).all(swarmId, limit);
    return normalizeRows<DispatchEdgeRecord>(rows).reverse();
  }

  private writeCompany(company: RegisteredCompany): void {
    this.runTalentAtomic(() => {
      const written = this.talent.prepare(`
        INSERT INTO companies (
          id, backend, name, account_id, account_email, account_label, profile_dir, env_file,
          default_model, default_effort, vendor_family, sort_order, enabled, cooldown_until,
          cooldown_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          backend = excluded.backend,
          name = excluded.name,
          account_id = excluded.account_id,
          account_email = excluded.account_email,
          account_label = excluded.account_label,
          profile_dir = excluded.profile_dir,
          env_file = excluded.env_file,
          default_model = excluded.default_model,
          default_effort = excluded.default_effort,
          vendor_family = excluded.vendor_family,
          sort_order = excluded.sort_order,
          enabled = excluded.enabled,
          cooldown_until = excluded.cooldown_until,
          cooldown_reason = excluded.cooldown_reason,
          created_at = companies.created_at,
          updated_at = CASE
            WHEN excluded.updated_at = companies.updated_at THEN excluded.updated_at + 1
            ELSE excluded.updated_at
          END
        WHERE companies.backend = excluded.backend
      `).run(
        company.id,
        company.backend,
        company.name,
        company.account_id,
        company.account_email,
        company.account_label,
        company.profile_dir,
        company.env_file,
        company.default_model,
        company.default_effort,
        company.vendor_family,
        company.sort_order,
        company.enabled ? 1 : 0,
        company.cooldown_until,
        company.cooldown_reason,
        company.created_at,
        company.updated_at,
      );
      this.assertCompanyWriteApplied(company.id, written.changes);
      this.writeAgyMirror(company);
    });
  }

  private writeAgyMirror(company: RegisteredCompany): void {
    if (company.backend !== "agy") {
      this.talent.prepare("DELETE FROM agy_companies WHERE id = ?").run(company.id);
      return;
    }
    this.talent.prepare(`
      INSERT INTO agy_companies (id, name, enabled, default_model, default_effort, cooldown_until)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        enabled = excluded.enabled,
        default_model = excluded.default_model,
        default_effort = excluded.default_effort,
        cooldown_until = excluded.cooldown_until
    `).run(
      company.id,
      company.name,
      company.enabled ? 1 : 0,
      company.default_model,
      company.default_effort,
      company.cooldown_until,
    );
  }

  private assertAgyCompanySlot(id: string): void {
    const existing = this.getCompany(id);
    if (existing && existing.backend !== "agy") {
      throw new Error(`Company '${id}' is already registered on backend '${existing.backend}'.`);
    }
  }

  private assertCompanyWriteApplied(id: string, changes: number | bigint): void {
    if (Number(changes) !== 0) return;
    const current = this.getCompany(id);
    throw new Error(`Company '${id}' is already registered on backend '${current?.backend ?? "unknown"}'.`);
  }

  private mirrorAgyCompany(id: string): void {
    this.assertAgyCompanySlot(id);
    const row = normalizeRow<Omit<AgyCompany, "enabled"> & { enabled: number }>(
      this.talent.prepare("SELECT * FROM agy_companies WHERE id = ?").get(id),
    );
    if (!row) return;
    const existing = this.getCompany(id);
    const now = Date.now();
    const mirrored = this.talent.prepare(`
      INSERT INTO companies (
        id, backend, name, account_id, account_email, account_label, profile_dir, env_file,
        default_model, default_effort, vendor_family, sort_order, enabled, cooldown_until,
        cooldown_reason, created_at, updated_at
      ) VALUES (?, 'agy', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        backend = 'agy',
        name = excluded.name,
        enabled = excluded.enabled,
        default_model = excluded.default_model,
        default_effort = excluded.default_effort,
        cooldown_until = excluded.cooldown_until,
        created_at = companies.created_at,
        updated_at = CASE
          WHEN excluded.updated_at = companies.updated_at THEN excluded.updated_at + 1
          ELSE excluded.updated_at
        END
      WHERE companies.backend = 'agy'
    `).run(
      row.id,
      row.name,
      existing?.account_id ?? null,
      existing?.account_email ?? null,
      existing?.account_label ?? null,
      existing?.profile_dir ?? null,
      existing?.env_file ?? null,
      row.default_model ?? null,
      row.default_effort ?? null,
      existing?.vendor_family ?? null,
      existing?.sort_order ?? 0,
      row.enabled,
      row.cooldown_until ?? null,
      existing?.cooldown_reason ?? null,
      existing?.created_at ?? now,
      now,
    );
    this.assertCompanyWriteApplied(id, mirrored.changes);
  }

  // --- Lifecycle Ledger: Seat Lifecycle, Deliverables, Reviews, Merges & Assignments ---

  private runAtomic<T>(operation: () => T): T {
    if (!(this.db as { isTransaction?: boolean }).isTransaction) {
      return immediateTransaction(this.db, operation);
    }
    const name = `sp_lifecycle_${++this.savepointSeq}`;
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const result = operation();
      this.db.exec(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (err) {
      this.db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
      this.db.exec(`RELEASE SAVEPOINT ${name}`);
      throw err;
    }
  }

  private requireWorkerById(workerId: string, expectedSwarmId?: string): WorkerRecord {
    const worker = normalizeRow<WorkerRecord>(
      this.db.prepare(`SELECT * FROM workers WHERE id = ?`).get(workerId),
    );
    if (!worker) {
      throw new Error(`Worker '${workerId}' not found.`);
    }
    if (expectedSwarmId !== undefined && worker.swarm_id !== expectedSwarmId) {
      throw new Error(`Worker '${workerId}' does not belong to swarm '${expectedSwarmId}'.`);
    }
    return worker;
  }

  private getDeliverableById(deliverableId: string): WorkerDeliverableRecord | null {
    return normalizeRow<WorkerDeliverableRecord>(
      this.db.prepare(`SELECT * FROM worker_deliverables WHERE id = ?`).get(deliverableId),
    );
  }

  private nextDeliverableRevisionNo(workerId: string): number {
    const row = normalizeRow<{ next_rev: number }>(
      this.db
        .prepare(`SELECT COALESCE(MAX(revision_no), 0) + 1 AS next_rev FROM worker_deliverables WHERE worker_id = ?`)
        .get(workerId),
    );
    return Number(row?.next_rev ?? 1);
  }

  private insertDeliverableRow(input: {
    id?: string;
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
  }): WorkerDeliverableRecord {
    const id = input.id ?? `del-${crypto.randomUUID().slice(0, 12)}`;
    this.db
      .prepare(
        `INSERT INTO worker_deliverables (
          id, swarm_id, worker_id, revision_no, state, start_oid, source_oid, target_ref,
          submit_seq, review_epoch, origin, created_at, updated_at, closed_at, reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.swarm_id,
        input.worker_id,
        input.revision_no,
        input.state,
        input.start_oid,
        input.source_oid,
        input.target_ref,
        input.submit_seq,
        input.review_epoch,
        input.origin ?? "live",
        input.created_at,
        input.updated_at,
        input.closed_at,
        input.reason,
      );
    return this.getDeliverableById(id)!;
  }

  getSeatLifecycle(workerId: string): WorkerSeatLifecycleRecord | null {
    return normalizeRow<WorkerSeatLifecycleRecord>(
      this.db.prepare(`SELECT * FROM worker_seat_lifecycle WHERE worker_id = ?`).get(workerId),
    );
  }

  listSwarmSeatLifecycles(swarmId: string): WorkerSeatLifecycleRecord[] {
    return normalizeRows<WorkerSeatLifecycleRecord>(
      this.db
        .prepare(`SELECT * FROM worker_seat_lifecycle WHERE swarm_id = ? ORDER BY updated_at ASC, worker_id ASC`)
        .all(swarmId),
    );
  }

  setSeatLifecycle(input: {
    worker_id: string;
    swarm_id?: string;
    seat_state: SeatLifecycleState;
    replaced_by_worker_id?: string | null;
    required_result?: boolean | number;
    reason?: string | null;
    actor?: string | null;
    updated_at?: number;
  }): WorkerSeatLifecycleRecord {
    return this.runAtomic(() => {
      const worker = this.requireWorkerById(input.worker_id, input.swarm_id);
      const existing = this.getSeatLifecycle(worker.id);
      const replacedById =
        input.replaced_by_worker_id !== undefined
          ? input.replaced_by_worker_id
          : input.seat_state === "superseded"
            ? (existing?.replaced_by_worker_id ?? null)
            : null;

      if (replacedById !== null) {
        if (replacedById === worker.id) {
          throw new Error(`Seat lifecycle cannot replace worker '${worker.id}' with itself.`);
        }
        this.requireWorkerById(replacedById, worker.swarm_id);
        const cycleHit = normalizeRow<{ hit: number }>(
          this.db
            .prepare(
              `WITH RECURSIVE chain(worker_id) AS (
                 SELECT ?
                 UNION
                 SELECT l.replaced_by_worker_id
                 FROM worker_seat_lifecycle l
                 JOIN chain c ON l.worker_id = c.worker_id
                 WHERE l.replaced_by_worker_id IS NOT NULL
               )
               SELECT 1 AS hit FROM chain WHERE worker_id = ? LIMIT 1`,
            )
            .get(replacedById, worker.id),
        );
        if (cycleHit) {
          throw new Error(
            `Replacement chain cycle detected: setting '${worker.id}' -> '${replacedById}' would form a cycle.`,
          );
        }
      }

      const requiredResult =
        input.required_result !== undefined
          ? (input.required_result ? 1 : 0)
          : (existing?.required_result ?? 0);
      const reason = input.reason !== undefined ? input.reason : (existing?.reason ?? null);
      const actor = input.actor !== undefined ? input.actor : (existing?.actor ?? null);
      const updatedAt = input.updated_at ?? Date.now();

      this.db
        .prepare(
          `INSERT INTO worker_seat_lifecycle (
             worker_id, swarm_id, seat_state, replaced_by_worker_id, required_result, reason, actor, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(worker_id) DO UPDATE SET
             seat_state = excluded.seat_state,
             replaced_by_worker_id = excluded.replaced_by_worker_id,
             required_result = excluded.required_result,
             reason = excluded.reason,
             actor = excluded.actor,
             updated_at = excluded.updated_at`,
        )
        .run(
          worker.id,
          worker.swarm_id,
          input.seat_state,
          replacedById,
          requiredResult,
          reason,
          actor,
          updatedAt,
        );
      return this.getSeatLifecycle(worker.id)!;
    });
  }

  getOpenDeliverable(workerId: string): WorkerDeliverableRecord | null {
    return normalizeRow<WorkerDeliverableRecord>(
      this.db
        .prepare(
          `SELECT * FROM worker_deliverables
           WHERE worker_id = ? AND state IN ('draft','submitted','changes_requested','approved')
           LIMIT 1`,
        )
        .get(workerId),
    );
  }

  getLatestMergedDeliverable(workerId: string): WorkerDeliverableRecord | null {
    return normalizeRow<WorkerDeliverableRecord>(
      this.db
        .prepare(
          `SELECT d.*
           FROM worker_deliverables d
           INNER JOIN worker_merges m ON m.deliverable_id = d.id
           WHERE d.worker_id = ? AND d.state = 'merged'
           ORDER BY (m.origin <> 'backfill') DESC,
                    COALESCE(m.board_seq, 0) DESC,
                    m.created_at DESC,
                    d.revision_no DESC
           LIMIT 1`,
        )
        .get(workerId),
    );
  }

  listWorkerDeliverables(workerId: string): WorkerDeliverableRecord[] {
    return normalizeRows<WorkerDeliverableRecord>(
      this.db
        .prepare(`SELECT * FROM worker_deliverables WHERE worker_id = ? ORDER BY revision_no ASC`)
        .all(workerId),
    );
  }

  listSwarmDeliverables(swarmId: string): WorkerDeliverableRecord[] {
    return normalizeRows<WorkerDeliverableRecord>(
      this.db
        .prepare(`SELECT * FROM worker_deliverables WHERE swarm_id = ? ORDER BY worker_id ASC, revision_no ASC`)
        .all(swarmId),
    );
  }

  listDeliverableReviews(deliverableId: string): WorkerDeliveryReviewRecord[] {
    return normalizeRows<WorkerDeliveryReviewRecord>(
      this.db
        .prepare(
          `SELECT * FROM worker_delivery_reviews
           WHERE deliverable_id = ?
           ORDER BY review_epoch ASC, created_at ASC, id ASC`,
        )
        .all(deliverableId),
    );
  }

  listSwarmMerges(swarmId: string): WorkerMergeRecord[] {
    return normalizeRows<WorkerMergeRecord>(
      this.db
        .prepare(`SELECT * FROM worker_merges WHERE swarm_id = ? ORDER BY created_at ASC, id ASC`)
        .all(swarmId),
    );
  }

  listWorkerMergeReceipts(workerId: string): WorkerMergeReceiptSummary[] {
    return normalizeRows<WorkerMergeReceiptSummary>(
      this.db
        .prepare(
          `SELECT m.merge_oid, m.parent1_oid, m.parent2_oid, m.source_oid, m.target_ref,
                  r.board_seq AS review_seq, m.board_seq AS board_seq, m.evidence_quality, m.created_at
           FROM worker_merges m
           LEFT JOIN worker_delivery_reviews r ON r.id = m.review_id
           WHERE m.worker_id = ? AND ${REPLAYABLE_MERGE_FILTER}
           ORDER BY m.created_at ASC, m.id ASC`,
        )
        .all(workerId),
    ).filter(isReplayableReceiptRow);
  }

  listSwarmMergeReceipts(
    swarmId: string,
  ): Array<WorkerMergeReceiptSummary & { worker_name: string; revision_no: number }> {
    return normalizeRows<WorkerMergeReceiptSummary & { worker_name: string; revision_no: number }>(
      this.db
        .prepare(
          `SELECT w.name AS worker_name, d.revision_no AS revision_no,
                  m.merge_oid, m.parent1_oid, m.parent2_oid, m.source_oid, m.target_ref,
                  r.board_seq AS review_seq, m.board_seq AS board_seq, m.evidence_quality, m.created_at
           FROM worker_merges m
           JOIN workers w ON w.id = m.worker_id
           JOIN worker_deliverables d ON d.id = m.deliverable_id
           LEFT JOIN worker_delivery_reviews r ON r.id = m.review_id
           WHERE m.swarm_id = ? AND ${REPLAYABLE_MERGE_FILTER}
           ORDER BY m.created_at ASC, d.revision_no ASC, m.id ASC`,
        )
        .all(swarmId),
    ).filter(isReplayableReceiptRow);
  }

  ensureDraftDeliverable(input: {
    worker_id: string;
    swarm_id?: string;
    start_oid?: string | null;
    source_oid?: string | null;
    target_ref?: string | null;
    reason?: string | null;
    expected_open_id?: string | null;
    expected_state?: DeliverableState | null;
    onConflict?: "preserve" | "reject";
  }): WorkerDeliverableRecord {
    return this.runAtomic(() => {
      const worker = this.requireWorkerById(input.worker_id, input.swarm_id);
      const open = this.getOpenDeliverable(worker.id);

      if (input.expected_open_id !== undefined) {
        const actualId = open?.id ?? null;
        if (actualId !== input.expected_open_id) {
          throw new Error(
            `Deliverable CAS conflict for worker '${worker.id}': expected open id '${input.expected_open_id}', found '${actualId}'.`,
          );
        }
      }
      if (input.expected_state !== undefined) {
        const actualState = open?.state ?? null;
        if (actualState !== input.expected_state) {
          throw new Error(
            `Deliverable CAS conflict for worker '${worker.id}': expected state '${input.expected_state}', found '${actualState}'.`,
          );
        }
      }

      const now = Date.now();
      if (open) {
        if (open.state === "draft") {
          const nextStartOid = open.start_oid ?? input.start_oid ?? null;
          const nextSourceOid = input.source_oid !== undefined ? input.source_oid : open.source_oid;
          const nextTargetRef = input.target_ref !== undefined ? input.target_ref : open.target_ref;
          const nextReason = input.reason !== undefined ? input.reason : open.reason;
          this.db
            .prepare(
              `UPDATE worker_deliverables
               SET start_oid = ?, source_oid = ?, target_ref = ?, reason = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(nextStartOid, nextSourceOid, nextTargetRef, nextReason, now, open.id);
          return this.getDeliverableById(open.id)!;
        }
        if (input.onConflict === "reject") {
          throw new Error(
            `Cannot open draft deliverable for worker '${worker.id}' while revision #${open.revision_no} is in state '${open.state}'.`,
          );
        }
        return open;
      }

      const nextRev = this.nextDeliverableRevisionNo(worker.id);
      return this.insertDeliverableRow({
        swarm_id: worker.swarm_id,
        worker_id: worker.id,
        revision_no: nextRev,
        state: "draft",
        start_oid: input.start_oid ?? null,
        source_oid: input.source_oid ?? null,
        target_ref: input.target_ref ?? null,
        submit_seq: null,
        review_epoch: 1,
        created_at: now,
        updated_at: now,
        closed_at: null,
        reason: input.reason ?? null,
      });
    });
  }

  submitDeliverableRevision(input: {
    worker_id: string;
    swarm_id?: string;
    source_oid: string;
    start_oid?: string | null;
    target_ref?: string | null;
    submit_seq?: number | null;
    reason?: string | null;
  }): WorkerDeliverableRecord {
    const sourceOid = input.source_oid.trim();
    if (!sourceOid) {
      throw new Error("submitDeliverableRevision requires a non-empty source_oid.");
    }
    return this.runAtomic(() => {
      const worker = this.requireWorkerById(input.worker_id, input.swarm_id);
      const open = this.getOpenDeliverable(worker.id);
      const now = Date.now();

      let inheritedOpen: WorkerDeliverableRecord | null = null;
      if (open) {
        if (open.origin === "backfill") {
          this.db
            .prepare(
              `UPDATE worker_deliverables
               SET state = 'superseded',
                   closed_at = ?,
                   updated_at = ?,
                   reason = COALESCE(?, reason, 'superseded_backfill_by_live_submission')
               WHERE id = ? AND state IN ('draft','submitted','changes_requested','approved')`,
            )
            .run(now, now, input.reason ?? null, open.id);
        } else {
          inheritedOpen = open;
          if (open.state === "draft") {
            this.db
              .prepare(
                `UPDATE worker_deliverables
                 SET state = 'submitted',
                     source_oid = ?,
                     start_oid = COALESCE(start_oid, ?),
                     target_ref = COALESCE(?, target_ref),
                     submit_seq = COALESCE(?, submit_seq),
                     reason = COALESCE(?, reason),
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(
                sourceOid,
                input.start_oid ?? null,
                input.target_ref ?? null,
                input.submit_seq ?? null,
                input.reason ?? null,
                now,
                open.id,
              );
            return this.getDeliverableById(open.id)!;
          }

          if (sameOid(open.source_oid, sourceOid)) {
            const nextState: DeliverableState = open.state === "approved" ? "approved" : "submitted";
            const nextEpoch = open.state === "changes_requested" ? open.review_epoch + 1 : open.review_epoch;
            this.db
              .prepare(
                `UPDATE worker_deliverables
                 SET state = ?,
                     review_epoch = ?,
                     target_ref = COALESCE(?, target_ref),
                     submit_seq = COALESCE(?, submit_seq),
                     reason = COALESCE(?, reason),
                     updated_at = ?
                 WHERE id = ?`,
              )
              .run(
                nextState,
                nextEpoch,
                input.target_ref ?? null,
                input.submit_seq ?? null,
                input.reason ?? null,
                now,
                open.id,
              );
            return this.getDeliverableById(open.id)!;
          }

          this.db
            .prepare(
              `UPDATE worker_deliverables
               SET state = 'superseded',
                   closed_at = ?,
                   updated_at = ?,
                   reason = COALESCE(?, reason, 'superseded_by_new_revision')
               WHERE id = ? AND state IN ('submitted','changes_requested','approved')`,
            )
            .run(now, now, input.reason ?? null, open.id);
        }
      }

      const nextRev = this.nextDeliverableRevisionNo(worker.id);
      return this.insertDeliverableRow({
        swarm_id: worker.swarm_id,
        worker_id: worker.id,
        revision_no: nextRev,
        state: "submitted",
        start_oid: input.start_oid ?? inheritedOpen?.start_oid ?? null,
        source_oid: sourceOid,
        target_ref: input.target_ref ?? inheritedOpen?.target_ref ?? null,
        submit_seq: input.submit_seq ?? null,
        review_epoch: 1,
        origin: "live",
        created_at: now,
        updated_at: now,
        closed_at: null,
        reason: input.reason ?? null,
      });
    });
  }

  closeEmptyDraftToMerged(input: {
    worker_id: string;
    swarm_id?: string;
    current_oid: string;
    reason?: string | null;
  }): { closedDraft: WorkerDeliverableRecord | null; mergedDeliverable: WorkerDeliverableRecord | null } {
    const currentOid = input.current_oid?.trim();
    if (!currentOid) {
      throw new Error(
        "closeEmptyDraftToMerged requires a non-empty current_oid proving workspace HEAD matches the latest merged commit.",
      );
    }
    return this.runAtomic(() => {
      const worker = this.requireWorkerById(input.worker_id, input.swarm_id);
      const latestMerged = this.getLatestMergedDeliverable(worker.id);
      const open = this.getOpenDeliverable(worker.id);

      if (!latestMerged || !latestMerged.source_oid) {
        throw new Error(`No merged deliverable with source_oid exists for worker '${worker.id}' to revert to.`);
      }
      if (!sameOid(currentOid, latestMerged.source_oid)) {
        throw new Error(
          `Current OID '${currentOid}' does not match latest merged OID '${latestMerged.source_oid}'.`,
        );
      }

      if (!open) {
        return { closedDraft: null, mergedDeliverable: latestMerged };
      }

      if (open.state !== "draft") {
        throw new Error(
          `Cannot close non-draft deliverable '${open.id}' (state '${open.state}') as an empty draft.`,
        );
      }
      if (open.source_oid && !sameOid(open.source_oid, latestMerged.source_oid)) {
        throw new Error(
          `Cannot close draft '${open.id}' as empty: draft source_oid '${open.source_oid}' differs from latest merged OID '${latestMerged.source_oid}'.`,
        );
      }

      const now = Date.now();
      this.db
        .prepare(
          `UPDATE worker_deliverables
           SET state = 'discarded',
               closed_at = ?,
               updated_at = ?,
               reason = COALESCE(?, reason, 'reverted_to_merged')
           WHERE id = ? AND state = 'draft'`,
        )
        .run(now, now, input.reason ?? null, open.id);

      return {
        closedDraft: this.getDeliverableById(open.id)!,
        mergedDeliverable: latestMerged,
      };
    });
  }

  recordDeliveryReview(input: {
    id?: string;
    swarm_id?: string;
    deliverable_id: string;
    assignment_id?: string | null;
    reviewed_oid: string;
    review_epoch: number;
    decision: "pass" | "fail";
    reviewer_worker_id: string;
    turn_id?: string | null;
    board_seq?: number | null;
    sandbox_tier?: SandboxTier | null;
    verification_json?: string | null;
    created_at?: number;
    forceAppliedToState?: boolean;
  }): {
    review: WorkerDeliveryReviewRecord;
    deliverable: WorkerDeliverableRecord;
    appliedToDeliverableState: boolean;
  } {
    const reviewedOid = input.reviewed_oid.trim();
    if (!reviewedOid) {
      throw new Error("recordDeliveryReview requires a non-empty reviewed_oid.");
    }
    return this.runAtomic(() => {
      const deliverable = this.getDeliverableById(input.deliverable_id);
      if (!deliverable) {
        throw new Error(`Deliverable '${input.deliverable_id}' not found.`);
      }
      if (input.swarm_id !== undefined && deliverable.swarm_id !== input.swarm_id) {
        throw new Error(`Deliverable '${deliverable.id}' does not belong to swarm '${input.swarm_id}'.`);
      }
      const reviewer = this.requireWorkerById(input.reviewer_worker_id, deliverable.swarm_id);
      if (reviewer.id === deliverable.worker_id) {
        throw new Error("Reviewer cannot review their own deliverable.");
      }
      if (deliverable.state === "draft") {
        throw new Error(`Cannot record review against draft deliverable '${deliverable.id}'.`);
      }
      if (!deliverable.source_oid || !sameOid(deliverable.source_oid, reviewedOid)) {
        throw new Error(
          `Review OID '${reviewedOid}' does not match deliverable '${deliverable.id}' source_oid '${deliverable.source_oid ?? "(none)"}'.`,
        );
      }
      if (deliverable.review_epoch !== input.review_epoch) {
        throw new Error(
          `Review epoch ${input.review_epoch} does not match deliverable '${deliverable.id}' review_epoch ${deliverable.review_epoch}.`,
        );
      }

      const isLiveCall = input.forceAppliedToState !== false;
      const boardMsg =
        input.board_seq != null
          ? normalizeRow<{ seq: number; swarm_id: string; turn_id: string | null }>(
              this.db.prepare(`SELECT seq, swarm_id, turn_id FROM board_messages WHERE seq = ?`).get(input.board_seq),
            )
          : null;
      if (boardMsg && boardMsg.swarm_id !== deliverable.swarm_id) {
        throw new Error(
          `Board message seq ${input.board_seq} belongs to swarm '${boardMsg.swarm_id}', not '${deliverable.swarm_id}'.`,
        );
      }

      const checkTurnNotAborted = (turnId: string | null | undefined): void => {
        if (!turnId) return;
        const turnRow = normalizeRow<{ status: string }>(
          this.db.prepare(`SELECT status FROM turns WHERE id = ?`).get(turnId),
        );
        if (turnRow && (turnRow.status === "cancelled" || turnRow.status === "failed")) {
          throw new Error(`Conflicting delivery review: turn '${turnId}' has status '${turnRow.status}'.`);
        }
      };

      if (isLiveCall) {
        checkTurnNotAborted(input.turn_id);
        checkTurnNotAborted(boardMsg?.turn_id);
        if (boardMsg?.turn_id && input.turn_id != null && input.turn_id !== boardMsg.turn_id) {
          throw new Error(
            `Conflicting delivery review at board_seq ${input.board_seq}: turn_id '${input.turn_id}' does not match board message turn_id '${boardMsg.turn_id}'.`,
          );
        }
      }

      const effectiveTurnId = input.turn_id ?? boardMsg?.turn_id ?? null;
      const effectiveTurn = effectiveTurnId
        ? normalizeRow<TurnRecord>(this.db.prepare(`SELECT * FROM turns WHERE id = ?`).get(effectiveTurnId))
        : null;
      const effectiveAssignmentId = isLiveCall
        ? (input.assignment_id ?? effectiveTurn?.assignment_id ?? null)
        : (input.assignment_id ?? null);

      let assignment: WorkerAssignmentRecord | null = null;
      if (effectiveAssignmentId != null) {
        assignment = normalizeRow<WorkerAssignmentRecord>(
          this.db.prepare(`SELECT * FROM worker_assignments WHERE id = ?`).get(effectiveAssignmentId),
        );
        if (!assignment) {
          throw new Error(`Assignment '${effectiveAssignmentId}' not found.`);
        }
        if (assignment.swarm_id !== deliverable.swarm_id) {
          throw new Error(
            `Assignment '${assignment.id}' belongs to swarm '${assignment.swarm_id}', not '${deliverable.swarm_id}'.`,
          );
        }
        if (assignment.worker_id !== reviewer.id) {
          throw new Error(
            `Assignment '${assignment.id}' belongs to worker '${assignment.worker_id}', not reviewer '${reviewer.id}'.`,
          );
        }
        if (assignment.target_deliverable_id !== null && assignment.target_deliverable_id !== deliverable.id) {
          throw new Error(
            `Assignment '${assignment.id}' targets deliverable '${assignment.target_deliverable_id}', not '${deliverable.id}'.`,
          );
        }
      }

      if (isLiveCall && input.board_seq != null) {
        if (deliverable.submit_seq != null && input.board_seq < deliverable.submit_seq) {
          throw new Error(
            `Conflicting delivery review at board_seq ${input.board_seq}: predates deliverable submit_seq ${deliverable.submit_seq}.`,
          );
        }
        if (assignment && assignment.trigger_seq != null && input.board_seq < assignment.trigger_seq) {
          throw new Error(
            `Conflicting delivery review at board_seq ${input.board_seq}: predates assignment trigger_seq ${assignment.trigger_seq}.`,
          );
        }
      }

      const isTurnOwnedByAssignment = (
        turnId: string | null | undefined,
        claimingAsg: WorkerAssignmentRecord | null,
      ): boolean => {
        if (!claimingAsg || !turnId) return true;
        const otherAssignedTurnHit = this.db
          .prepare(`SELECT id FROM worker_assignments WHERE swarm_id = ? AND result_turn_id = ? AND id <> ? LIMIT 1`)
          .get(deliverable.swarm_id, turnId, claimingAsg.id);
        if (otherAssignedTurnHit) {
          return false;
        }
        const claimingTurn = normalizeRow<TurnRecord>(
          this.db.prepare(`SELECT * FROM turns WHERE id = ?`).get(turnId),
        );
        if (!claimingTurn) return true;
        if (
          claimingTurn.swarm_id !== claimingAsg.swarm_id ||
          claimingTurn.worker_name !== reviewer.name ||
          (claimingAsg.trigger_seq != null &&
            claimingTurn.trigger_seq != null &&
            claimingTurn.trigger_seq !== claimingAsg.trigger_seq)
        ) {
          return false;
        }
        if (claimingTurn.assignment_id != null) {
          // Explicit assignment binding on turn eliminates same-millisecond ambiguity.
          return claimingTurn.assignment_id === claimingAsg.id;
        }
        // Without explicit assignment_id, reject turns started/ended before assignment creation,
        // and reject same-millisecond turns whenever any earlier assignment exists for this worker.
        if (
          claimingTurn.started_at < claimingAsg.created_at ||
          (claimingTurn.ended_at != null && claimingTurn.ended_at < claimingAsg.created_at)
        ) {
          return false;
        }
        if (claimingTurn.started_at <= claimingAsg.created_at && claimingAsg.result_turn_id !== turnId) {
          const competingPriorAsg = this.db
            .prepare(
              `SELECT 1 FROM worker_assignments
               WHERE swarm_id = ? AND worker_id = ? AND id <> ?
                 AND (
                   generation < ?
                   OR (
                     generation = ?
                     AND rowid < (SELECT rowid FROM worker_assignments WHERE id = ?)
                   )
                 )
               LIMIT 1`,
            )
            .get(
              claimingAsg.swarm_id,
              claimingAsg.worker_id,
              claimingAsg.id,
              claimingAsg.generation,
              claimingAsg.generation,
              claimingAsg.id,
            );
          if (competingPriorAsg) {
            return false;
          }
        }
        return true;
      };

      if (input.board_seq != null) {
        const existingBySeq = normalizeRow<WorkerDeliveryReviewRecord>(
          this.db
            .prepare(`SELECT * FROM worker_delivery_reviews WHERE board_seq = ?`)
            .get(input.board_seq),
        );
        if (existingBySeq) {
          if (isLiveCall) {
            checkTurnNotAborted(existingBySeq.turn_id);
          }
          let parsedVer: { backfill?: boolean; unpinned?: boolean } | null = null;
          if (existingBySeq.verification_json) {
            try {
              parsedVer = JSON.parse(existingBySeq.verification_json) as { backfill?: boolean; unpinned?: boolean };
            } catch {
              parsedVer = null;
            }
          }
          const oldDeliv =
            existingBySeq.deliverable_id === deliverable.id
              ? deliverable
              : this.getDeliverableById(existingBySeq.deliverable_id);
          const referencedByMerge = Boolean(
            this.db.prepare(`SELECT 1 FROM worker_merges WHERE review_id = ? LIMIT 1`).get(existingBySeq.id),
          );
          const originTurnId = existingBySeq.turn_id ?? boardMsg?.turn_id ?? null;
          const matchesTurnOwnership =
            originTurnId == null || (input.turn_id != null && input.turn_id === originTurnId);
          const turnBelongsToClaimingAssignment = isTurnOwnedByAssignment(
            originTurnId ?? input.turn_id ?? null,
            assignment,
          );
          const matchesEpoch = parsedVer?.unpinned === true || existingBySeq.review_epoch === deliverable.review_epoch;
          const afterSubmitSeq = deliverable.submit_seq == null || input.board_seq >= deliverable.submit_seq;
          const afterTriggerSeq =
            !assignment || assignment.trigger_seq == null || input.board_seq >= assignment.trigger_seq;
          const canUpgradeBackfillPlaceholder = Boolean(
            isLiveCall &&
              assignment &&
              parsedVer?.backfill === true &&
              existingBySeq.assignment_id === null &&
              existingBySeq.applied_to_state === 0 &&
              !referencedByMerge &&
              matchesTurnOwnership &&
              turnBelongsToClaimingAssignment &&
              matchesEpoch &&
              afterSubmitSeq &&
              afterTriggerSeq &&
              oldDeliv &&
              oldDeliv.worker_id === deliverable.worker_id &&
              existingBySeq.swarm_id === deliverable.swarm_id &&
              existingBySeq.reviewer_worker_id === reviewer.id &&
              existingBySeq.decision === input.decision &&
              (existingBySeq.deliverable_id === deliverable.id
                ? sameOid(existingBySeq.reviewed_oid, reviewedOid) || parsedVer?.unpinned === true
                : oldDeliv.origin === "backfill" &&
                  (isPlaceholderOid(existingBySeq.reviewed_oid) ||
                    oidsMatchOrPrefix(existingBySeq.reviewed_oid, reviewedOid))),
          );

          if (canUpgradeBackfillPlaceholder && assignment) {
            const canAdvanceState = this.evaluateReviewCanAdvanceState({
              deliverable,
              reviewerId: reviewer.id,
              assignment,
              boardSeq: input.board_seq,
              forceAppliedToState: input.forceAppliedToState,
            });
            if (!canAdvanceState) {
              // Invalidated/superseded assignment cannot claim or strip a backfill placeholder.
              return { review: existingBySeq, deliverable, appliedToDeliverableState: false };
            }
            const upgradeAt = input.created_at ?? Date.now();
            this.db
              .prepare(
                `UPDATE worker_delivery_reviews
                 SET deliverable_id = ?,
                     assignment_id = ?,
                     reviewed_oid = ?,
                     review_epoch = ?,
                     turn_id = COALESCE(turn_id, ?),
                     applied_to_state = 1,
                     verification_json = ?
                 WHERE id = ?`,
              )
              .run(
                deliverable.id,
                assignment.id,
                reviewedOid,
                input.review_epoch,
                input.turn_id ?? boardMsg?.turn_id ?? null,
                input.verification_json ?? null,
                existingBySeq.id,
              );
            if (
              oldDeliv &&
              oldDeliv.id !== deliverable.id &&
              oldDeliv.origin === "backfill" &&
              (oldDeliv.state === "draft" ||
                oldDeliv.state === "submitted" ||
                oldDeliv.state === "changes_requested" ||
                oldDeliv.state === "approved") &&
              !this.db.prepare(`SELECT 1 FROM worker_merges WHERE deliverable_id = ?`).get(oldDeliv.id)
            ) {
              this.db
                .prepare(
                  `UPDATE worker_deliverables
                   SET state = 'superseded',
                       closed_at = COALESCE(closed_at, ?),
                       updated_at = ?,
                       reason = 'backfill_superseded_by_live_review'
                   WHERE id = ?`,
                )
                .run(upgradeAt, upgradeAt, oldDeliv.id);
            }
            const nextState: DeliverableState = input.decision === "pass" ? "approved" : "changes_requested";
            this.db
              .prepare(`UPDATE worker_deliverables SET state = ?, updated_at = ? WHERE id = ?`)
              .run(nextState, Math.max(upgradeAt, deliverable.updated_at), deliverable.id);
            const upgradedReview = normalizeRow<WorkerDeliveryReviewRecord>(
              this.db.prepare(`SELECT * FROM worker_delivery_reviews WHERE id = ?`).get(existingBySeq.id),
            )!;
            return {
              review: upgradedReview,
              deliverable: this.getDeliverableById(deliverable.id)!,
              appliedToDeliverableState: true,
            };
          }

          if (
            !(parsedVer?.backfill === true && existingBySeq.assignment_id === null && assignment !== null) &&
            !(existingBySeq.turn_id != null && input.turn_id != null && input.turn_id !== existingBySeq.turn_id) &&
            existingBySeq.deliverable_id === deliverable.id &&
            sameOid(existingBySeq.reviewed_oid, reviewedOid) &&
            existingBySeq.review_epoch === input.review_epoch &&
            existingBySeq.decision === input.decision &&
            existingBySeq.reviewer_worker_id === reviewer.id
          ) {
            return { review: existingBySeq, deliverable, appliedToDeliverableState: false };
          }
          throw new Error(`Conflicting delivery review already recorded for board_seq ${input.board_seq}.`);
        }
      }

      if (isLiveCall && assignment && !isTurnOwnedByAssignment(input.turn_id ?? boardMsg?.turn_id ?? null, assignment)) {
        throw new Error(
          `Conflicting delivery review: turn '${input.turn_id ?? boardMsg?.turn_id}' does not belong to assignment '${assignment.id}'.`,
        );
      }

      const canAdvanceState = this.evaluateReviewCanAdvanceState({
        deliverable,
        reviewerId: reviewer.id,
        assignment,
        boardSeq: input.board_seq,
        forceAppliedToState: input.forceAppliedToState,
      });

      const id = input.id ?? `rev-${crypto.randomUUID().slice(0, 12)}`;
      const createdAt = input.created_at ?? Date.now();
      const appliedToStateInt = canAdvanceState ? 1 : 0;
      this.db
        .prepare(
          `INSERT INTO worker_delivery_reviews (
             id, swarm_id, deliverable_id, assignment_id, reviewed_oid, review_epoch,
             decision, reviewer_worker_id, turn_id, board_seq, applied_to_state, sandbox_tier,
             verification_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          deliverable.swarm_id,
          deliverable.id,
          effectiveAssignmentId,
          reviewedOid,
          input.review_epoch,
          input.decision,
          reviewer.id,
          effectiveTurnId,
          input.board_seq ?? null,
          appliedToStateInt,
          input.sandbox_tier ?? null,
          input.verification_json ?? null,
          createdAt,
        );

      const review = normalizeRow<WorkerDeliveryReviewRecord>(
        this.db.prepare(`SELECT * FROM worker_delivery_reviews WHERE id = ?`).get(id),
      )!;

      if (canAdvanceState) {
        const nextState: DeliverableState = input.decision === "pass" ? "approved" : "changes_requested";
        this.db
          .prepare(`UPDATE worker_deliverables SET state = ?, updated_at = ? WHERE id = ?`)
          .run(nextState, Math.max(createdAt, deliverable.updated_at), deliverable.id);
      }

      return {
        review,
        deliverable: this.getDeliverableById(deliverable.id)!,
        appliedToDeliverableState: canAdvanceState,
      };
    });
  }

  private evaluateReviewCanAdvanceState(input: {
    deliverable: WorkerDeliverableRecord;
    reviewerId: string;
    assignment: WorkerAssignmentRecord | null;
    boardSeq: number | null | undefined;
    forceAppliedToState?: boolean;
  }): boolean {
    const { deliverable, reviewerId, assignment, boardSeq, forceAppliedToState } = input;
    const isOpen =
      deliverable.state === "submitted" ||
      deliverable.state === "changes_requested" ||
      deliverable.state === "approved";
    if (forceAppliedToState === false || !isOpen) {
      return false;
    }
    if (assignment) {
      if (assignment.state !== "active") {
        return false;
      }
      const newerAssignmentHit = this.db
        .prepare(
          `SELECT 1 AS hit FROM worker_assignments a
           WHERE a.swarm_id = ?
             AND a.state IN ('active', 'completed')
             AND (
               (a.worker_id = ? AND a.generation > ?)
               OR (
                 a.target_deliverable_id = ?
                 AND a.generation > 0
                 AND a.rowid > (SELECT rowid FROM worker_assignments WHERE id = ?)
               )
             )
           LIMIT 1`,
        )
        .get(deliverable.swarm_id, reviewerId, assignment.generation, deliverable.id, assignment.id);
      const newerAssignedReviewHit = this.db
        .prepare(
          `SELECT 1 AS hit FROM worker_delivery_reviews r
           JOIN worker_assignments a ON a.id = r.assignment_id
           WHERE r.deliverable_id = ? AND r.review_epoch = ? AND r.applied_to_state = 1
             AND a.generation > 0
             AND a.rowid > (SELECT rowid FROM worker_assignments WHERE id = ?)
           LIMIT 1`,
        )
        .get(deliverable.id, deliverable.review_epoch, assignment.id);
      if (newerAssignmentHit || newerAssignedReviewHit) {
        return false;
      }
    }
    if (boardSeq != null) {
      const newerSeqReviewHit = this.db
        .prepare(
          `SELECT 1 AS hit FROM worker_delivery_reviews
           WHERE deliverable_id = ? AND review_epoch = ? AND applied_to_state = 1 AND board_seq > ?
           LIMIT 1`,
        )
        .get(deliverable.id, deliverable.review_epoch, boardSeq);
      if (newerSeqReviewHit) {
        return false;
      }
    }
    return true;
  }

  recordDeliverableMerge(input: {
    id?: string;
    swarm_id?: string;
    worker_id: string;
    deliverable_id: string;
    repo_key: string;
    target_ref: string;
    source_oid: string;
    target_before_oid: string;
    merge_oid: string;
    parent1_oid: string;
    parent2_oid: string;
    review_id?: string | null;
    board_seq?: number | null;
    op_id?: string | null;
    origin?: string;
    evidence_quality?: "verified" | "reachable_only" | "legacy_inferred";
    created_at?: number;
  }): { deliverable: WorkerDeliverableRecord; merge: WorkerMergeRecord; created: boolean } {
    const repoKey = input.repo_key.trim();
    const targetRef = input.target_ref.trim();
    const sourceOid = input.source_oid.trim();
    const targetBeforeOid = input.target_before_oid.trim();
    const mergeOid = input.merge_oid.trim();
    const parent1Oid = input.parent1_oid.trim();
    const parent2Oid = input.parent2_oid.trim();
    if (!repoKey || !targetRef || !sourceOid || !targetBeforeOid || !mergeOid || !parent1Oid || !parent2Oid) {
      throw new Error("recordDeliverableMerge requires non-empty repo_key, target_ref, and commit OIDs.");
    }
    if (!sameOid(parent1Oid, targetBeforeOid)) {
      throw new Error(
        `Merge parent1_oid '${parent1Oid}' does not match target_before_oid '${targetBeforeOid}'.`,
      );
    }
    if (!sameOid(parent2Oid, sourceOid)) {
      throw new Error(`Merge parent2_oid '${parent2Oid}' does not match source_oid '${sourceOid}'.`);
    }

    return this.runAtomic(() => {
      const deliverable = this.getDeliverableById(input.deliverable_id);
      if (!deliverable) {
        throw new Error(`Deliverable '${input.deliverable_id}' not found.`);
      }
      const worker = this.requireWorkerById(input.worker_id, input.swarm_id ?? deliverable.swarm_id);
      if (deliverable.worker_id !== worker.id) {
        throw new Error(`Deliverable '${deliverable.id}' does not belong to worker '${worker.id}'.`);
      }
      if (deliverable.source_oid && !sameOid(deliverable.source_oid, sourceOid)) {
        throw new Error(
          `Deliverable '${deliverable.id}' source_oid '${deliverable.source_oid}' does not match merge source_oid '${sourceOid}'.`,
        );
      }

      if (input.review_id) {
        const review = normalizeRow<WorkerDeliveryReviewRecord>(
          this.db.prepare(`SELECT * FROM worker_delivery_reviews WHERE id = ?`).get(input.review_id),
        );
        if (!review || review.deliverable_id !== deliverable.id) {
          throw new Error(`Review '${input.review_id}' does not belong to deliverable '${deliverable.id}'.`);
        }
        const reviewOidMatches =
          sameOid(review.reviewed_oid, sourceOid) ||
          (input.origin === "backfill" &&
            SHORT_OR_FULL_HEX_OID_RE.test(review.reviewed_oid.trim()) &&
            oidsMatchOrPrefix(review.reviewed_oid, sourceOid));
        if (!reviewOidMatches) {
          throw new Error(
            `Review '${input.review_id}' reviewed_oid '${review.reviewed_oid}' does not match merge source_oid '${sourceOid}'.`,
          );
        }
        if (review.decision !== "pass") {
          throw new Error(
            `Cannot merge deliverable '${deliverable.id}' with non-passing review '${review.id}' (decision '${review.decision}').`,
          );
        }
        if (review.review_epoch !== deliverable.review_epoch) {
          throw new Error(
            `Cannot merge deliverable '${deliverable.id}' with stale review '${review.id}' from review_epoch ${review.review_epoch} (current is ${deliverable.review_epoch}).`,
          );
        }
        if (review.applied_to_state !== 1) {
          throw new Error(
            `Cannot merge deliverable '${deliverable.id}' with ineffective audit-only review '${review.id}' (applied_to_state=${review.applied_to_state ?? 0}).`,
          );
        }
        if (review.assignment_id) {
          const reviewAssignment = normalizeRow<WorkerAssignmentRecord>(
            this.db.prepare(`SELECT * FROM worker_assignments WHERE id = ?`).get(review.assignment_id),
          );
          if (
            reviewAssignment &&
            (reviewAssignment.state === "superseded" || reviewAssignment.state === "aborted")
          ) {
            throw new Error(
              `Cannot merge deliverable '${deliverable.id}' with review '${review.id}' from invalidated assignment '${reviewAssignment.id}' (${reviewAssignment.state}).`,
            );
          }
        }
        if (review.turn_id) {
          const reviewTurn = normalizeRow<{ id: string; status: string }>(
            this.db.prepare(`SELECT id, status FROM turns WHERE id = ?`).get(review.turn_id),
          );
          if (!reviewTurn || reviewTurn.status !== "completed") {
            throw new Error(
              `Cannot merge deliverable '${deliverable.id}' with review '${review.id}' whose turn '${review.turn_id}' has status '${reviewTurn?.status ?? "missing"}' (expected 'completed').`,
            );
          }
        }
      }

      const existingByDel = normalizeRow<WorkerMergeRecord>(
        this.db.prepare(`SELECT * FROM worker_merges WHERE deliverable_id = ?`).get(deliverable.id),
      );
      if (existingByDel) {
        if (
          existingByDel.repo_key === repoKey &&
          sameOid(existingByDel.merge_oid, mergeOid) &&
          sameOid(existingByDel.source_oid, sourceOid) &&
          sameOid(existingByDel.target_before_oid, targetBeforeOid)
        ) {
          if (deliverable.state !== "merged") {
            const now = Date.now();
            this.db
              .prepare(
                `UPDATE worker_deliverables
                 SET state = 'merged', target_ref = ?, closed_at = COALESCE(closed_at, ?), updated_at = ?
                 WHERE id = ?`,
              )
              .run(targetRef, existingByDel.created_at, now, deliverable.id);
          }
          return {
            deliverable: this.getDeliverableById(deliverable.id)!,
            merge: existingByDel,
            created: false,
          };
        }
        throw new Error(`Deliverable '${deliverable.id}' already has a different merge record '${existingByDel.merge_oid}'.`);
      }

      const existingByOid = normalizeRow<WorkerMergeRecord>(
        this.db
          .prepare(`SELECT * FROM worker_merges WHERE repo_key = ? AND merge_oid = ?`)
          .get(repoKey, mergeOid),
      );
      if (existingByOid) {
        throw new Error(
          `Merge OID '${mergeOid}' in repo '${repoKey}' is already recorded for deliverable '${existingByOid.deliverable_id}'.`,
        );
      }

      if (deliverable.state !== "submitted" && deliverable.state !== "approved") {
        throw new Error(
          `Cannot record merge for deliverable '${deliverable.id}' in state '${deliverable.state}'.`,
        );
      }

      const id = input.id ?? `mrg-${crypto.randomUUID().slice(0, 12)}`;
      const createdAt = input.created_at ?? Date.now();
      this.db
        .prepare(
          `INSERT INTO worker_merges (
             id, swarm_id, worker_id, deliverable_id, repo_key, target_ref,
             source_oid, target_before_oid, merge_oid, parent1_oid, parent2_oid,
             review_id, board_seq, op_id, origin, evidence_quality, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          deliverable.swarm_id,
          worker.id,
          deliverable.id,
          repoKey,
          targetRef,
          sourceOid,
          targetBeforeOid,
          mergeOid,
          parent1Oid,
          parent2Oid,
          input.review_id ?? null,
          input.board_seq ?? null,
          input.op_id ?? null,
          input.origin ?? "engine",
          input.evidence_quality ?? "verified",
          createdAt,
        );

      this.db
        .prepare(
          `UPDATE worker_deliverables
           SET state = 'merged',
               source_oid = COALESCE(source_oid, ?),
               target_ref = ?,
               closed_at = COALESCE(closed_at, ?),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(sourceOid, targetRef, createdAt, Math.max(createdAt, deliverable.updated_at), deliverable.id);

      const merge = normalizeRow<WorkerMergeRecord>(
        this.db.prepare(`SELECT * FROM worker_merges WHERE id = ?`).get(id),
      )!;
      return {
        deliverable: this.getDeliverableById(deliverable.id)!,
        merge,
        created: true,
      };
    });
  }

  disposeOpenDeliverable(input: {
    worker_id: string;
    swarm_id?: string;
    state: "superseded" | "discarded";
    reason?: string | null;
    expected_open_id?: string | null;
  }): WorkerDeliverableRecord | null {
    if (input.state !== "superseded" && input.state !== "discarded") {
      throw new Error(`disposeOpenDeliverable only accepts 'superseded' or 'discarded', got '${input.state}'.`);
    }
    return this.runAtomic(() => {
      const worker = this.requireWorkerById(input.worker_id, input.swarm_id);
      const open = this.getOpenDeliverable(worker.id);
      if (input.expected_open_id !== undefined && (open?.id ?? null) !== input.expected_open_id) {
        throw new Error(
          `Deliverable CAS conflict for worker '${worker.id}': expected open id '${input.expected_open_id}', found '${open?.id ?? null}'.`,
        );
      }
      if (!open) return null;

      const now = Date.now();
      this.db
        .prepare(
          `UPDATE worker_deliverables
           SET state = ?,
               closed_at = ?,
               updated_at = ?,
               reason = COALESCE(?, reason)
           WHERE id = ? AND state IN ('draft','submitted','changes_requested','approved')`,
        )
        .run(input.state, now, now, input.reason ?? null, open.id);
      return this.getDeliverableById(open.id)!;
    });
  }

  openWorkerAssignment(input: {
    id?: string;
    swarm_id?: string;
    worker_id: string;
    generation?: number;
    target_deliverable_id?: string | null;
    trigger_seq?: number | null;
    supersede_open?: boolean;
  }): WorkerAssignmentRecord {
    return this.runAtomic(() => {
      const worker = this.requireWorkerById(input.worker_id, input.swarm_id);
      if (input.target_deliverable_id) {
        const target = this.getDeliverableById(input.target_deliverable_id);
        if (!target || target.swarm_id !== worker.swarm_id) {
          throw new Error(
            `Target deliverable '${input.target_deliverable_id}' not found in swarm '${worker.swarm_id}'.`,
          );
        }
      }

      const now = Date.now();
      if (input.supersede_open !== false) {
        this.db
          .prepare(
            `UPDATE worker_assignments
             SET state = 'superseded', updated_at = ?
             WHERE worker_id = ? AND state = 'active'`,
          )
          .run(now, worker.id);
      } else {
        const active = normalizeRow<{ id: string }>(
          this.db
            .prepare(`SELECT id FROM worker_assignments WHERE worker_id = ? AND state = 'active' LIMIT 1`)
            .get(worker.id),
        );
        if (active) {
          throw new Error(`Worker '${worker.id}' already has active assignment '${active.id}'.`);
        }
      }

      const generation =
        input.generation !== undefined
          ? input.generation
          : Math.max(
              1,
              Number(
                normalizeRow<{ next_gen: number }>(
                  this.db
                    .prepare(
                      `SELECT COALESCE(MAX(generation), 0) + 1 AS next_gen FROM worker_assignments WHERE worker_id = ?`,
                    )
                    .get(worker.id),
                )?.next_gen ?? 1,
              ),
            );

      const id = input.id ?? `asg-${crypto.randomUUID().slice(0, 12)}`;
      this.db
        .prepare(
          `INSERT INTO worker_assignments (
             id, swarm_id, worker_id, generation, target_deliverable_id, trigger_seq,
             state, result_kind, result_seq, result_turn_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          worker.swarm_id,
          worker.id,
          generation,
          input.target_deliverable_id ?? null,
          input.trigger_seq ?? null,
          now,
          now,
        );
      return normalizeRow<WorkerAssignmentRecord>(
        this.db.prepare(`SELECT * FROM worker_assignments WHERE id = ?`).get(id),
      )!;
    });
  }

  completeWorkerAssignment(input: {
    assignment_id: string;
    state?: "completed" | "superseded" | "aborted";
    result_kind?: string | null;
    result_seq?: number | null;
    result_turn_id?: string | null;
  }): WorkerAssignmentRecord {
    return this.runAtomic(() => {
      const existing = normalizeRow<WorkerAssignmentRecord>(
        this.db.prepare(`SELECT * FROM worker_assignments WHERE id = ?`).get(input.assignment_id),
      );
      if (!existing) {
        throw new Error(`Assignment '${input.assignment_id}' not found.`);
      }
      const nextState = input.state ?? "completed";
      if (existing.state !== "active") {
        if (
          existing.state === nextState &&
          existing.result_kind === (input.result_kind ?? null) &&
          existing.result_seq === (input.result_seq ?? null) &&
          existing.result_turn_id === (input.result_turn_id ?? null)
        ) {
          return existing;
        }
        throw new Error(
          `Cannot transition assignment '${existing.id}' from '${existing.state}' to '${nextState}'.`,
        );
      }

      const now = Date.now();
      this.db
        .prepare(
          `UPDATE worker_assignments
           SET state = ?, result_kind = ?, result_seq = ?, result_turn_id = ?, updated_at = ?
           WHERE id = ? AND state = 'active'`,
        )
        .run(
          nextState,
          input.result_kind ?? null,
          input.result_seq ?? null,
          input.result_turn_id ?? null,
          now,
          existing.id,
        );
      return normalizeRow<WorkerAssignmentRecord>(
        this.db.prepare(`SELECT * FROM worker_assignments WHERE id = ?`).get(existing.id),
      )!;
    });
  }

  abortOpenAssignments(
    swarmId: string,
    options?: {
      worker_id?: string;
      state?: "aborted" | "superseded";
      result_kind?: string | null;
    },
  ): number {
    const nextState = options?.state ?? "aborted";
    const resultKind = options?.result_kind ?? null;
    const now = Date.now();
    if (options?.worker_id) {
      const res = this.db
        .prepare(
          `UPDATE worker_assignments
           SET state = ?, result_kind = COALESCE(?, result_kind), updated_at = ?
           WHERE swarm_id = ? AND worker_id = ? AND state = 'active'`,
        )
        .run(nextState, resultKind, now, swarmId, options.worker_id);
      return Number(res.changes ?? 0);
    }
    const res = this.db
      .prepare(
        `UPDATE worker_assignments
         SET state = ?, result_kind = COALESCE(?, result_kind), updated_at = ?
         WHERE swarm_id = ? AND state = 'active'`,
      )
      .run(nextState, resultKind, now, swarmId);
    return Number(res.changes ?? 0);
  }

  listSwarmAssignments(
    swarmId: string,
    options?: { worker_id?: string; state?: AssignmentState },
  ): WorkerAssignmentRecord[] {
    const clauses = ["swarm_id = ?"];
    const params: string[] = [swarmId];
    if (options?.worker_id) {
      clauses.push("worker_id = ?");
      params.push(options.worker_id);
    }
    if (options?.state) {
      clauses.push("state = ?");
      params.push(options.state);
    }
    return normalizeRows<WorkerAssignmentRecord>(
      this.db
        .prepare(
          `SELECT * FROM worker_assignments WHERE ${clauses.join(" AND ")} ORDER BY generation ASC, created_at ASC, id ASC`,
        )
        .all(...params),
    );
  }

  setSwarmClosingState(swarmId: string, closingState: "open" | "closing" | "closed"): SwarmRecord {
    return this.runAtomic(() => {
      const swarm = this.getSwarm(swarmId);
      if (!swarm) throw new Error(`Swarm '${swarmId}' not found.`);
      this.db
        .prepare(`UPDATE swarms SET closing_state = ?, updated_at = ? WHERE id = ?`)
        .run(closingState, Date.now(), swarmId);
      return this.getSwarm(swarmId)!;
    });
  }

  setSwarmGcState(
    swarmId: string,
    gcStatus: WorktreeGcStatus,
    gcPending?: unknown[] | string | null,
  ): SwarmRecord {
    return this.runAtomic(() => {
      const swarm = this.getSwarm(swarmId);
      if (!swarm) throw new Error(`Swarm '${swarmId}' not found.`);
      let pendingJson: string | null;
      if (gcPending === undefined) {
        pendingJson = gcStatus === "pending_manual" ? (swarm.gc_pending_json ?? null) : null;
      } else if (gcPending === null) {
        pendingJson = null;
      } else if (typeof gcPending === "string") {
        pendingJson = gcPending;
      } else {
        pendingJson = JSON.stringify(gcPending);
      }
      this.db
        .prepare(`UPDATE swarms SET gc_status = ?, gc_pending_json = ?, updated_at = ? WHERE id = ?`)
        .run(gcStatus, pendingJson, Date.now(), swarmId);
      return this.getSwarm(swarmId)!;
    });
  }

  incrementSwarmGeneration(swarmId: string): SwarmRecord {
    return this.runAtomic(() => {
      const swarm = this.getSwarm(swarmId);
      if (!swarm) throw new Error(`Swarm '${swarmId}' not found.`);
      this.db
        .prepare(`UPDATE swarms SET run_generation = COALESCE(run_generation, 1) + 1, updated_at = ? WHERE id = ?`)
        .run(Date.now(), swarmId);
      return this.getSwarm(swarmId)!;
    });
  }

  backfillHistoricalLifecycle(
    swarmId: string,
    gitResolver?: HistoricalGitResolver,
  ): LifecycleBackfillResult {
    return this.runAtomic(() => {
      const swarm = this.getSwarm(swarmId);
      if (!swarm) throw new Error(`Swarm '${swarmId}' not found.`);

      const result: LifecycleBackfillResult = {
        seats_backfilled: 0,
        deliverables_backfilled: 0,
        reviews_backfilled: 0,
        merges_backfilled: 0,
        assignments_backfilled: 0,
      };

      const workers = this.listWorkers(swarmId);
      const workerByName = new Map(workers.map((w) => [w.name, w]));
      const preExistingOpenIds = new Map<string, string>();
      for (const worker of workers) {
        const open = this.getOpenDeliverable(worker.id);
        if (open) preExistingOpenIds.set(worker.id, open.id);
      }
      const edges = this.listDispatchEdges(swarmId, 5000);
      const messages = this.readBoardMessages({ swarm_id: swarmId, since: 0, limit: 10000 });
      const events = this.collectHistoricalLifecycleEvents(workerByName, edges, messages);
      const reviewByTurnId = new Map<string, WorkerDeliveryReviewRecord>();
      const resolveMergeFn =
        typeof gitResolver === "function" ? gitResolver : gitResolver?.resolveMerge;

      for (const ev of events) {
        if (ev.kind === "review") {
          this.backfillHistoricalReviewEvent(swarm, ev, preExistingOpenIds, reviewByTurnId, result);
        } else {
          this.backfillHistoricalMergeEvent(swarm, ev, preExistingOpenIds, resolveMergeFn, result);
        }
      }

      this.backfillHistoricalReadonlyAssignments(swarmId, workers, messages, reviewByTurnId, result);
      this.backfillHistoricalSeats(swarm, workers, result);
      return result;
    });
  }

  private collectHistoricalLifecycleEvents(
    workerByName: Map<string, WorkerRecord>,
    edges: DispatchEdgeRecord[],
    messages: BoardMessage[],
  ): Array<
    | {
        kind: "review";
        author: WorkerRecord;
        reviewer: WorkerRecord;
        decision: "pass" | "fail";
        reviewedOid: string | null;
        boardSeq: number | null;
        turnId: string | null;
        edgeId: number | null;
        createdAt: number;
      }
    | {
        kind: "merge";
        author: WorkerRecord;
        mergedCommitHint: string | null;
        boardSeq: number | null;
        edge?: DispatchEdgeRecord;
        boardMessage?: BoardMessage;
        createdAt: number;
      }
  > {
    const msgBySeq = new Map(messages.map((m) => [m.seq, m]));
    const events: Array<
      | {
          kind: "review";
          author: WorkerRecord;
          reviewer: WorkerRecord;
          decision: "pass" | "fail";
          reviewedOid: string | null;
          boardSeq: number | null;
          turnId: string | null;
          edgeId: number | null;
          createdAt: number;
        }
      | {
          kind: "merge";
          author: WorkerRecord;
          mergedCommitHint: string | null;
          boardSeq: number | null;
          edge?: DispatchEdgeRecord;
          boardMessage?: BoardMessage;
          createdAt: number;
        }
    > = [];
    const seenReviewSeqs = new Set<number>();
    const seenMergeSeqs = new Set<number>();

    for (const msg of messages) {
      if (msg.tag !== "review_pass" && msg.tag !== "review_fail") continue;
      const reviewer = workerByName.get(msg.sender);
      if (!reviewer) continue;
      const matchingEdge = edges.find((e) => e.seq === msg.seq && e.kind === msg.tag);
      const signals = parseMessageSignals(msg.text);
      const authorName =
        matchingEdge?.to_node ??
        reviewer.review_of ??
        signals.mentions.find((name) => workerByName.has(name) && name !== reviewer.name) ??
        null;
      const author = authorName ? workerByName.get(authorName) : undefined;
      if (!author || author.id === reviewer.id) continue;
      seenReviewSeqs.add(msg.seq);
      events.push({
        kind: "review",
        author,
        reviewer,
        decision: msg.tag === "review_pass" ? "pass" : "fail",
        reviewedOid: extractReviewedCommitFromText(msg.text),
        boardSeq: msg.seq,
        turnId: msg.turn_id,
        edgeId: matchingEdge?.id ?? null,
        createdAt: msg.created_at,
      });
    }

    for (const edge of edges) {
      if (edge.kind !== "review_pass" && edge.kind !== "review_fail") continue;
      if (edge.seq != null && seenReviewSeqs.has(edge.seq)) continue;
      const reviewer = workerByName.get(edge.from_node);
      const author = workerByName.get(edge.to_node);
      if (!reviewer || !author || reviewer.id === author.id) continue;
      const msg = edge.seq != null ? msgBySeq.get(edge.seq) : undefined;
      events.push({
        kind: "review",
        author,
        reviewer,
        decision: edge.kind === "review_pass" ? "pass" : "fail",
        reviewedOid: msg ? extractReviewedCommitFromText(msg.text) : null,
        boardSeq: edge.seq ?? null,
        turnId: edge.turn_id ?? msg?.turn_id ?? null,
        edgeId: edge.id,
        createdAt: edge.created_at,
      });
    }

    for (const edge of edges) {
      if (edge.kind !== "merge") continue;
      let meta: { ok?: boolean; merged_commit?: string | null } | null = null;
      if (edge.meta_json) {
        try {
          meta = JSON.parse(edge.meta_json) as { ok?: boolean; merged_commit?: string | null };
        } catch {
          meta = null;
        }
      }
      if (meta?.ok === false) continue;
      if (meta?.ok === undefined && edge.label && (edge.label.includes("冲突") || edge.label.includes("受阻"))) {
        continue;
      }
      const author = workerByName.get(edge.from_node);
      if (!author) continue;
      const boardMessage = edge.seq != null ? msgBySeq.get(edge.seq) : undefined;
      const rawCommit = typeof meta?.merged_commit === "string" ? meta.merged_commit.trim() : "";
      let mergedCommitHint = SHORT_OR_FULL_HEX_OID_RE.test(rawCommit) ? rawCommit : null;
      if (!mergedCommitHint && edge.label) {
        const labelMatch = edge.label.match(/\b([a-f0-9]{7,64})\b/i)?.[1];
        if (labelMatch && SHORT_OR_FULL_HEX_OID_RE.test(labelMatch)) {
          mergedCommitHint = labelMatch;
        }
      }
      if (!mergedCommitHint && boardMessage) {
        const msgMatch = boardMessage.text.match(/\(([a-f0-9]{7,64})\)/i)?.[1];
        if (msgMatch && SHORT_OR_FULL_HEX_OID_RE.test(msgMatch)) {
          mergedCommitHint = msgMatch;
        }
      }
      const hasExplicitOk = meta?.ok === true;
      const hasMergedBoardMsg = Boolean(boardMessage && boardMessage.text.trimStart().startsWith("[merged]"));
      if (!hasExplicitOk && !hasMergedBoardMsg && !mergedCommitHint) {
        continue;
      }
      if (edge.seq != null) seenMergeSeqs.add(edge.seq);
      events.push({
        kind: "merge",
        author,
        mergedCommitHint,
        boardSeq: edge.seq ?? null,
        edge,
        boardMessage,
        createdAt: edge.created_at,
      });
    }

    for (const msg of messages) {
      if (seenMergeSeqs.has(msg.seq)) continue;
      if (msg.sender !== "coordinator" || !msg.text.trimStart().startsWith("[merged]")) continue;
      const sig = parseMessageSignals(msg.text);
      const authorName = sig.mentions.find((name) => workerByName.has(name));
      const author = authorName ? workerByName.get(authorName) : undefined;
      if (!author) continue;
      const msgMatch = msg.text.match(/\(([a-f0-9]{7,64})\)/i)?.[1];
      const mergedCommitHint = msgMatch && SHORT_OR_FULL_HEX_OID_RE.test(msgMatch) ? msgMatch : null;
      events.push({
        kind: "merge",
        author,
        mergedCommitHint,
        boardSeq: msg.seq,
        boardMessage: msg,
        createdAt: msg.created_at,
      });
    }

    events.sort((a, b) => {
      if (a.boardSeq != null && b.boardSeq != null && a.boardSeq !== b.boardSeq) {
        return a.boardSeq - b.boardSeq;
      }
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      if (a.kind === b.kind) return 0;
      return a.kind === "review" ? -1 : 1;
    });
    return events;
  }

  private backfillHistoricalReviewEvent(
    swarm: SwarmRecord,
    ev: {
      author: WorkerRecord;
      reviewer: WorkerRecord;
      decision: "pass" | "fail";
      reviewedOid: string | null;
      boardSeq: number | null;
      turnId: string | null;
      edgeId: number | null;
      createdAt: number;
    },
    preExistingOpenIds: Map<string, string>,
    reviewByTurnId: Map<string, WorkerDeliveryReviewRecord>,
    result: LifecycleBackfillResult,
  ): void {
    if (ev.boardSeq != null) {
      const existingBySeq = normalizeRow<WorkerDeliveryReviewRecord>(
        this.db.prepare(`SELECT * FROM worker_delivery_reviews WHERE board_seq = ?`).get(ev.boardSeq),
      );
      if (existingBySeq) {
        if (ev.turnId) reviewByTurnId.set(ev.turnId, existingBySeq);
        return;
      }
    } else if (ev.edgeId != null) {
      const existingByEdge = normalizeRow<WorkerDeliveryReviewRecord>(
        this.db
          .prepare(
            `SELECT * FROM worker_delivery_reviews
             WHERE swarm_id = ? AND verification_json LIKE ? LIMIT 1`,
          )
          .get(swarm.id, `%"backfill_edge_id":${ev.edgeId}%`),
      );
      if (existingByEdge) {
        if (ev.turnId) reviewByTurnId.set(ev.turnId, existingByEdge);
        return;
      }
    }

    const defaultTargetRef = swarm.base_branch ? `refs/heads/${swarm.base_branch}` : "HEAD";
    const existingDeliverables = this.listWorkerDeliverables(ev.author.id);
    const open = this.getOpenDeliverable(ev.author.id);
    const preExistingOpenId = preExistingOpenIds.get(ev.author.id);

    // Unpinned historical review (no commit SHA): always archive in closed 'superseded' backfill record
    // with applied_to_state = 0; never create an open 'approved'/'submitted' placeholder or touch live rows.
    if (ev.reviewedOid === null) {
      const legacyOid = `legacy-review-${ev.boardSeq ?? ev.edgeId ?? crypto.randomUUID().slice(0, 8)}`;
      let legacyDeliverable = existingDeliverables.find(
        (d) => d.origin === "backfill" && d.source_oid === legacyOid,
      );
      if (!legacyDeliverable) {
        legacyDeliverable = this.insertDeliverableRow({
          swarm_id: swarm.id,
          worker_id: ev.author.id,
          revision_no: this.nextDeliverableRevisionNo(ev.author.id),
          state: "superseded",
          start_oid: null,
          source_oid: legacyOid,
          target_ref: defaultTargetRef,
          submit_seq: ev.boardSeq,
          review_epoch: 1,
          origin: "backfill",
          created_at: ev.createdAt,
          updated_at: ev.createdAt,
          closed_at: ev.createdAt,
          reason: "backfill_unpinned_review",
        });
        result.deliverables_backfilled += 1;
      }
      const recorded = this.recordDeliveryReview({
        swarm_id: swarm.id,
        deliverable_id: legacyDeliverable.id,
        reviewed_oid: legacyOid,
        review_epoch: legacyDeliverable.review_epoch,
        decision: ev.decision,
        reviewer_worker_id: ev.reviewer.id,
        turn_id: ev.turnId,
        board_seq: ev.boardSeq,
        verification_json: JSON.stringify({
          backfill: true,
          unpinned: true,
          ...(ev.edgeId != null ? { backfill_edge_id: ev.edgeId } : {}),
        }),
        created_at: ev.createdAt,
        forceAppliedToState: false,
      });
      if (ev.turnId) reviewByTurnId.set(ev.turnId, recorded.review);
      result.reviews_backfilled += 1;
      return;
    }

    const turnStatus = ev.turnId
      ? normalizeRow<{ status: string }>(this.db.prepare(`SELECT status FROM turns WHERE id = ?`).get(ev.turnId))
          ?.status ?? null
      : null;
    const isCancelledOrFailedTurn = turnStatus === "cancelled" || turnStatus === "failed";

    let target = existingDeliverables.find(
      (d) => !isPlaceholderOid(d.source_oid) && oidsMatchOrPrefix(d.source_oid, ev.reviewedOid),
    );
    let forceAuditOnly = isCancelledOrFailedTurn;

    if (!target) {
      const revNo = this.nextDeliverableRevisionNo(ev.author.id);
      const hasLiveOrPreExistingOpen = Boolean(
        open && (open.origin !== "backfill" || (preExistingOpenId && open.id === preExistingOpenId)),
      );

      if (hasLiveOrPreExistingOpen || isCancelledOrFailedTurn) {
        target = this.insertDeliverableRow({
          swarm_id: swarm.id,
          worker_id: ev.author.id,
          revision_no: revNo,
          state: "superseded",
          start_oid: null,
          source_oid: ev.reviewedOid,
          target_ref: defaultTargetRef,
          submit_seq: ev.boardSeq,
          review_epoch: 1,
          origin: "backfill",
          created_at: ev.createdAt,
          updated_at: ev.createdAt,
          closed_at: ev.createdAt,
          reason: isCancelledOrFailedTurn ? "backfill_cancelled_or_failed_turn" : "backfill_historical_revision",
        });
        forceAuditOnly = true;
        result.deliverables_backfilled += 1;
      } else {
        if (open && open.origin === "backfill") {
          this.db
            .prepare(
              `UPDATE worker_deliverables
               SET state = 'superseded', closed_at = ?, updated_at = ?, reason = COALESCE(reason, 'backfill_superseded_by_newer_revision')
               WHERE id = ? AND state IN ('draft','submitted','changes_requested','approved')`,
            )
            .run(ev.createdAt, ev.createdAt, open.id);
        }
        target = this.insertDeliverableRow({
          swarm_id: swarm.id,
          worker_id: ev.author.id,
          revision_no: revNo,
          state: "submitted",
          start_oid: null,
          source_oid: ev.reviewedOid,
          target_ref: defaultTargetRef,
          submit_seq: ev.boardSeq,
          review_epoch: 1,
          origin: "backfill",
          created_at: ev.createdAt,
          updated_at: ev.createdAt,
          closed_at: null,
          reason: "backfill_review",
        });
        result.deliverables_backfilled += 1;
      }
    } else if (target.origin !== "backfill") {
      // Strictly protect live deliverables: never increment review_epoch or mutate state during backfill.
      forceAuditOnly = true;
    } else if (
      target.state === "submitted" ||
      target.state === "changes_requested" ||
      target.state === "approved"
    ) {
      const existingReviewsInEpoch = this.db
        .prepare(
          `SELECT 1 FROM worker_delivery_reviews WHERE deliverable_id = ? AND review_epoch = ? LIMIT 1`,
        )
        .get(target.id, target.review_epoch);
      if (existingReviewsInEpoch) {
        const nextEpoch = target.review_epoch + 1;
        this.db
          .prepare(`UPDATE worker_deliverables SET review_epoch = ?, updated_at = ? WHERE id = ?`)
          .run(nextEpoch, ev.createdAt, target.id);
        target = this.getDeliverableById(target.id)!;
      }
    }

    const reviewedOid = target.source_oid ?? ev.reviewedOid;
    const verificationJson = JSON.stringify({
      backfill: true,
      ...(ev.edgeId != null ? { backfill_edge_id: ev.edgeId } : {}),
      commit_hint: ev.reviewedOid,
    });
    const recorded = this.recordDeliveryReview({
      swarm_id: swarm.id,
      deliverable_id: target.id,
      reviewed_oid: reviewedOid,
      review_epoch: target.review_epoch,
      decision: ev.decision,
      reviewer_worker_id: ev.reviewer.id,
      turn_id: ev.turnId,
      board_seq: ev.boardSeq,
      verification_json: verificationJson,
      created_at: ev.createdAt,
      forceAppliedToState: forceAuditOnly ? false : undefined,
    });
    if (ev.turnId) reviewByTurnId.set(ev.turnId, recorded.review);
    result.reviews_backfilled += 1;
  }

  private findMatchingBackfillPassReview(
    deliverableId: string,
    sourceOid: string,
    reviewEpoch?: number,
  ): WorkerDeliveryReviewRecord | null {
    const reviews = this.listDeliverableReviews(deliverableId);
    return (
      [...reviews]
        .reverse()
        .find(
          (r) =>
            r.decision === "pass" &&
            r.applied_to_state === 1 &&
            (reviewEpoch === undefined || r.review_epoch === reviewEpoch) &&
            SHORT_OR_FULL_HEX_OID_RE.test(r.reviewed_oid.trim()) &&
            oidsMatchOrPrefix(r.reviewed_oid, sourceOid),
        ) ?? null
    );
  }

  private backfillHistoricalMergeEvent(
    swarm: SwarmRecord,
    ev: {
      author: WorkerRecord;
      mergedCommitHint: string | null;
      boardSeq: number | null;
      edge?: DispatchEdgeRecord;
      boardMessage?: BoardMessage;
      createdAt: number;
    },
    preExistingOpenIds: Map<string, string>,
    resolveMergeFn:
      | ((input: {
          swarm: SwarmRecord;
          worker: WorkerRecord;
          mergedCommitHint: string | null;
          edge?: DispatchEdgeRecord;
          boardMessage?: BoardMessage;
        }) => HistoricalMergeResolution | null | undefined)
      | undefined,
    result: LifecycleBackfillResult,
  ): void {
    const repoKey = path.resolve(swarm.repo_root);
    const defaultTargetRef = swarm.base_branch ? `refs/heads/${swarm.base_branch}` : "HEAD";
    const backfillOpId = ev.edge
      ? `backfill:edge:${ev.edge.id}`
      : ev.boardMessage
        ? `backfill:msg:${ev.boardMessage.seq}`
        : null;
    const resolved = resolveMergeFn
      ? resolveMergeFn({
          swarm,
          worker: ev.author,
          mergedCommitHint: ev.mergedCommitHint,
          edge: ev.edge,
          boardMessage: ev.boardMessage,
        })
      : null;

    const existingDeliverables = this.listWorkerDeliverables(ev.author.id);
    const backfillDeliverables = existingDeliverables.filter((d) => d.origin === "backfill");
    const open = this.getOpenDeliverable(ev.author.id);
    const backfillOpen = open && open.origin === "backfill" ? open : null;
    const backfillOpenRealSource =
      backfillOpen && !isPlaceholderOid(backfillOpen.source_oid) ? backfillOpen.source_oid : null;

    let evidenceQuality: "verified" | "reachable_only" | "legacy_inferred";
    let mergeOid: string;
    let parent1Oid: string;
    let parent2Oid: string;
    let targetBeforeOid: string;
    let sourceOid: string;
    let targetRef: string;

    if (resolved && resolved.merge_oid?.trim()) {
      mergeOid = resolved.merge_oid.trim();
      targetRef = resolved.target_ref?.trim() || defaultTargetRef;
      if (resolved.evidence_quality === "verified" && resolved.parent1_oid && resolved.parent2_oid) {
        evidenceQuality = "verified";
        parent1Oid = resolved.parent1_oid.trim();
        parent2Oid = resolved.parent2_oid.trim();
        targetBeforeOid = (resolved.target_before_oid ?? parent1Oid).trim();
        sourceOid = (resolved.source_oid ?? parent2Oid).trim();
        if (!sameOid(parent1Oid, targetBeforeOid) || !sameOid(parent2Oid, sourceOid)) {
          evidenceQuality = "legacy_inferred";
          parent1Oid = targetBeforeOid;
          parent2Oid = sourceOid;
        }
      } else {
        evidenceQuality = resolved.evidence_quality === "verified" ? "reachable_only" : resolved.evidence_quality;
        sourceOid = (resolved.source_oid ?? resolved.parent2_oid ?? backfillOpenRealSource ?? `legacy-src:${mergeOid}`).trim();
        targetBeforeOid = (resolved.target_before_oid ?? resolved.parent1_oid ?? `legacy-before:${mergeOid}`).trim();
        parent1Oid = targetBeforeOid;
        parent2Oid = sourceOid;
      }
    } else {
      evidenceQuality = "legacy_inferred";
      mergeOid =
        ev.mergedCommitHint ??
        `legacy-merge:${ev.edge ? `edge-${ev.edge.id}` : `msg-${ev.boardMessage?.seq ?? ev.createdAt}`}`;
      const matchedPassDeliverable = [...backfillDeliverables]
        .reverse()
        .find((d) => d.state === "approved" && !isPlaceholderOid(d.source_oid));
      sourceOid = matchedPassDeliverable?.source_oid ?? backfillOpenRealSource ?? `legacy-src:${mergeOid}`;
      targetBeforeOid = `legacy-before:${mergeOid}`;
      parent1Oid = targetBeforeOid;
      parent2Oid = sourceOid;
      targetRef = defaultTargetRef;
    }

    const existingMerge =
      (backfillOpId
        ? normalizeRow<WorkerMergeRecord>(
            this.db
              .prepare(`SELECT * FROM worker_merges WHERE swarm_id = ? AND op_id = ?`)
              .get(swarm.id, backfillOpId),
          )
        : null) ??
      normalizeRow<WorkerMergeRecord>(
        this.db
          .prepare(`SELECT * FROM worker_merges WHERE repo_key = ? AND merge_oid = ?`)
          .get(repoKey, mergeOid),
      ) ??
      (ev.boardSeq != null
        ? normalizeRow<WorkerMergeRecord>(
            this.db
              .prepare(`SELECT * FROM worker_merges WHERE swarm_id = ? AND board_seq = ?`)
              .get(swarm.id, ev.boardSeq),
          )
        : null) ??
      (ev.mergedCommitHint
        ? normalizeRows<WorkerMergeRecord>(
            this.db
              .prepare(`SELECT * FROM worker_merges WHERE swarm_id = ? AND worker_id = ?`)
              .all(swarm.id, ev.author.id),
          ).find((m) => oidsMatchOrPrefix(m.merge_oid, mergeOid) || oidsMatchOrPrefix(m.merge_oid, ev.mergedCommitHint)) ??
          null
        : null);

    if (existingMerge) {
      const improvesEvidence =
        EVIDENCE_QUALITY_RANK[evidenceQuality] > EVIDENCE_QUALITY_RANK[existingMerge.evidence_quality] ||
        (isPlaceholderOid(existingMerge.parent1_oid) && !isPlaceholderOid(parent1Oid));
      if (improvesEvidence && !isPlaceholderOid(mergeOid)) {
        const collision = normalizeRow<{ id: string }>(
          this.db
            .prepare(`SELECT id FROM worker_merges WHERE repo_key = ? AND merge_oid = ? AND id <> ?`)
            .get(repoKey, mergeOid, existingMerge.id),
        );
        if (!collision) {
          const linkedDeliverable = this.getDeliverableById(existingMerge.deliverable_id);
          let targetDeliverableId = existingMerge.deliverable_id;
          let nextReviewId: string | null = null;

          const linkedMatches = Boolean(
            linkedDeliverable &&
              linkedDeliverable.origin === "backfill" &&
              (isPlaceholderOid(linkedDeliverable.source_oid) ||
                oidsMatchOrPrefix(linkedDeliverable.source_oid, sourceOid)),
          );

          if (linkedMatches && linkedDeliverable) {
            if (!sameOid(linkedDeliverable.source_oid, sourceOid)) {
              this.db
                .prepare(`UPDATE worker_deliverables SET source_oid = ?, target_ref = ?, updated_at = ? WHERE id = ?`)
                .run(sourceOid, targetRef, Date.now(), linkedDeliverable.id);
            }
            nextReviewId = this.findMatchingBackfillPassReview(linkedDeliverable.id, sourceOid)?.id ?? null;
          } else {
            // Resolved source_oid differs from previously bound deliverable (e.g. C1 vs C2) or linked row was live:
            // re-bind to a matching backfill deliverable for sourceOid and discard mismatched review_id.
            let candidate = backfillDeliverables.find(
              (d) =>
                d.id !== existingMerge.deliverable_id &&
                !isPlaceholderOid(d.source_oid) &&
                oidsMatchOrPrefix(d.source_oid, sourceOid) &&
                !this.db.prepare(`SELECT 1 FROM worker_merges WHERE deliverable_id = ?`).get(d.id),
            );
            if (candidate) {
              this.db
                .prepare(
                  `UPDATE worker_deliverables
                   SET state = 'merged', source_oid = ?, target_ref = ?, closed_at = COALESCE(closed_at, ?), updated_at = ?
                   WHERE id = ?`,
                )
                .run(sourceOid, targetRef, existingMerge.created_at, Date.now(), candidate.id);
            } else {
              candidate = this.insertDeliverableRow({
                swarm_id: swarm.id,
                worker_id: ev.author.id,
                revision_no: this.nextDeliverableRevisionNo(ev.author.id),
                state: "merged",
                start_oid: null,
                source_oid: sourceOid,
                target_ref: targetRef,
                submit_seq: ev.boardSeq,
                review_epoch: 1,
                origin: "backfill",
                created_at: ev.createdAt,
                updated_at: Date.now(),
                closed_at: existingMerge.created_at,
                reason: "backfill_merge_retargeted",
              });
              result.deliverables_backfilled += 1;
            }
            targetDeliverableId = candidate.id;
            nextReviewId = this.findMatchingBackfillPassReview(candidate.id, sourceOid)?.id ?? null;
            if (linkedDeliverable && linkedDeliverable.origin === "backfill" && linkedDeliverable.id !== targetDeliverableId) {
              this.db
                .prepare(
                  `UPDATE worker_deliverables
                   SET state = 'superseded', closed_at = COALESCE(closed_at, ?), updated_at = ?, reason = 'backfill_retargeted_after_git_resolution'
                   WHERE id = ?`,
                )
                .run(Date.now(), Date.now(), linkedDeliverable.id);
            }
          }

          this.db
            .prepare(
              `UPDATE worker_merges
               SET deliverable_id = ?, target_ref = ?, source_oid = ?, target_before_oid = ?, merge_oid = ?,
                   parent1_oid = ?, parent2_oid = ?, review_id = ?,
                   op_id = COALESCE(op_id, ?), evidence_quality = ?
               WHERE id = ?`,
            )
            .run(
              targetDeliverableId,
              targetRef,
              sourceOid,
              targetBeforeOid,
              mergeOid,
              parent1Oid,
              parent2Oid,
              nextReviewId,
              backfillOpId,
              evidenceQuality,
              existingMerge.id,
            );
        }
      }
      return;
    }

    // Only match/consume origin='backfill' deliverables; NEVER modify or borrow origin='live' deliverables.
    let deliverable = backfillDeliverables.find(
      (d) =>
        (d.state === "submitted" || d.state === "changes_requested" || d.state === "approved") &&
        !isPlaceholderOid(d.source_oid) &&
        oidsMatchOrPrefix(d.source_oid, sourceOid),
    );
    if (deliverable && deliverable.source_oid && !sameOid(deliverable.source_oid, sourceOid)) {
      this.db
        .prepare(`UPDATE worker_deliverables SET source_oid = ?, updated_at = ? WHERE id = ?`)
        .run(sourceOid, ev.createdAt, deliverable.id);
      deliverable = this.getDeliverableById(deliverable.id)!;
    }

    const preExistingOpenId = preExistingOpenIds.get(ev.author.id);
    const hasLiveOrPreExistingOpen = Boolean(
      open && (open.origin !== "backfill" || (preExistingOpenId && open.id === preExistingOpenId && deliverable?.id !== open.id)),
    );
    if (!deliverable && hasLiveOrPreExistingOpen) {
      // Preserve existing live/newer open deliverable (e.g. C2) and insert historical merge as closed 'merged'.
      deliverable = this.insertDeliverableRow({
        swarm_id: swarm.id,
        worker_id: ev.author.id,
        revision_no: this.nextDeliverableRevisionNo(ev.author.id),
        state: "merged",
        start_oid: null,
        source_oid: sourceOid,
        target_ref: targetRef,
        submit_seq: ev.boardSeq,
        review_epoch: 1,
        origin: "backfill",
        created_at: ev.createdAt,
        updated_at: ev.createdAt,
        closed_at: ev.createdAt,
        reason: "backfill_merge",
      });
      result.deliverables_backfilled += 1;

      const id = `mrg-${crypto.randomUUID().slice(0, 12)}`;
      this.db
        .prepare(
          `INSERT INTO worker_merges (
             id, swarm_id, worker_id, deliverable_id, repo_key, target_ref,
             source_oid, target_before_oid, merge_oid, parent1_oid, parent2_oid,
             review_id, board_seq, op_id, origin, evidence_quality, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'backfill', ?, ?)`,
        )
        .run(
          id,
          swarm.id,
          ev.author.id,
          deliverable.id,
          repoKey,
          targetRef,
          sourceOid,
          targetBeforeOid,
          mergeOid,
          parent1Oid,
          parent2Oid,
          ev.boardSeq,
          backfillOpId,
          evidenceQuality,
          ev.createdAt,
        );
      result.merges_backfilled += 1;
      return;
    }

    if (!deliverable) {
      if (backfillOpen) {
        this.db
          .prepare(
            `UPDATE worker_deliverables
             SET state = 'superseded', closed_at = ?, updated_at = ?, reason = COALESCE(reason, 'backfill_superseded_by_merge')
             WHERE id = ? AND state IN ('draft','submitted','changes_requested','approved')`,
          )
          .run(ev.createdAt, ev.createdAt, backfillOpen.id);
      }
      deliverable = this.insertDeliverableRow({
        swarm_id: swarm.id,
        worker_id: ev.author.id,
        revision_no: this.nextDeliverableRevisionNo(ev.author.id),
        state: "submitted",
        start_oid: null,
        source_oid: sourceOid,
        target_ref: targetRef,
        submit_seq: ev.boardSeq,
        review_epoch: 1,
        origin: "backfill",
        created_at: ev.createdAt,
        updated_at: ev.createdAt,
        closed_at: null,
        reason: "backfill_merge",
      });
      result.deliverables_backfilled += 1;
    } else if (deliverable.state === "changes_requested") {
      this.db
        .prepare(`UPDATE worker_deliverables SET state = 'submitted', updated_at = ? WHERE id = ?`)
        .run(ev.createdAt, deliverable.id);
      deliverable = this.getDeliverableById(deliverable.id)!;
    }

    const matchingReview = this.findMatchingBackfillPassReview(
      deliverable.id,
      deliverable.source_oid ?? sourceOid,
      deliverable.review_epoch,
    );

    this.recordDeliverableMerge({
      swarm_id: swarm.id,
      worker_id: ev.author.id,
      deliverable_id: deliverable.id,
      repo_key: repoKey,
      target_ref: targetRef,
      source_oid: deliverable.source_oid ?? sourceOid,
      target_before_oid: targetBeforeOid,
      merge_oid: mergeOid,
      parent1_oid: parent1Oid,
      parent2_oid: deliverable.source_oid ?? parent2Oid,
      review_id: matchingReview?.id ?? null,
      board_seq: ev.boardSeq,
      op_id: backfillOpId,
      origin: "backfill",
      evidence_quality: evidenceQuality,
      created_at: ev.createdAt,
    });
    result.merges_backfilled += 1;
  }

  private backfillHistoricalReadonlyAssignments(
    swarmId: string,
    workers: WorkerRecord[],
    messages: BoardMessage[],
    reviewByTurnId: Map<string, WorkerDeliveryReviewRecord>,
    result: LifecycleBackfillResult,
  ): void {
    for (const worker of workers) {
      const existingAssignments = this.listSwarmAssignments(swarmId, { worker_id: worker.id });
      const coveredTurnIds = new Set(
        existingAssignments.map((a) => a.result_turn_id).filter((id): id is string => Boolean(id)),
      );
      const turns = normalizeRows<TurnRecord>(
        this.db
          .prepare(`SELECT * FROM turns WHERE swarm_id = ? AND worker_name = ? ORDER BY started_at ASC, id ASC`)
          .all(swarmId, worker.name),
      );

      const orderedExisting = [...existingAssignments].sort(
        (a, b) => a.generation - b.generation || a.created_at - b.created_at,
      );
      const boundAssignmentIds = new Set<string>(
        orderedExisting.filter((a) => Boolean(a.result_turn_id)).map((a) => a.id),
      );
      const isReadonlyWorker = worker.role === "researcher" || worker.role === "verifier";
      const minGenRow = normalizeRow<{ min_gen: number }>(
        this.db
          .prepare(`SELECT COALESCE(MIN(generation), 1) AS min_gen FROM worker_assignments WHERE worker_id = ?`)
          .get(worker.id),
      );
      // Reserve generation >= 1 strictly for live openWorkerAssignment calls;
      // every backfilled historical audit row uses monotonically decrementing non-positive generations (0, -1, -2, ...).
      let nextBackfillGen = Math.min(0, Number(minGenRow?.min_gen ?? 1) - 1);

      type BackfillTurnCandidate = {
        turn: TurnRecord;
        deliverableId: string | null;
        assignmentState: AssignmentState;
        resultKind: WorkerAssignmentRecord["result_kind"];
        endedAt: number;
        resultSeq: number | null;
      };
      const unlinkedCandidates: BackfillTurnCandidate[] = [];

      // Pass 1: bind explicit assignment_id turns first so same-ms lexicographical turn ordering
      // never blocks Pass 2 backfill of genuinely unlinked turns in the same call.
      for (const turn of turns) {
        if (turn.status === "running") continue;
        if (!isReadonlyWorker && turn.mode !== "readonly") continue;
        if (coveredTurnIds.has(turn.id)) continue;

        const turnMsg = messages.find((m) => m.turn_id === turn.id && m.sender === worker.name);
        const linkedReview =
          reviewByTurnId.get(turn.id) ??
          normalizeRow<WorkerDeliveryReviewRecord>(
            this.db.prepare(`SELECT * FROM worker_delivery_reviews WHERE turn_id = ? LIMIT 1`).get(turn.id),
          );
        const assignmentState: AssignmentState = turn.status === "completed" ? "completed" : "aborted";
        const resultKind: WorkerAssignmentRecord["result_kind"] =
          turnMsg?.tag === "review_pass"
            ? "pass"
            : turnMsg?.tag === "review_fail"
              ? "fail"
              : turnMsg?.tag === "done"
                ? "done"
                : turnMsg?.tag === "blocked"
                  ? "blocked"
                  : turn.status === "completed"
                    ? "done"
                    : turn.status === "cancelled"
                      ? "cancelled"
                      : "failed";
        const endedAt = turn.ended_at ?? turn.started_at;
        const resultSeq = turnMsg?.seq ?? linkedReview?.board_seq ?? null;
        const deliverableId = linkedReview?.deliverable_id ?? null;

        if (turn.assignment_id != null) {
          const explicitTarget = orderedExisting.find((a) => a.id === turn.assignment_id);
          if (explicitTarget) {
            const noStateConflict =
              turn.status === "completed"
                ? explicitTarget.state !== "superseded" && explicitTarget.state !== "aborted"
                : explicitTarget.state !== "superseded";
            if (!boundAssignmentIds.has(explicitTarget.id) && !explicitTarget.result_turn_id && noStateConflict) {
              this.db
                .prepare(
                  `UPDATE worker_assignments
                   SET result_turn_id = ?,
                       result_kind = COALESCE(result_kind, ?),
                       result_seq = COALESCE(result_seq, ?),
                       target_deliverable_id = COALESCE(target_deliverable_id, ?)
                   WHERE id = ? AND result_turn_id IS NULL`,
                )
                .run(turn.id, resultKind, resultSeq, deliverableId, explicitTarget.id);
              boundAssignmentIds.add(explicitTarget.id);
            }
            coveredTurnIds.add(turn.id);
            continue;
          }
        }

        unlinkedCandidates.push({
          turn,
          deliverableId,
          assignmentState,
          resultKind,
          endedAt,
          resultSeq,
        });
      }

      // Pass 2: after all explicit assignment bindings have settled, backfill unlinked turns
      // only if no live/active assignment for this worker still awaits its own turn binding.
      const stillHasUnboundLiveAssignment = orderedExisting.some(
        (a) =>
          !boundAssignmentIds.has(a.id) &&
          !a.result_turn_id &&
          a.state !== "superseded" &&
          a.state !== "aborted",
      );
      if (!stillHasUnboundLiveAssignment) {
        for (const candidate of unlinkedCandidates) {
          const assignedGeneration = nextBackfillGen--;
          const id = `asg-${crypto.randomUUID().slice(0, 12)}`;
          this.db
            .prepare(
              `INSERT INTO worker_assignments (
                 id, swarm_id, worker_id, generation, target_deliverable_id, trigger_seq,
                 state, result_kind, result_seq, result_turn_id, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              id,
              swarmId,
              worker.id,
              assignedGeneration,
              candidate.deliverableId,
              candidate.turn.trigger_seq ?? null,
              candidate.assignmentState,
              candidate.resultKind,
              candidate.resultSeq,
              candidate.turn.id,
              candidate.turn.started_at,
              candidate.endedAt,
            );
          coveredTurnIds.add(candidate.turn.id);
          result.assignments_backfilled += 1;
        }
      }
    }
  }

  private backfillHistoricalSeats(
    swarm: SwarmRecord,
    workers: WorkerRecord[],
    result: LifecycleBackfillResult,
  ): void {
    for (const worker of workers) {
      if (this.getSeatLifecycle(worker.id)) continue;
      const seatState: SeatLifecycleState =
        worker.state === "killed" || swarm.status !== "active" ? "retired" : "active";
      const reason =
        worker.state === "killed"
          ? "legacy_killed_backfill"
          : swarm.status !== "active"
            ? "legacy_swarm_closed_backfill"
            : "legacy_active_backfill";
      this.db
        .prepare(
          `INSERT INTO worker_seat_lifecycle (
             worker_id, swarm_id, seat_state, replaced_by_worker_id, required_result, reason, actor, updated_at
           ) VALUES (?, ?, ?, NULL, 0, ?, 'backfill', ?)`,
        )
        .run(worker.id, swarm.id, seatState, reason, worker.updated_at);
      result.seats_backfilled += 1;
    }
  }

  private touchSwarm(swarmId: string): void {
    const now = Date.now();
    this.db.prepare(`UPDATE swarms SET updated_at = ? WHERE id = ?`).run(now, swarmId);
    this.db.prepare(`UPDATE teams SET updated_at = ? WHERE id = (SELECT team_id FROM swarms WHERE id = ?)`)
      .run(now, swarmId);
  }
}
