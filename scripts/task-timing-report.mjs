#!/usr/bin/env node

import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_DATABASES = {
  codex: path.join(os.homedir(), ".codex", "poly-swarm", "data", "poly-swarm.db"),
  agy: path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "poly-swarm", "poly-swarm.db"),
};

function hasTable(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
}

function all(db, sql, ...params) {
  return db.prepare(sql).all(...params).map((row) => ({ ...row }));
}

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function unionDuration(intervals) {
  const ordered = intervals
    .filter((entry) => Number.isFinite(entry.start) && Number.isFinite(entry.end) && entry.end >= entry.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  let total = 0;
  let start = null;
  let end = null;
  for (const interval of ordered) {
    if (start === null) {
      start = interval.start;
      end = interval.end;
    } else if (interval.start <= end) {
      end = Math.max(end, interval.end);
    } else {
      total += end - start;
      start = interval.start;
      end = interval.end;
    }
  }
  if (start !== null) total += end - start;
  return total;
}

function formatDuration(ms) {
  if (ms == null) return "未知";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 48) return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const hourRest = hours % 24;
  return hourRest ? `${days} 天 ${hourRest} 小时` : `${days} 天`;
}

function shanghaiTime(ms) {
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai", hour12: false });
}

function forEachTopLevelLine(text, visitor) {
  let fenced = false;
  let fenceMarker = "";
  let fenceLength = 0;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const fenceOpen = /^\s*(`{3,}|~{3,})(?:[^`~].*)?$/.exec(line);
    if (!fenced && fenceOpen) {
      fenced = true;
      fenceMarker = fenceOpen[1][0];
      fenceLength = fenceOpen[1].length;
      continue;
    }
    if (fenced) {
      const fenceClose = /^\s*(`+|~+)\s*$/.exec(line);
      if (fenceClose && fenceClose[1][0] === fenceMarker && fenceClose[1].length >= fenceLength) {
        fenced = false;
        fenceMarker = "";
        fenceLength = 0;
      }
      continue;
    }
    if (/^[\t >]/.test(line)) continue;
    if (visitor(line) === false) break;
  }
}

function explicitFindingIds(text) {
  const ids = new Set();
  forEachTopLevelLine(text, (line) => {
    const match = /^Finding-ID:\s*([A-Za-z][A-Za-z0-9._/-]{2,63})\s*$/i.exec(line);
    if (match) ids.add(match[1].toUpperCase());
  });
  return [...ids];
}

function embeddedVerdict(text) {
  let found = null;
  forEachTopLevelLine(text, (line) => {
    const match = /\[(review_pass|review_fail)\]\s+commit:\s*([0-9a-f]{40}|[0-9a-f]{64})(?:\s|$)/i.exec(line);
    if (match) {
      found = { decision: match[1].toLowerCase() === "review_pass" ? "pass" : "fail", sha: match[2].toLowerCase() };
      return false;
    }
  });
  return found;
}

function parsePinnedReviewHeader(text) {
  const firstLine = String(text ?? "").split(/\r?\n/, 1)[0] ?? "";
  const stripped = firstLine.trimStart().replace(/^(?:@[a-z0-9_-]+(?:\s*[:：]\s*|\s+))+/i, "");
  const match = /^\[(review_pass|review_fail)\]\s+commit:\s*([0-9a-f]{40}|[0-9a-f]{64})(?:\s|$)/i.exec(stripped);
  if (!match) return null;
  return { decision: match[1].toLowerCase() === "review_pass" ? "pass" : "fail", oid: match[2].toLowerCase() };
}

function summarizeSwarm(swarm, data) {
  const dispatches = data.dispatches
    .filter((row) => row.swarm_id === swarm.id)
    .sort((a, b) => a.created_at - b.created_at || a.seq - b.seq);
  const start = dispatches[0]?.created_at ?? null;
  const messages = data.messages.filter((row) => row.swarm_id === swarm.id);
  const terminalMessages = messages.filter((row) => ["done", "review_pass", "merged"].includes(row.tag));
  const isClosed = ["done", "completed", "merged", "cancelled"].includes(String(swarm.status).toLowerCase());
  const terminal = isClosed ? terminalMessages.reduce((latest, row) => Math.max(latest, row.created_at), 0) || null : null;
  const observationEnd = Number(swarm.updated_at) || null;
  const end = terminal ?? (isClosed ? observationEnd : null);
  const completed = isClosed;

  const turns = data.turns.filter((row) => row.swarm_id === swarm.id);
  const relevantTurns = start == null ? [] : turns.filter((row) => row.started_at >= start && (end == null || row.started_at <= end));
  const intervals = relevantTurns
    .map((row) => ({ start: row.started_at, end: Math.min(row.ended_at ?? observationEnd, end ?? observationEnd) }))
    .filter((interval) => Number.isFinite(interval.start) && Number.isFinite(interval.end));
  const turnMs = relevantTurns.reduce((sum, row) => {
    if (Number.isFinite(row.duration_ms) && row.duration_ms >= 0) return sum + row.duration_ms;
    if (Number.isFinite(row.started_at) && Number.isFinite(row.ended_at) && row.ended_at >= row.started_at) {
      return sum + (row.ended_at - row.started_at);
    }
    return sum;
  }, 0);
  const reviewerMs = relevantTurns.reduce((sum, row) => {
    if (!row.is_reviewer) return sum;
    if (Number.isFinite(row.duration_ms) && row.duration_ms >= 0) return sum + row.duration_ms;
    if (Number.isFinite(row.started_at) && Number.isFinite(row.ended_at) && row.ended_at >= row.started_at) {
      return sum + (row.ended_at - row.started_at);
    }
    return sum;
  }, 0);

  const reviews = data.reviews.filter((row) => row.swarm_id === swarm.id);
  const standalone = reviews.filter((row) => row.is_live_standalone);
  const liveFails = standalone.filter((row) => row.decision === "fail");
  const livePasses = standalone.filter((row) => row.decision === "pass");
  const failByFinding = new Map();
  for (const review of liveFails) {
    for (const findingId of explicitFindingIds(review.text)) {
      const key = `${review.author_id}\0${findingId}`;
      const current = failByFinding.get(key) ?? { author_id: review.author_id, author_name: review.author_name, finding_id: findingId, shas: new Set() };
      if (review.reviewed_oid) current.shas.add(review.reviewed_oid.toLowerCase());
      failByFinding.set(key, current);
    }
  }
  const repeatedFindingIds = [...failByFinding.entries()]
    .filter(([, value]) => value.shas.size >= 2)
    .map(([, value]) => ({ author_id: value.author_id, author: value.author_name, finding_id: value.finding_id, distinct_sha_count: value.shas.size }))
    .sort((a, b) => a.author.localeCompare(b.author) || a.finding_id.localeCompare(b.finding_id));
  const linkedLiveSequences = new Set(standalone.map((row) => row.board_seq).filter(Number.isFinite));
  const linkedHistoricalSequences = new Set(data.historicalReviewMarkers
    .filter((row) => row.swarm_id === swarm.id)
    .filter((row) => !reviews.some((review) => review.board_seq === row.seq && review.is_live_standalone))
    .map((row) => row.seq));
  const unlinkedReviewMarkers = messages.filter(
    (row) => (row.tag === "review_fail" || row.tag === "review_pass") &&
      !linkedLiveSequences.has(row.seq) && !linkedHistoricalSequences.has(row.seq),
  ).length;
  const revisions = data.deliverables.filter((row) => row.swarm_id === swarm.id);
  const formatRetries = data.formatRetries.filter((row) => row.swarm_id === swarm.id);
  const unappliedCandidates = data.unappliedVerdictCandidates.filter((row) => row.swarm_id === swarm.id);
  const wallClockMs = start != null && end != null && end >= start ? end - start : null;
  const turnUnionMs = unionDuration(intervals);

  return {
    swarm_id: swarm.id,
    title: swarm.title,
    status: swarm.status,
    start_at: start,
    end_at: end,
    end_basis: terminal ? "terminal_board_event" : isClosed ? "swarm_updated_at_fallback" : "open",
    wall_clock_ms: wallClockMs,
    turn_count: relevantTurns.length,
    turn_execution_ms_sum: turnMs,
    turn_execution_ms_union: turnUnionMs,
    non_execution_wall_clock_ms: wallClockMs == null ? null : Math.max(0, wallClockMs - Math.min(wallClockMs, turnUnionMs)),
    review_turn_execution_ms_sum: reviewerMs,
    applied_standalone_review_passes: livePasses.length,
    applied_standalone_review_fails: liveFails.length,
    historically_evidenced_readonly_verifier_markers: linkedHistoricalSequences.size,
    historical_or_unlinked_review_markers: unlinkedReviewMarkers,
    same_sha_review_verdict_resends: formatRetries.length,
    same_sha_review_verdict_resend_gaps_ms: formatRetries.map((row) => row.gap_ms),
    unapplied_verdict_candidates: unappliedCandidates.length,
    unapplied_review_fail_candidates: unappliedCandidates.filter((row) => row.decision === "fail").length,
    unapplied_review_fail_candidate_seqs: unappliedCandidates.filter((row) => row.decision === "fail").map((row) => row.seq),
    unapplied_verdict_candidate_seqs: unappliedCandidates.map((row) => row.seq),
    explicit_finding_ids_on_failures: [...new Set([...failByFinding.values()].map((value) => value.finding_id))].sort(),
    repeated_finding_ids_across_distinct_shas: repeatedFindingIds,
    finding_identity_coverage: liveFails.length === 0 ? "no_applied_failures" : failByFinding.size ? "partial_or_full" : "missing",
    deliverable_revision_rows: revisions.length,
    deliverable_revision_note: revisions.length ? "revision rows include all causes; format-only revisions are not identified by schema" : "no revision ledger rows; legacy rework cause unknown",
    observation_end_at: observationEnd,
    completed,
  };
}

function loadDatabase(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    for (const table of ["swarms", "workers", "board_messages", "turns", "dispatch_edges"]) {
      if (!hasTable(db, table)) throw new Error(`数据库缺少必需表 ${table}: ${dbPath}`);
    }
    const workerColumns = columns(db, "workers");
    const turnColumns = columns(db, "turns");
    const swarms = all(db, "SELECT id,title,status,created_at,updated_at FROM swarms ORDER BY created_at,id");
    const workers = all(db, `SELECT id,swarm_id,name,role,review_of${workerColumns.has("agy_account_id") ? ",agy_account_id" : ",NULL AS agy_account_id"}${workerColumns.has("company_id") ? ",company_id" : ",NULL AS company_id"} FROM workers`);
    const workerBySwarmName = new Map(workers.map((row) => [`${row.swarm_id}\0${row.name}`, row]));
    const messages = all(db, "SELECT seq,swarm_id,sender,tag,text,turn_id,created_at FROM board_messages ORDER BY seq");
    const dispatches = all(db, `SELECT e.swarm_id,e.to_node AS worker_name,e.seq,e.created_at
      FROM dispatch_edges e LEFT JOIN board_messages m ON m.swarm_id=e.swarm_id AND m.seq=e.seq
      WHERE e.kind='dispatch' AND e.from_node='coordinator' AND (m.tag='brief' OR m.tag IS NULL)`);
    const dispatchKeys = new Set(dispatches.map((row) => `${row.swarm_id}\0${row.worker_name}\0${row.seq}`));
    for (const msg of messages) {
      if (msg.sender !== "coordinator" || msg.tag !== "brief") continue;
      const recipients = all(db, `SELECT to_node AS worker_name,seq,created_at FROM dispatch_edges
        WHERE swarm_id=? AND seq=? AND kind='dispatch' AND from_node='coordinator'`, msg.swarm_id, msg.seq);
      for (const recipient of recipients) {
        const key = `${msg.swarm_id}\0${recipient.worker_name}\0${recipient.seq}`;
        if (!dispatchKeys.has(key)) {
          dispatches.push({ swarm_id: msg.swarm_id, worker_name: recipient.worker_name, seq: msg.seq, created_at: msg.created_at });
          dispatchKeys.add(key);
        }
      }
    }
    const turnSelect = `SELECT t.id,t.swarm_id,t.worker_name,t.backend,t.mode,t.status,t.error_kind,t.started_at,t.ended_at,t.duration_ms${turnColumns.has("company_id") ? ",t.company_id" : ",NULL AS company_id"}${turnColumns.has("actual_model") ? ",t.actual_model" : ",NULL AS actual_model"},
      w.role,w.review_of${workerColumns.has("company_id") ? ",w.company_id" : ",NULL"} AS worker_company_id${workerColumns.has("agy_account_id") ? ",w.agy_account_id" : ",NULL AS agy_account_id"}
      FROM turns t LEFT JOIN workers w ON w.swarm_id=t.swarm_id AND w.name=t.worker_name ORDER BY t.started_at,t.id`;
    const turns = all(db, turnSelect).map((row) => ({
      ...row,
      is_reviewer: row.review_of != null || /review|verif/i.test(String(row.role ?? "")),
    }));
    const turnById = new Map(turns.map((row) => [row.id, row]));
    const historicalReviewMarkers = [];
    for (const msg of messages) {
      if (msg.tag !== "review_fail" && msg.tag !== "review_pass") continue;
      const reviewer = workerBySwarmName.get(`${msg.swarm_id}\0${msg.sender}`);
      const turn = msg.turn_id ? turnById.get(msg.turn_id) : null;
      const header = parsePinnedReviewHeader(msg.text);
      const hasPinnedSha = header !== null && header.decision === (msg.tag === "review_pass" ? "pass" : "fail");
      if (reviewer && reviewer.review_of && /verif|review/i.test(String(reviewer.role)) &&
          turn?.worker_name === msg.sender && turn.mode === "readonly" && turn.status === "completed" &&
          hasPinnedSha) {
        historicalReviewMarkers.push({ swarm_id: msg.swarm_id, seq: msg.seq });
      }
    }

    let reviews = [];
    if (hasTable(db, "worker_delivery_reviews") && hasTable(db, "worker_deliverables")) {
      reviews = all(db, `SELECT r.swarm_id,r.decision,r.applied_to_state,r.deliverable_id,r.reviewed_oid,r.review_epoch,r.board_seq,r.turn_id,r.created_at,
          r.verification_json,m.tag AS message_tag,m.turn_id AS message_turn_id,m.text,
          author.id AS author_id,author.name AS author_name,reviewer.name AS reviewer_name,reviewer.role AS reviewer_role,reviewer.review_of
        FROM worker_delivery_reviews r
        JOIN worker_deliverables d ON d.id=r.deliverable_id AND d.swarm_id=r.swarm_id
        JOIN workers author ON author.id=d.worker_id AND author.swarm_id=r.swarm_id
        JOIN workers reviewer ON reviewer.id=r.reviewer_worker_id AND reviewer.swarm_id=r.swarm_id
        LEFT JOIN board_messages m ON m.swarm_id=r.swarm_id AND m.seq=r.board_seq`)
        .map((row) => {
          let verification = null;
          try { verification = row.verification_json ? JSON.parse(row.verification_json) : null; } catch { verification = null; }
          const liveEvidence = row.applied_to_state === 1 && verification?.backfill !== true && verification?.unpinned !== true;
          const turn = row.turn_id ? turnById.get(row.turn_id) : null;
          const header = parsePinnedReviewHeader(row.text);
          const standalone = liveEvidence && row.board_seq != null && row.turn_id != null &&
            row.message_tag === `review_${row.decision}` && row.message_turn_id === row.turn_id &&
            /review|verif/i.test(String(row.reviewer_role ?? "")) &&
            (row.review_of == null || row.review_of === row.author_name) &&
            turn?.worker_name === row.reviewer_name && turn.mode === "readonly" && turn.status === "completed" &&
            header?.decision === row.decision &&
            header?.oid === String(row.reviewed_oid ?? "").toLowerCase();
          return { ...row, is_live_standalone: standalone };
        });
    }
    const formatRetries = [];
    const unappliedVerdictCandidates = [];
    for (const msg of messages) {
      if (msg.tag !== "update") continue;
      const reviewer = workerBySwarmName.get(`${msg.swarm_id}\0${msg.sender}`);
      const turn = msg.turn_id ? turnById.get(msg.turn_id) : null;
      if (!reviewer || !reviewer.review_of || !/verif|review/i.test(String(reviewer.role)) ||
          turn?.worker_name !== msg.sender || turn.mode !== "readonly" || turn.status !== "completed") continue;
      const embedded = embeddedVerdict(msg.text);
      if (!embedded) continue;
      const candidate = { swarm_id: msg.swarm_id, seq: msg.seq, reviewer: msg.sender, author: reviewer.review_of, decision: embedded.decision, reviewed_oid: embedded.sha };
      if (!reviews.some((row) => row.is_live_standalone && row.board_seq === msg.seq)) unappliedVerdictCandidates.push(candidate);
      const retry = reviews.find((row) => row.is_live_standalone && row.swarm_id === msg.swarm_id &&
        row.reviewer_name === msg.sender && row.decision === embedded.decision &&
        row.reviewed_oid.toLowerCase() === embedded.sha && row.board_seq > msg.seq &&
        row.created_at >= msg.created_at && row.created_at - msg.created_at <= 10 * 60_000);
      if (retry) {
        formatRetries.push({
          swarm_id: msg.swarm_id,
          attempted_seq: msg.seq,
          formal_seq: retry.board_seq,
          reviewed_oid: retry.reviewed_oid,
          decision: retry.decision,
          gap_ms: retry.created_at - msg.created_at,
        });
      }
    }
    const deliverables = hasTable(db, "worker_deliverables")
      ? all(db, `SELECT swarm_id,revision_no${columns(db, "worker_deliverables").has("origin") ? ",origin" : ",NULL AS origin"} FROM worker_deliverables`)
      : [];

    return { swarms, workers, messages, dispatches, turns, reviews, historicalReviewMarkers, deliverables, formatRetries, unappliedVerdictCandidates };
  } finally {
    db.close();
  }
}

function deriveFaultRecovery(turns, failureWindows = null) {
  const ordered = [...turns].filter((row) => Number.isFinite(row.started_at)).sort((a, b) => a.started_at - b.started_at);
  const results = [];
  for (let index = 0; index < ordered.length; index += 1) {
    const failure = ordered[index];
    const window = failureWindows?.get(failure.swarm_id);
    if (!failure.ended_at || failure.status !== "failed" || (failureWindows && !window) ||
        (window && (failure.started_at < window.start || failure.started_at > window.end))) continue;
    const stableIdentity = (row) => {
      const company = row.company_id ?? row.worker_company_id;
      if (company) return `company:${company}`;
      if (row.agy_account_id) return `account:${row.agy_account_id}`;
      return null;
    };
    const identity = stableIdentity(failure);
    if (!identity && !failure.worker_name) continue;
    const nextSuccess = ordered.slice(index + 1).find((candidate) => {
      const candidateIdentity = stableIdentity(candidate);
      const sameIdentity = identity
        ? candidateIdentity === identity
        : !candidateIdentity && candidate.swarm_id === failure.swarm_id && candidate.worker_name === failure.worker_name;
      return candidate.backend === failure.backend && sameIdentity &&
        candidate.status === "completed" && candidate.error_kind === "none";
    });
    if (!nextSuccess) continue;
    results.push({
      error_kind: failure.error_kind,
      backend: failure.backend,
      identity_basis: identity ? (identity.startsWith("company:") ? "company_id" : "agy_account_id") : "worker_name_same_swarm_only",
      gap_ms: Math.max(0, nextSuccess.started_at - failure.ended_at),
      failure_turn_id: failure.id,
      success_turn_id: nextSuccess.id,
      failure_swarm_id: failure.swarm_id,
      success_swarm_id: nextSuccess.swarm_id,
      crossed_swarm: failure.swarm_id !== nextSuccess.swarm_id,
    });
  }
  return results;
}

function buildReport(dbPath, data, options = {}) {
  let tasks = data.swarms.map((swarm) => summarizeSwarm(swarm, data)).filter((task) => task.start_at != null);
  if (options.swarmId) tasks = tasks.filter((task) => task.swarm_id === options.swarmId);
  if (options.since != null) tasks = tasks.filter((task) => task.start_at >= options.since);
  if (options.limit != null) tasks = tasks.slice(-options.limit);
  const closed = tasks.filter((task) => task.completed && task.wall_clock_ms != null);
  const appliedPasses = tasks.reduce((sum, task) => sum + task.applied_standalone_review_passes, 0);
  const appliedFails = tasks.reduce((sum, task) => sum + task.applied_standalone_review_fails, 0);
  const markers = tasks.reduce((sum, task) => sum + task.historical_or_unlinked_review_markers, 0);
  const historicalVerifierMarkers = tasks.reduce((sum, task) => sum + task.historically_evidenced_readonly_verifier_markers, 0);
  const reviewResendCount = tasks.reduce((sum, task) => sum + task.same_sha_review_verdict_resends, 0);
  const reviewResendGaps = tasks.flatMap((task) => task.same_sha_review_verdict_resend_gaps_ms);
  const unappliedCandidateCount = tasks.reduce((sum, task) => sum + task.unapplied_verdict_candidates, 0);
  const unappliedFailCandidateCount = tasks.reduce((sum, task) => sum + task.unapplied_review_fail_candidates, 0);
  const failureWindows = new Map(tasks.map((task) => [task.swarm_id, {
    start: task.start_at,
    end: task.end_at ?? task.observation_end_at ?? task.start_at,
  }]));
  const recovery = deriveFaultRecovery(data.turns, failureWindows);
  return {
    database: dbPath,
    generated_at: Date.now(),
    time_zone: "Asia/Shanghai",
    task_count: tasks.length,
    closed_task_count: closed.length,
    open_task_count: tasks.length - closed.length,
    median_wall_clock_ms: median(closed.map((task) => task.wall_clock_ms)),
    formal_applied_review_passes: appliedPasses,
    formal_applied_review_fails: appliedFails,
    unlinked_or_historical_review_markers: markers,
    historically_evidenced_readonly_verifier_markers: historicalVerifierMarkers,
    same_sha_review_verdict_resends: reviewResendCount,
    median_same_sha_review_verdict_resend_gap_ms: median(reviewResendGaps),
    unapplied_verdict_candidates: unappliedCandidateCount,
    unapplied_review_fail_candidates: unappliedFailCandidateCount,
    tasks,
    fault_to_next_successful_turn: {
      sample_count: recovery.length,
      median_gap_ms: median(recovery.map((row) => row.gap_ms)),
      samples: recovery,
      interpretation: "失败起点必须落在当前筛选的 swarm 中。随后在同 backend 且同公司/AGY 账号标识的成功 turn 可跨 swarm 匹配；两端均无稳定标识时只在原 swarm 内按 worker 名匹配。该间隔不证明 provider 恢复时间或失败原因。",
    },
    limitations: [
      "只有 worker_delivery_reviews 中已应用、非 backfill、可关联只读 verifier turn、完整 SHA 与 board verdict 的记录计入已应用独立审校；可关联只读 verifier 与完整 SHA 但缺少应用账本的标记另列为历史证据，不等同正式状态结算。",
      "只有显式单行 Finding-ID: <id> 才能识别跨 SHA 的同一问题；历史没有稳定 Finding-ID 时不能从相似文字推断同一缺陷。",
      "格式补发候选只按同一只读 verifier 在 update 消息中嵌入完整 SHA verdict、且 10 分钟内对同一 SHA/决策正式落账推断；这类重试不算新代码 revision。",
      "已应用审校 fail 为 0 不代表没有实质退回；update 中含最终审校标记的消息单列为未应用候选，需结合原始事件核实，不计入正式状态裁决。",
      "revision rows 未记录返修原因，不能把所有新 revision 算成代码返工或格式返工；没有 revision ledger 的旧任务原因未知。",
      "turn_execution_ms_sum/review_turn_execution_ms_sum 是可能并行的模型执行时间，不能与工作流墙钟相加；turn_execution_ms_union 是活动时间窗并集的近似值。",
      "工作流结束优先取最后一个 done/review_pass/merged board event；无终结事件的 completed 任务回退到 swarm.updated_at。",
    ],
  };
}

function renderMarkdown(report, hostName) {
  const lines = [
    `# ${hostName} Poly Swarm 任务耗时报告`,
    "",
    `生成时间：${shanghaiTime(report.generated_at)}（Asia/Shanghai）`,
    `任务数：${report.task_count}；已闭合：${report.closed_task_count}；仍开放或无结束证据：${report.open_task_count}`,
    `已闭合任务墙钟中位数：${formatDuration(report.median_wall_clock_ms)}`,
    `可确认的独立正式审校：${report.formal_applied_review_fails} 次 fail，${report.formal_applied_review_passes} 次 pass；其他或历史审校标记：${report.unlinked_or_historical_review_markers}`,
    `有只读 verifier、工作 turn 与完整 SHA 支撑但无应用账本的历史裁决标记：${report.historically_evidenced_readonly_verifier_markers}`,
    `同 SHA 的 verdict 格式补发候选：${report.same_sha_review_verdict_resends} 次，中位间隔：${formatDuration(report.median_same_sha_review_verdict_resend_gap_ms)}`,
    `update 中未应用的审校标记候选：${report.unapplied_verdict_candidates}（其中 fail ${report.unapplied_review_fail_candidates}）`,
    `失败后到同账号/worker 下一次成功执行的样本：${report.fault_to_next_successful_turn.sample_count}，中位数：${formatDuration(report.fault_to_next_successful_turn.median_gap_ms)}`,
    "",
    "| Swarm | 状态 | 派发→末端事件墙钟 | turn 执行时间合计 | 活动区间并集 | 未处于执行的墙钟 | 审校执行合计 | applied fail/pass | 未应用 fail 候选 | 同 SHA 格式补发 | Finding-ID 跨 SHA 重复 |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|",
  ];
  for (const task of report.tasks) {
    const findings = task.repeated_finding_ids_across_distinct_shas.map((row) => `${row.author}:${row.finding_id} (${row.distinct_sha_count} SHA)`).join(", ") ||
      (task.applied_standalone_review_fails === 0 ? "无可判定的正式记录" : task.finding_identity_coverage === "missing" ? "正式退回缺少 ID" : "无跨 SHA ID 重复");
    const candidateRefs = task.unapplied_review_fail_candidate_seqs.length ? ` (#${task.unapplied_review_fail_candidate_seqs.join(", #")})` : "";
    lines.push(`| ${task.swarm_id} | ${task.status} | ${formatDuration(task.wall_clock_ms)} | ${formatDuration(task.turn_execution_ms_sum)} | ${formatDuration(task.turn_execution_ms_union)} | ${formatDuration(task.non_execution_wall_clock_ms)} | ${formatDuration(task.review_turn_execution_ms_sum)} | ${task.applied_standalone_review_fails}/${task.applied_standalone_review_passes} | ${task.unapplied_review_fail_candidates}${candidateRefs} | ${task.same_sha_review_verdict_resends} | ${findings} |`);
  }
  lines.push("", "## 解释边界", "", ...report.limitations.map((limitation) => `- ${limitation}`));
  lines.push(`- 故障间隔含义：${report.fault_to_next_successful_turn.interpretation}`);
  return lines.join("\n");
}

