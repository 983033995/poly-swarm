import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type {
  NativeAction, NativeControl, NativeEvent, NativeEventPage, NativeExecution, NativeHost, NativeObservation,
  NativeMessage, NativeMessageInput, NativeMessagePage, NativeSnapshot, NativeSource, NativeState,
} from "../shared/native.js";
import { isNativeMember, nativeHostLabel, requiresHostConfirmation, supportsNativeHooks } from "../shared/native.js";
import { nativeTotals, nativeUsage, usageByExecution } from "./native_usage.js";

export function isNativeHost(host: string): host is NativeHost {
  return host === "codex" || host === "antigravity" || host === "workbuddy" || host === "gemini-app";
}

// There is deliberately no corresponding workers/turns row. Dispatch, wakeups,
// approval grants, recovery and formal review must never act on a host thread.
export function initNativeTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS native_bindings (
      swarm_id TEXT PRIMARY KEY REFERENCES swarms(id) ON DELETE CASCADE,
      host TEXT NOT NULL, conversation_id TEXT NOT NULL, run_generation INTEGER NOT NULL,
      observing INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS native_reply_capture (
      swarm_id TEXT PRIMARY KEY REFERENCES native_bindings(swarm_id) ON DELETE CASCADE,
      run_generation INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS native_clear_capture AFTER UPDATE ON native_bindings
      WHEN NEW.observing=0 OR OLD.run_generation<>NEW.run_generation BEGIN
        DELETE FROM native_reply_capture WHERE swarm_id=OLD.swarm_id;
      END;
    CREATE TABLE IF NOT EXISTS native_reservations (
      swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL, run_generation INTEGER NOT NULL, fingerprint TEXT NOT NULL,
      execution_id TEXT, reason TEXT NOT NULL, PRIMARY KEY (swarm_id, request_id)
    );
    CREATE TABLE IF NOT EXISTS native_executions (
      id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      host TEXT NOT NULL, conversation_id TEXT NOT NULL, run_generation INTEGER NOT NULL,
      agent_id TEXT, parent_agent_id TEXT, name TEXT NOT NULL, staff_id TEXT,
      origin TEXT NOT NULL, source TEXT NOT NULL, state TEXT NOT NULL,
      requested_model TEXT, actual_model TEXT, started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, ended_at INTEGER,
      UNIQUE (swarm_id, run_generation, host, agent_id)
    );
    CREATE INDEX IF NOT EXISTS idx_native_agent ON native_executions(host, conversation_id, agent_id);
    CREATE TABLE IF NOT EXISTS native_events (
      execution_id TEXT NOT NULL REFERENCES native_executions(id) ON DELETE CASCADE,
      event_id TEXT NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY (execution_id, source, event_id)
    );
    CREATE TABLE IF NOT EXISTS native_messages (
      row_id INTEGER PRIMARY KEY, execution_id TEXT NOT NULL REFERENCES native_executions(id) ON DELETE CASCADE,
      source TEXT NOT NULL, event_id TEXT NOT NULL, turn_id TEXT, kind TEXT NOT NULL,
      body TEXT, trigger_seq INTEGER, created_at INTEGER NOT NULL,
      UNIQUE(execution_id, source, event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_native_messages_page ON native_messages(execution_id, row_id);
    CREATE TABLE IF NOT EXISTS native_controls (
      id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
      execution_id TEXT NOT NULL REFERENCES native_executions(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL, kind TEXT NOT NULL, message TEXT, state TEXT NOT NULL,
      created_at INTEGER NOT NULL, UNIQUE(swarm_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_native_controls_execution ON native_controls(execution_id);
    CREATE TRIGGER IF NOT EXISTS native_end_wave AFTER UPDATE OF status, run_generation ON swarms
      WHEN NEW.status <> 'active' OR OLD.run_generation <> NEW.run_generation BEGIN
        UPDATE native_bindings SET observing=0 WHERE swarm_id=NEW.id;
        UPDATE native_executions SET state='disconnected', updated_at=NEW.updated_at
          WHERE swarm_id=NEW.id AND state IN ('running','reserved');
      END;
    CREATE TRIGGER IF NOT EXISTS native_change_binding AFTER UPDATE ON session_bindings
      WHEN NEW.active_swarm_id IS NOT OLD.active_swarm_id OR NEW.repo_root IS NOT OLD.repo_root BEGIN
        UPDATE native_bindings SET observing=0 WHERE swarm_id=OLD.active_swarm_id AND conversation_id=OLD.conversation_id;
        UPDATE native_executions SET state='disconnected', updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
          WHERE swarm_id=OLD.active_swarm_id AND conversation_id=OLD.conversation_id AND state IN ('running','reserved');
      END;
    CREATE TRIGGER IF NOT EXISTS native_change_team_wave AFTER UPDATE OF active_swarm_id ON teams
      WHEN NEW.active_swarm_id IS NOT OLD.active_swarm_id BEGIN
        UPDATE native_bindings SET observing=0 WHERE swarm_id=OLD.active_swarm_id;
        UPDATE native_executions SET state='disconnected', updated_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
          WHERE swarm_id=OLD.active_swarm_id AND state IN ('running','reserved');
      END;
    CREATE TRIGGER IF NOT EXISTS native_reservation_guard BEFORE INSERT ON workers WHEN EXISTS (
      SELECT 1 FROM native_executions x JOIN swarms s ON s.id=x.swarm_id
      WHERE x.swarm_id=NEW.swarm_id AND x.run_generation=s.run_generation AND x.origin='delegated'
        AND (lower(x.name)=lower(NEW.name) OR x.staff_id=NEW.staff_id) AND x.state IN ('reserved','running','disconnected')
    ) BEGIN SELECT RAISE(ABORT, 'Native assignment already reserved; do not launch a duplicate CLI worker.'); END;
  `);
}

type Binding = { swarm_id: string; conversation_id: string; host: NativeHost; run_generation: number; repo_root: string; observing: number; capture_replies: number };
type Row = Omit<NativeExecution, "events" | "controls" | "usage" | "model_requests" | "tool_calls" | "event_count" | "next_before" | "highlights" | "message_calls" | "message_count"> & {
  swarm_id: string; conversation_id: string; run_generation: number;
};

function currentBinding(db: DatabaseSync, host: NativeHost, swarmId: string, conversationId?: string, cwd?: string, supportsCapture = true): Binding | null {
  const capture = supportsCapture ? `EXISTS (SELECT 1 FROM native_reply_capture c WHERE c.swarm_id=n.swarm_id AND c.run_generation=s.run_generation
    AND n.run_generation=s.run_generation AND n.observing=1)` : "0";
  const row = db.prepare(`SELECT s.id AS swarm_id, s.conversation_id, s.repo_root, s.run_generation,
      CASE WHEN n.run_generation=s.run_generation THEN n.observing ELSE 0 END AS observing,
      ${capture} AS capture_replies
    FROM swarms s JOIN session_bindings b ON b.conversation_id=s.conversation_id
    JOIN teams t ON t.id=s.team_id LEFT JOIN native_bindings n ON n.swarm_id=s.id
    WHERE s.id=? AND s.status='active' AND s.closing_state='open' AND t.status='active'
      AND t.active_swarm_id=s.id AND b.active_swarm_id=s.id AND b.team_id=t.id
      AND b.repo_root=s.repo_root AND t.repo_root=s.repo_root
      AND (n.host IS NULL OR (n.host=? AND n.conversation_id=s.conversation_id))`).get(swarmId, host);
  if (!row || (conversationId !== undefined && conversationId !== row.conversation_id)) return null;
  if (cwd !== undefined && !matchesRepo(cwd, String(row.repo_root))) return null;
  return { ...row, host } as Binding;
}

function matchesRepo(cwd: string, repo: string): boolean {
  try { return !!cwd && realpathSync(cwd) === realpathSync(repo); }
  catch { return false; } // No unverifiable fallback to a similarly named project.
}

/** All mutations except the independent hook process are called inside db.atomic. */
export function requireNativeBinding(db: DatabaseSync, host: NativeHost, swarmId: string, conversationId?: string, cwd?: string): Binding {
  const binding = currentBinding(db, host, swarmId, conversationId, cwd);
  if (!binding) throw new Error("Native operation requires the current matching host, conversation, repository and active wave.");
  return binding;
}

function bind(db: DatabaseSync, b: Binding, enabled: boolean): void {
  db.prepare(`INSERT INTO native_bindings(swarm_id,host,conversation_id,run_generation,observing)
    VALUES (?,?,?,?,?) ON CONFLICT(swarm_id) DO UPDATE SET run_generation=excluded.run_generation, observing=excluded.observing`)
    .run(b.swarm_id, b.host, b.conversation_id, b.run_generation, Number(enabled));
}

function insertExecution(db: DatabaseSync, b: Binding, origin: Row["origin"], name: string, agentId: string | null,
  model?: string, staffId?: string): string {
  const count = db.prepare("SELECT COUNT(*) AS n FROM native_executions WHERE swarm_id=?").get(b.swarm_id);
  if (Number(count?.n) >= 128) throw new Error("Native execution limit reached. Start a new wave.");
  const id = randomUUID(), now = Date.now();
  db.prepare(`INSERT INTO native_executions(id,swarm_id,host,conversation_id,run_generation,agent_id,name,
    staff_id,origin,source,state,requested_model,started_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, b.swarm_id, b.host, b.conversation_id, b.run_generation, agentId, name, staffId ?? null, origin,
      origin === "delegated" ? "self_report" : "host_hook", agentId ? "running" : "reserved", model ?? null, now, now);
  return id;
}

export function reserveNative(db: DatabaseSync, b: Binding, request: {
  request_id: string; name: string; model?: string; staff_id?: string; fingerprint: string; externalReason?: string;
}) {
  const old = db.prepare("SELECT * FROM native_reservations WHERE swarm_id=? AND request_id=?").get(b.swarm_id, request.request_id);
  if (old) {
    if (old.fingerprint !== request.fingerprint || old.run_generation !== b.run_generation) {
      throw new Error("Native request_id conflicts with an earlier reservation or generation.");
    }
    return { route: old.execution_id ? "native" : "external", should_delegate: false, execution_id: old.execution_id, reason: old.reason, replay: true };
  }
  bind(db, b, Boolean(b.observing));
  let id: string | null = null;
  if (!request.externalReason) {
    if (db.prepare("SELECT 1 FROM workers WHERE swarm_id=? AND (name=lower(?) OR staff_id=?)").get(b.swarm_id, request.name, request.staff_id ?? null)) {
      throw new Error("External worker already owns that assignment.");
    }
    id = insertExecution(db, b, "delegated", request.name, null, request.model, request.staff_id);
  }
  const reason = request.externalReason ?? "host_can_delegate";
  db.prepare("INSERT INTO native_reservations(swarm_id,request_id,run_generation,fingerprint,execution_id,reason) VALUES(?,?,?,?,?,?)")
    .run(b.swarm_id, request.request_id, b.run_generation, request.fingerprint, id, reason);
  return { route: id ? "native" : "external", should_delegate: Boolean(id), execution_id: id, reason, replay: false };
}

function nextState(state: NativeState, kind: NativeEvent["kind"]): NativeState {
  if (state === "completed" || state === "failed" || state === "cancelled") return state;
  if (kind === "completed" || kind === "failed" || kind === "cancelled" || kind === "stopped") return kind;
  if (state === "stopped" || state === "disconnected") return state;
  return kind === "disconnected" ? kind : "running";
}

// Keep bodies out of native_events: the dashboard, graph, board and token ledger all read that table.
export const MAX_NATIVE_TEXT = 16_000;
export function safeNativeText(text: string): boolean {
  return Boolean(text.trim()) && text.length <= MAX_NATIVE_TEXT &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|(?:\b|_)(?:bearer\s+\S+|(?:token|api[_-]?key|password|authorization|cookie|secret)["']?\s*[:=]|sk-[\w-]{16,}|gh[pousr]_[\w]{20,}|github_pat_\w+)|-----BEGIN [\w ]*PRIVATE KEY-----|<\/?(?:think|thinking|reasoning|analysis|system|developer|tool_result|tool_output)\b/i.test(text);
}

function recordEvent(db: DatabaseSync, b: Binding, event: NativeObservation & { summary?: string }, source: NativeSource,
  requestId?: string, message?: NativeMessageInput) {
  const child = db.prepare(`SELECT * FROM native_executions WHERE swarm_id=? AND run_generation=? AND host=? AND agent_id=?`)
    .get(b.swarm_id, b.run_generation, b.host, event.agent_id) as Row | undefined;
  let row = child;
  if (source === "self_report") {
    if (!requestId || !event.agent_id.trim() || event.agent_id === "__main__" ||
        (b.host === "gemini-app" && event.agent_id.trim() === b.conversation_id)) {
      throw new Error("A reserved child with its host agent_id and request_id is required.");
    }
    row = db.prepare(`SELECT x.* FROM native_reservations r JOIN native_executions x ON x.id=r.execution_id
      WHERE r.swarm_id=? AND r.request_id=? AND r.run_generation=? AND x.host=? AND x.conversation_id=?`)
      .get(b.swarm_id, requestId, b.run_generation, b.host, b.conversation_id) as Row | undefined;
    if (!row || (row.agent_id && row.agent_id !== event.agent_id)) throw new Error("No matching native reservation or conflicting agent_id.");
    if (!child && db.prepare(`SELECT 1 FROM native_executions WHERE host=? AND conversation_id=? AND agent_id=?
      AND (swarm_id<>? OR run_generation<>?)`).get(b.host, b.conversation_id, event.agent_id, b.swarm_id, b.run_generation)) {
      throw new Error("Agent belongs to a previous wave or generation.");
    }
    if (child && child.id !== row.id) {
      if (child.origin !== "observed" || row.agent_id) throw new Error("Agent already belongs to a different reservation.");
      // The host can fire its first (or last) hook before spawn returns the ID.
      // Keep the stable reservation ID; observed rows can never have controls.
      db.prepare("UPDATE native_events SET execution_id=? WHERE execution_id=?").run(row.id, child.id);
      db.prepare("UPDATE native_messages SET execution_id=? WHERE execution_id=?").run(row.id, child.id);
      db.prepare("DELETE FROM native_executions WHERE id=?").run(child.id);
      row = { ...child, id: row.id, name: row.name, origin: "delegated", started_at: Math.min(row.started_at, child.started_at) };
    }
  }
  if (!row) {
    const main = event.agent_id === "__main__";
    const id = insertExecution(db, b, main ? "main" : "observed", main ? b.host : event.name ?? event.agent_id, event.agent_id);
    row = db.prepare("SELECT * FROM native_executions WHERE id=?").get(id) as Row;
  }
  const now = Date.now();
  const payload: NativeEvent = { ...event, source, created_at: now };
  delete payload.row_id;
  const result = db.prepare(`INSERT INTO native_events(execution_id,event_id,source,created_at,payload) VALUES (?,?,?,?,?)
    ON CONFLICT(execution_id,source,event_id) DO NOTHING`).run(row.id, event.event_id, source, now, JSON.stringify(payload));
  if (!result.changes) {
    if (source === "self_report") {
      const previous = db.prepare("SELECT payload FROM native_events WHERE execution_id=? AND source=? AND event_id=?").get(row.id, source, event.event_id)!;
      const stored = JSON.parse(String(previous.payload)) as NativeEvent;
      if (JSON.stringify({ ...stored, created_at: now }) !== JSON.stringify(payload)) throw new Error("Conflicting native event_id.");
      const old = db.prepare(`SELECT kind, body, trigger_seq FROM native_messages WHERE execution_id=? AND source=? AND event_id=?`)
        .get(row.id, source, event.event_id);
      if (old?.kind !== message?.kind || old?.body !== message?.text || (old?.trigger_seq ?? null) !== (message?.trigger_seq ?? null)) {
        throw new Error("Conflicting native message for event_id.");
      }
    }
    return { execution_id: row.id, state: row.state, replay: true };
  }
  if (message) {
    if (!event.turn_id || !safeNativeText(message.text)) throw new Error("Invalid native message or missing turn_id.");
    if (message.trigger_seq != null && !db.prepare("SELECT 1 FROM board_messages WHERE swarm_id=? AND seq=?").get(b.swarm_id, message.trigger_seq)) {
      throw new Error("Referenced board message does not belong to this wave.");
    }
    db.prepare(`INSERT INTO native_messages(execution_id,source,event_id,turn_id,kind,body,trigger_seq,created_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(row.id, source, event.event_id, event.turn_id, message.kind, message.text, message.trigger_seq ?? null, now);
  }
  let state = nextState(row.state, event.kind);
  if (requiresHostConfirmation(b.host) && source === "self_report") {
    // A task notification must settle the same turn, not an earlier mailbox reply.
    if (event.kind === "completed") {
      const label = nativeHostLabel(b.host);
      if (row.state === "failed" || row.state === "cancelled") throw new Error(`${label}: the task already failed or was cancelled.`);
      const turn = db.prepare(`SELECT json_extract(payload,'$.turn_id') AS id FROM native_events
        WHERE execution_id=? AND json_extract(payload,'$.kind') IN ('started','progress')
          AND json_extract(payload,'$.turn_id') IS NOT NULL ORDER BY rowid DESC LIMIT 1`).get(row.id);
      if (!turn || turn.id !== event.turn_id) throw new Error(`${label}: confirm the latest reported task turn_id.`);
    }
    if (row.state === "completed" && (event.kind === "failed" || event.kind === "cancelled")) {
      const completed = db.prepare(`SELECT json_extract(payload,'$.turn_id') AS id FROM native_events
        WHERE execution_id=? AND json_extract(payload,'$.kind')='completed' ORDER BY rowid LIMIT 1`).get(row.id);
      if (!event.turn_id || completed?.id !== event.turn_id) throw new Error(`${nativeHostLabel(b.host)}: conflicting terminal turn_id.`);
      state = event.kind;
    }
  }
  const ended = ["stopped", "completed", "cancelled", "failed"].includes(state)
    ? (row.state === "completed" && state !== row.state ? now : row.ended_at ?? now) : null;
  const model = source === "host_hook" ? event.model ?? row.actual_model : row.actual_model ?? event.model;
  db.prepare(`UPDATE native_executions SET agent_id=?, parent_agent_id=?, state=?, source=?, actual_model=?,
    started_at=?, updated_at=?, ended_at=? WHERE id=?`).run(event.agent_id, row.parent_agent_id ?? event.parent_agent_id ?? null,
      state, row.source === "host_hook" ? row.source : source, model ?? null, row.started_at, now, ended, row.id);
  return { execution_id: row.id, state, replay: false };
}

export function reportNative(db: DatabaseSync, b: Binding, requestId: string, input: NativeObservation & { summary?: string; message?: NativeMessageInput }) {
  const { message, ...event } = input;
  if (!requiresHostConfirmation(b.host)) return recordEvent(db, b, event, "self_report", requestId, message);
  const label = nativeHostLabel(b.host);
  if (event.status === "host_completed" && event.kind !== "completed") {
    throw new Error(`${label}: host_completed is valid only on a separate completed event.`);
  }
  if (event.kind === "completed" && event.status === "host_completed" && (!event.turn_id || message)) {
    throw new Error(`${label}: send the reply on progress, then host_completed separately with the confirmed turn_id.`);
  }
  // These hosts can deliver teammate messages before their independent task notification.
  // Preserve old clients' text but do not let that message release the execution fence.
  const pending = (event.kind === "completed" && event.status !== "host_completed") ||
    (event.kind === "progress" && (message?.kind === "final" || message?.kind === "reply"));
  if (pending) {
    event.kind = "progress";
    event.status = "awaiting_host";
  }
  const receipt = recordEvent(db, b, event, "self_report", requestId, message);
  return pending && receipt.state === "running" ? { ...receipt, host_confirmation_required: true,
    next: `Report retained as progress. Wait for the ${label} task result, not a teammate message. Report a separate completed with status=host_completed and turn_id, failed or cancelled. Do not redispatch.` } : receipt;
}

export function ingestNativeHook(db: DatabaseSync, host: NativeHost, conversationId: string, cwd: string, event: NativeObservation,
  lastAssistantMessage?: string): boolean {
  if (!supportsNativeHooks(host) || !conversationId || !cwd || !event.agent_id || !event.event_id) return false;
  // The default (observation off) must not acquire the daemon's writer lock.
  // Recheck the exact binding in the transaction to fence concurrent switches.
  const active = db.prepare(`SELECT swarm_id,run_generation FROM native_bindings WHERE host=? AND conversation_id=? AND observing=1`)
    .get(host, conversationId);
  if (!active) return false;
  db.exec("BEGIN IMMEDIATE");
  try {
    const link = db.prepare(`SELECT swarm_id FROM native_bindings WHERE host=? AND conversation_id=? AND observing=1`).all(host, conversationId);
    // A newly installed hook can run before the daemon migrates its own database.
    // Continue metadata-only observation in that case; never migrate from a hook.
    const supportsCapture = !!lastAssistantMessage && db.prepare(`SELECT count(*) AS n FROM sqlite_master
      WHERE type='table' AND name IN ('native_reply_capture','native_messages')`).get()?.n === 2;
    const binding = link.length === 1 ? currentBinding(db, host, String(link[0]!.swarm_id), conversationId, cwd, supportsCapture) : null;
    let recorded = false;
    if (binding?.observing && binding.swarm_id === active.swarm_id && binding.run_generation === active.run_generation) {
      // A delayed event for a known child must not migrate to a newly opened wave.
      const stale = db.prepare(`SELECT 1 FROM native_executions x WHERE x.host=? AND x.conversation_id=? AND x.agent_id=?
        AND (x.swarm_id<>? OR x.run_generation<>?) AND (x.agent_id<>'__main__' OR EXISTS
          (SELECT 1 FROM native_events e WHERE e.execution_id=x.id AND e.source='host_hook' AND e.event_id=?))`)
        .get(host, conversationId, event.agent_id, binding.swarm_id, binding.run_generation, event.event_id);
      if (!stale) {
        // Observation alone never authorizes text. Missing/unsafe text must not drop the lifecycle event.
        const reply = binding.capture_replies && host === "codex" && event.kind === "stopped" && event.turn_id &&
          event.agent_id !== "__main__" && event.agent_id !== conversationId && lastAssistantMessage && safeNativeText(lastAssistantMessage)
          ? { kind: "reply" as const, text: lastAssistantMessage } : undefined;
        recorded = !recordEvent(db, binding, event, "host_hook", undefined, reply).replay;
      }
    }
    db.exec("COMMIT");
    return recorded;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function requestNativeControl(db: DatabaseSync, b: Binding, action: NativeAction): void {
  if (action.action === "capture_replies") {
    if (b.host !== "codex" || !b.observing) throw new Error("Reply capture requires active Codex observation.");
    if (action.enabled) db.prepare("INSERT OR IGNORE INTO native_reply_capture VALUES (?,?)").run(b.swarm_id, b.run_generation);
    else db.prepare("DELETE FROM native_reply_capture WHERE swarm_id=?").run(b.swarm_id);
    return;
  }
  if (action.action === "observe") {
    if (!supportsNativeHooks(b.host) || typeof action.enabled !== "boolean") throw new Error("Observation not supported by this host.");
    bind(db, b, action.enabled);
    return;
  }
  const old = db.prepare(`SELECT c.*, x.run_generation, EXISTS (SELECT 1 FROM native_messages m
    WHERE m.execution_id=c.execution_id AND m.source='workbench' AND m.event_id=c.id) AS recorded
    FROM native_controls c JOIN native_executions x ON x.id=c.execution_id
    WHERE c.swarm_id=? AND c.request_id=?`).get(b.swarm_id, action.request_id!);
  if (old) {
    if (old.run_generation !== b.run_generation || old.execution_id !== action.execution_id || old.kind !== action.action ||
        old.message !== (action.message ?? null) || Boolean(old.recorded) !== Boolean(action.record_in_chat)) {
      throw new Error("Conflicting control request_id.");
    }
    return;
  }
  const target = db.prepare(`SELECT id FROM native_executions WHERE swarm_id=? AND host=? AND run_generation=? AND id=?
    AND origin='delegated' AND state='running' AND agent_id IS NOT NULL`).get(b.swarm_id, b.host, b.run_generation, action.execution_id!);
  if (!target) throw new Error("Not a running delegated child of the active wave.");
  const count = db.prepare("SELECT count(*) AS n FROM native_controls WHERE execution_id=?").get(action.execution_id!);
  if (Number(count?.n) >= 64) throw new Error("Too many control requests for this execution.");
  if (action.action === "stop" && db.prepare("SELECT 1 FROM native_controls WHERE execution_id=? AND kind='stop' AND state<>'rejected'").get(action.execution_id!)) return;
  const id = randomUUID(), now = Date.now();
  db.prepare(`INSERT INTO native_controls(id,swarm_id,execution_id,request_id,kind,message,state,created_at)
    VALUES(?,?,?,?,?,?,'requested',?)`).run(id, b.swarm_id, action.execution_id!, action.request_id!, action.action, action.message ?? null, now);
  if (action.action === "message" && action.record_in_chat) {
    // Reference only new requests sent from the conversation composer. Never expose legacy controls retroactively.
    db.prepare(`INSERT INTO native_messages(execution_id,source,event_id,kind,created_at)
      VALUES(?,'workbench',?,'follow_up',?)`).run(action.execution_id!, id, now);
  }
}

export function acknowledgeNative(db: DatabaseSync, b: Binding, controlId: string, outcome: "acknowledged" | "rejected", turnId?: string) {
  const found = db.prepare(`SELECT c.state,c.kind,c.execution_id FROM native_controls c JOIN native_executions x ON x.id=c.execution_id
    WHERE c.id=? AND x.swarm_id=? AND x.run_generation=? AND x.host=? AND x.origin='delegated'`)
    .get(controlId, b.swarm_id, b.run_generation, b.host);
  if (!found || (found.state !== "requested" && found.state !== outcome)) throw new Error("Unknown or conflicting native control receipt.");
  if (turnId) {
    if (outcome !== "acknowledged" || found.kind !== "message" || !db.prepare(`UPDATE native_messages SET turn_id=?
      WHERE execution_id=? AND source='workbench' AND event_id=? AND (turn_id IS NULL OR turn_id=?)`)
      .run(turnId, found.execution_id!, controlId, turnId).changes) throw new Error("Missing or conflicting workbench message turn.");
  }
  db.prepare("UPDATE native_controls SET state=? WHERE id=?").run(outcome, controlId);
  return { control_id: controlId, state: outcome };
}

/** Old WorkBuddy receipts were written before a distinct task result was required.
 * Project them without altering history, including pages outside the first 40. */
function visibleEvent(host: NativeHost, row: NativeEventRow): NativeEvent {
  const event = JSON.parse(String(row.payload)) as NativeEvent;
  if (requiresHostConfirmation(host) && event.kind === "completed" && event.status !== "host_completed") {
    event.kind = "progress";
    event.status = "awaiting_host";
  }
  return { ...event, row_id: Number(row.row_id) };
}

export function nativeSnapshot(db: DatabaseSync, host: NativeHost, swarmId: string, view: "dashboard" | "model" | "status", conversationId?: string): NativeSnapshot {
  const binding = currentBinding(db, host, swarmId, conversationId);
  const rows = db.prepare(`SELECT * FROM native_executions WHERE swarm_id=? AND host=? ORDER BY started_at, rowid`).all(swarmId, host) as Row[];
  const usages = usageByExecution(db, host, swarmId);
  const recent = db.prepare("SELECT rowid AS row_id, payload FROM native_events WHERE execution_id=? ORDER BY rowid DESC LIMIT 40");
  const hostOutcome = requiresHostConfirmation(host) ? db.prepare(`SELECT payload, rowid AS row_id FROM native_events
    WHERE execution_id=? AND (json_extract(payload,'$.kind') IN ('completed','failed','cancelled','stopped','disconnected')
      OR json_extract(payload,'$.status')='awaiting_host')
    ORDER BY (json_extract(payload,'$.kind')='progress'), rowid DESC LIMIT 1`) : null;
  const messageCount = db.prepare("SELECT count(*) AS n FROM native_messages WHERE execution_id=?");
  const counts = db.prepare(`SELECT count(*) AS n,
    count(DISTINCT event_id) FILTER (WHERE kind='tool_completed') AS tools,
    count(DISTINCT event_id) FILTER (WHERE kind='model_result') AS requests,
    count(DISTINCT event_id) FILTER (WHERE kind='tool_completed' AND is_message) AS messages,
    max(created_at) FILTER (WHERE kind='tool_completed' AND is_message) AS last_message_at
    FROM (SELECT event_id, created_at, json_extract(payload,'$.kind') AS kind,
      lower(json_extract(payload,'$.tool')) IN ('send_message','collaborationsend_message',
        'collaboration.send_message','collaboration_send_message','collaboration:send_message') AS is_message
      FROM native_events WHERE execution_id=?)`);
  const firstStartedSummary = db.prepare(`SELECT rowid AS row_id, payload FROM native_events
    WHERE execution_id=? AND source='self_report' AND json_extract(payload,'$.kind')=?
      AND length(trim(CAST(json_extract(payload,'$.summary') AS TEXT)))>0
    ORDER BY rowid LIMIT 1`);
  const latestProgressSummaries = db.prepare(`SELECT rowid AS row_id, payload FROM native_events
    WHERE execution_id=? AND source='self_report' AND json_extract(payload,'$.kind')=?
      AND length(trim(CAST(json_extract(payload,'$.summary') AS TEXT)))>0
    ORDER BY rowid DESC LIMIT 2`);
  const latestTerminalSummary = db.prepare(`SELECT rowid AS row_id, payload FROM native_events
    WHERE execution_id=? AND source='self_report' AND json_extract(payload,'$.kind') IN (?,?,?,?,?)
      AND length(trim(CAST(json_extract(payload,'$.summary') AS TEXT)))>0
    ORDER BY rowid DESC LIMIT 1`);
  let truncated = false;
  const executions = rows.map((row): NativeExecution => {
    const { swarm_id, conversation_id, run_generation, ...fields } = row;
    if (hostOutcome && (fields.state === "completed" || fields.state === "disconnected")) {
      const last = hostOutcome.get(row.id) as NativeEventRow | undefined;
      const result = last && visibleEvent(host, last);
      if (fields.state === "completed" && (result?.kind === "failed" || result?.kind === "cancelled")) fields.state = result.kind;
      else if (result?.status === "awaiting_host" || (fields.state === "completed" && result?.kind !== "completed")) fields.state = "unconfirmed";
    }
    const events = view === "dashboard" ? recent.all(row.id).reverse().map((e) => visibleEvent(host, e as NativeEventRow)) : [];
    const stats = counts.get(row.id)!;
    const eventCount = Number(stats.n);
    const truncatedEvents = view === "dashboard" && eventCount > 40;
    const highlightRows: NativeEventRow[] = truncatedEvents ? [
      firstStartedSummary.get(row.id, "started") as NativeEventRow | undefined,
      ...(latestProgressSummaries.all(row.id, "progress") as NativeEventRow[]).reverse(),
      latestTerminalSummary.get(row.id, "completed", "failed", "cancelled", "stopped", "disconnected") as NativeEventRow | undefined,
    ].filter((event): event is NativeEventRow => Boolean(event)) : [];
    const highlights = highlightRows.map((event) => visibleEvent(host, event));
    const current = binding && binding.run_generation === run_generation;
    const controls = view === "model" || (view === "status" && !current) ? [] :
      db.prepare(`SELECT c.id,c.kind,c.message,c.state,c.created_at,m.turn_id,m.row_id FROM native_controls c
        LEFT JOIN native_messages m ON m.execution_id=c.execution_id AND m.source='workbench' AND m.event_id=c.id
        WHERE c.execution_id=? ORDER BY c.rowid`).all(row.id)
        .filter((c) => view !== "status" || c.state !== "requested" || fields.state === "running")
        .map(({ message, turn_id, row_id, ...c }) => ({ ...c, ...(view === "dashboard" && turn_id ? { turn_id } : {}),
          ...(view === "status" && c.state === "requested" && message ? { message, ...(row_id ? { record_in_chat: true } : {}) } : {}) }) as NativeControl);
    if (eventCount > 40) truncated = true;
    return {
      ...fields, usage: usages.get(row.id) ?? nativeUsage([]), controls, events,
      tool_calls: Number(stats.tools), model_requests: Number(stats.requests),
      ...(view === "dashboard" ? {
        message_count: Number(messageCount.get(row.id)!.n),
        event_count: eventCount,
        next_before: eventCount > 40 ? events[0]?.row_id ?? null : null,
        ...(truncatedEvents ? { highlights } : {}),
        ...(stats.last_message_at != null ? { message_calls: { count: Number(stats.messages), last_at: Number(stats.last_message_at) } } : {}),
      } : {}),
    };
  });
  return { host, can_manage: Boolean(binding), observing: Boolean(binding?.observing), capture_replies: Boolean(binding?.capture_replies), executions,
    totals: nativeTotals(executions.filter(isNativeMember).map((x) => x.usage)), truncated };
}

const NATIVE_EVENT_PAGE_SIZE = 40;
type NativeEventRow = { row_id: number; payload: string };

/** Visible messages have their own cursor; 100 intervening tool events must not hide a task or reply. */
export function nativeMessagePage(db: DatabaseSync, host: NativeHost, swarmId: string, executionId: string, before?: number,
  context: { conversationId?: string; repoRoot?: string } = {}): NativeMessagePage {
  const execution = db.prepare(`SELECT s.repo_root, s.conversation_id FROM native_executions x JOIN swarms s ON s.id=x.swarm_id
    WHERE x.id=? AND x.swarm_id=? AND x.host=? AND x.conversation_id=s.conversation_id AND x.origin<>'main'
      AND x.agent_id IS NOT NULL AND x.agent_id<>'__main__'`).get(executionId, swarmId, host);
  if (!execution || (context.conversationId !== undefined && execution.conversation_id !== context.conversationId) ||
    (context.repoRoot !== undefined && !matchesRepo(context.repoRoot, String(execution.repo_root)))) {
    throw new Error("Native conversation does not belong to this host and wave.");
  }
  if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0 ||
    !db.prepare("SELECT 1 FROM native_messages WHERE execution_id=? AND row_id=?").get(executionId, before))) {
    throw new Error("Invalid native message cursor for this execution.");
  }
  const limit = 20;
  const rows = db.prepare(`SELECT m.row_id,m.source,m.event_id,m.turn_id,m.kind,m.created_at,m.trigger_seq,
      coalesce(m.body,c.message) AS text,c.state AS control_state
    FROM native_messages m LEFT JOIN native_controls c ON m.source='workbench' AND c.id=m.event_id
      AND c.execution_id=m.execution_id AND c.kind='message'
    WHERE m.execution_id=? AND m.row_id<? ORDER BY m.row_id DESC LIMIT ?`)
    .all(executionId, before ?? Number.MAX_SAFE_INTEGER, limit + 1);
  const messages = rows.slice(0, limit).reverse().map(({ trigger_seq, control_state, ...row }) => ({
    ...row, ...(trigger_seq != null ? { trigger_seq } : {}), ...(control_state ? { control_state } : {}),
  }) as NativeMessage);
  return { messages, next_before: rows.length > limit ? messages[0]!.row_id : null };
}

/** Read one execution's event history without requiring a live binding, so archived waves remain read-only and inspectable. */
export function nativeEventPage(
  db: DatabaseSync,
  host: NativeHost,
  swarmId: string,
  executionId: string,
  before?: number,
): NativeEventPage {
  const execution = db.prepare(`SELECT x.id FROM native_executions x JOIN swarms s ON s.id=x.swarm_id
    WHERE x.id=? AND x.swarm_id=? AND x.host=? AND x.conversation_id=s.conversation_id`)
    .get(executionId, swarmId, host);
  if (!execution) throw new Error("Native execution does not belong to this host and wave.");

  if (before !== undefined) {
    if (!Number.isSafeInteger(before) || before <= 0) throw new Error("Invalid native event cursor.");
    const cursor = db.prepare("SELECT 1 AS found FROM native_events WHERE execution_id=? AND rowid=?")
      .get(executionId, before);
    if (!cursor) throw new Error("Native event cursor does not belong to this execution.");
  }

  const rows = (before === undefined
    ? db.prepare(`SELECT rowid AS row_id, payload FROM native_events WHERE execution_id=? ORDER BY rowid DESC LIMIT ?`)
      .all(executionId, NATIVE_EVENT_PAGE_SIZE + 1)
    : db.prepare(`SELECT rowid AS row_id, payload FROM native_events WHERE execution_id=? AND rowid<? ORDER BY rowid DESC LIMIT ?`)
      .all(executionId, before, NATIVE_EVENT_PAGE_SIZE + 1)) as NativeEventRow[];
  const hasMore = rows.length > NATIVE_EVENT_PAGE_SIZE;
  const page = (hasMore ? rows.slice(0, NATIVE_EVENT_PAGE_SIZE) : rows).reverse();
  return {
    events: page.map((row) => visibleEvent(host, row)),
    next_before: hasMore ? Number(page[0]?.row_id) : null,
  };
}
