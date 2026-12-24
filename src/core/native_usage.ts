import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  NativeEvent,
  NativeHost,
  NativeHostOverview,
  NativeTotals,
  NativeUsage,
  NativeUsageInput,
} from "../shared/native.js";

const USAGE_SCOPES = new Set<NativeUsageInput["scope"]>([
  "request", "agent_exclusive", "agent_inclusive", "session_cumulative", "unknown",
]);

function nonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function tokens(u: NativeUsageInput): number | null {
  const input = nonNegative(u.input_tokens), output = nonNegative(u.output_tokens);
  return nonNegative(u.total_tokens) ?? (input !== null && output !== null ? input + output : null);
}

function combine(values: (number | null)[], cumulative: boolean): number | null {
  let result: number | null = null;
  for (const n of values) {
    if (n === null) continue;
    result = cumulative ? Math.max(result ?? 0, n) : (result ?? 0) + n;
  }
  return nonNegative(result);
}

// A cumulative exclusive snapshot and the request deltas describe the same
// work. Never add them, or combine input/output from two incomplete snapshots.
function usageParts(items: NativeUsageInput[]) {
  const snapshots = items.filter((u) => u.scope === "agent_exclusive");
  const requests = items.filter((u) => u.scope === "request");
  const included = items.filter((u) => u.scope === "agent_inclusive" || u.scope === "session_cumulative");
  const snapshot = combine(snapshots.map(tokens), true);
  const field = (key: keyof NativeUsageInput) => {
    const fromSnapshots = combine(snapshots.map((u) => nonNegative(u[key])), true);
    return fromSnapshots ?? combine(requests.map((u) => nonNegative(u[key])), false);
  };
  return {
    exclusive: snapshot ?? combine(requests.map(tokens), false),
    inclusive: combine(included.map(tokens), true), field,
    partial: snapshot === null && requests.some((u) => tokens(u) === null),
  };
}