function parseArgs(argv) {
  const args = { hosts: ["codex", "agy"], limit: null, since: null, swarmId: null, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--host") {
      const value = argv[++index];
      if (!value || !["codex", "agy"].includes(value)) throw new Error("--host 只能是 codex 或 agy");
      args.hosts = [value];
    } else if (item === "--db") {
      args.hosts = [{ name: "custom", database: argv[++index] }];
      if (!args.hosts[0].database) throw new Error("--db 需要数据库路径");
    } else if (item === "--limit") {
      args.limit = Number.parseInt(argv[++index] ?? "", 10);
      if (!Number.isSafeInteger(args.limit) || args.limit < 1) throw new Error("--limit 需要正整数");
    } else if (item === "--since") {
      const value = argv[++index];
      const date = value && Date.parse(value);
      if (!Number.isFinite(date)) throw new Error("--since 请用可解析日期，例如 2026-12-01");
      args.since = date;
    } else if (item === "--swarm") {
      args.swarmId = argv[++index];
      if (!args.swarmId) throw new Error("--swarm 需要 swarm ID");
    } else if (item === "--json") {
      args.json = true;
    } else if (item === "--help" || item === "-h") {
      args.help = true;
    } else {
      throw new Error(`未知参数: ${item}`);
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write("用法: node scripts/task-timing-report.mjs [--host codex|agy] [--db PATH] [--since YYYY-MM-DD] [--swarm ID] [--limit N] [--json]\n");
    return;
  }
  const output = [];
  for (const host of args.hosts) {
    const name = typeof host === "string" ? host : host.name;
    const dbPath = typeof host === "string" ? DEFAULT_DATABASES[host] : host.database;
    const data = loadDatabase(dbPath);
    const report = buildReport(dbPath, data, args);
    output.push(args.json ? report : renderMarkdown(report, name));
  }
  process.stdout.write(args.json ? `${JSON.stringify(output.length === 1 ? output[0] : output, null, 2)}\n` : `${output.join("\n\n---\n\n")}\n`);
}

try {
  main();
} catch (error) {
  console.error(`[task-timing-report] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

export { buildReport, deriveFaultRecovery, explicitFindingIds, formatDuration, median, summarizeSwarm, unionDuration };