/** Precision refers to observed events, not a guarantee that every hook ran. */
export function nativeUsage(events: readonly NativeEvent[]): NativeUsage {
  const seen = new Set<string>();
  const observed: NativeUsageInput[] = [], reported: NativeUsageInput[] = [];
  let gap = false;
  for (const event of events) {
    const usage = event.usage, hook = event.source === "host_hook";
    const valid = event.agent_id?.trim() && event.event_id?.trim() && usage && USAGE_SCOPES.has(usage.scope);
    if (hook && event.kind === "model_result" && (!valid || usage?.scope === "unknown")) gap = true;
    if (!valid || !usage) continue;
    const key = `${event.source}\0${event.event_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    (hook ? observed : reported).push(usage);
  }
  const trusted = usageParts(observed), self = usageParts(reported);
  const usage: NativeUsage = {
    known_tokens: trusted.exclusive,
    reported_tokens: trusted.exclusive === null ? self.exclusive : null,
    inclusive_tokens: trusted.inclusive ?? self.inclusive,
    accuracy: trusted.exclusive !== null ? (gap || trusted.partial ? "partial" : "exact")
      : self.exclusive !== null ? "reported" : "unknown",
  };
  for (const key of ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens", "credits", "cost_usd"] as const) {
    const value = trusted.field(key);
    if (value !== null) usage[key] = value;
  }
  const credits = self.field("credits"), cost = self.field("cost_usd");
  if (credits !== null) usage.reported_credits = credits;
  if (cost !== null) usage.reported_cost_usd = cost;
  return usage;
}

export function nativeTotals(usages: readonly NativeUsage[]): NativeTotals {
  let knownTokens = 0;
  let reportedTokens = 0;
  let hasKnown = false;
  let hasReported = false;
  let unknown = 0;
  let exact = 0;
  for (const usage of usages) {
    const known = nonNegative(usage.known_tokens);
    if (known === null) unknown += 1;
    else {
      hasKnown = true;
      knownTokens += known;
    }
    const reported = nonNegative(usage.reported_tokens);
    if (reported !== null) {
      hasReported = true;
      reportedTokens += reported;
    }
    if (usage.accuracy === "exact") exact += 1;
  }
  return {
    executions: usages.length,
    known_tokens: hasKnown ? knownTokens : null,
    unknown_exec_count: unknown,
    exact_exec_count: exact,
    reported_tokens: hasReported ? reportedTokens : null,
  };
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function dbIdentity(db: DatabaseSync): string | null {
  try {
    const row = db.prepare("PRAGMA database_list").all().find((entry) => entry.name === "main") as { file?: string } | undefined;
    return row?.file ? fs.realpathSync(row.file) : null;
  } catch {
    return null;
  }
}

// Narrow projection shared by the workbench and read-only peer summaries.
// Neither path needs prompts, tool content, message bodies or event summaries.
export function usageByExecution(db: DatabaseSync, host: NativeHost, swarmId?: string): Map<string, NativeUsage> {
  const result = new Map<string, NativeUsage>();
  // Early peer databases did not expose agent_id. A modern empty reservation
  // is not another child while an automatic observation awaits binding.
  const hasIdentity = db.prepare("SELECT 1 FROM pragma_table_info('native_executions') WHERE name='agent_id'").get();
  const rows = db.prepare(`
    SELECT x.id, n.event_id, n.source, n.created_at,
      CASE WHEN json_valid(n.payload) THEN length(trim(json_extract(n.payload,'$.agent_id'))) > 0 END AS attributed,
      CASE WHEN json_valid(n.payload) THEN json_extract(n.payload,'$.kind') END AS kind,
      CASE WHEN json_valid(n.payload) THEN json_extract(n.payload,'$.usage') END AS usage
    FROM native_executions x LEFT JOIN native_events n ON n.execution_id=x.id AND
      CASE WHEN json_valid(n.payload) THEN json_type(n.payload,'$.usage')='object'
        OR json_extract(n.payload,'$.kind')='model_result' END
    WHERE x.host=? AND x.origin<>'main' ${hasIdentity ? "AND x.agent_id IS NOT NULL AND x.agent_id NOT IN ('','__main__')" : ""} ${swarmId ? "AND x.swarm_id=?" : ""} ORDER BY x.id`)
    .iterate(host, ...(swarmId ? [swarmId] : []));
  let current: string | undefined, events: NativeEvent[] = [];
  for (const row of rows) {
    const id = String(row.id);
    if (current !== id) {
      if (current) result.set(current, nativeUsage(events));
      current = id;
      events = [];
    }
    if (row.source !== "host_hook" && row.source !== "self_report") continue;
    events.push({
      agent_id: row.attributed ? id : "", event_id: String(row.event_id ?? ""), source: row.source,
      kind: row.kind === "model_result" ? "model_result" : "model_request", created_at: Number(row.created_at),
      usage: typeof row.usage === "string" && row.usage.startsWith("{") ? JSON.parse(row.usage) : undefined,
    });
  }
  if (current) result.set(current, nativeUsage(events));
  return result;
}

function externalUsage(db: DatabaseSync): Pick<NativeHostOverview, "external_tokens" | "external_estimated_turns" | "external_turns"> {
  if (!tableExists(db, "usage_ledger")) return { external_tokens: null, external_estimated_turns: 0, external_turns: 0 };
  const row = db.prepare(`
    SELECT COUNT(*) AS turns, SUM(total_tokens) AS tokens,
      SUM(CASE WHEN accuracy = 'estimated' THEN 1 ELSE 0 END) AS estimated_turns
    FROM usage_ledger WHERE backend <> 'mock'
  `).get() as { turns?: number; tokens?: number | null; estimated_turns?: number } | undefined;
  const turns = Number(row?.turns) || 0;
  return {
    external_tokens: turns > 0 && row?.tokens !== null && row?.tokens !== undefined ? Number(row.tokens) || 0 : null,
    external_estimated_turns: Number(row?.estimated_turns) || 0,
    external_turns: turns,
  };
}

function summarizeDatabase(db: DatabaseSync, host: NativeHost, statusOnMissing: "legacy" | "unavailable"): NativeHostOverview {
  const nativePresent = tableExists(db, "native_executions") && tableExists(db, "native_events");
  const totals = nativeTotals(nativePresent ? [...usageByExecution(db, host).values()] : []);
  return {
    host,
    ...totals,
    status: nativePresent ? "ok" : statusOnMissing,
    ...externalUsage(db),
  };
}

/** Read the current host DB plus explicitly supplied peer DB paths, without creating or migrating any DB. */
export function nativeOverview(
  db: DatabaseSync,
  host: NativeHost,
  peers: Partial<Record<NativeHost, string>>,
  localUsage?: Map<string, NativeUsage>,
): NativeHostOverview[] {
  const unavailable = (host: NativeHost): NativeHostOverview => ({
    host, ...nativeTotals([]), status: "unavailable",
    external_tokens: null, external_estimated_turns: 0, external_turns: 0,
  });
  const currentIdentity = dbIdentity(db);
  const usedPaths = new Set<string>(currentIdentity ? [currentIdentity] : []);
  const result: NativeHostOverview[] = [localUsage ? {
    host, ...nativeTotals([...localUsage.values()]), status: "ok", ...externalUsage(db),
  } : summarizeDatabase(db, host, "legacy")];
  for (const [peerHost, rawPath] of Object.entries(peers) as Array<[NativeHost, string | undefined]>) {
    if (!rawPath || peerHost === host || !path.isAbsolute(rawPath)) continue;
    let canonical: string;
    try {
      canonical = fs.realpathSync(rawPath);
    } catch {
      result.push(unavailable(peerHost));
      continue;
    }
    if (usedPaths.has(canonical)) {
      result.push(unavailable(peerHost));
      continue;
    }
    usedPaths.add(canonical);
    let peerDb: DatabaseSync | null = null;
    try {
      peerDb = new DatabaseSync(canonical, { readOnly: true });
      result.push(summarizeDatabase(peerDb, peerHost, "legacy"));
    } catch {
      result.push(unavailable(peerHost));
    } finally {
      peerDb?.close();
    }
  }
  return result;
}
