import { parseMessageSignals } from "./db.js";
import type { PolySwarmEngine } from "./engine.js";
import type { WorkerRecord } from "../shared/types.js";

export class StallWatchdog {
  private readonly engine: PolySwarmEngine;
  private timer: NodeJS.Timeout | null = null;
  private readonly alertedKeyToSeq = new Map<string, number>();
  private readonly pendingRecoveryNotices = new Set<string>();

  constructor(engine: PolySwarmEngine) {
    this.engine = engine;
  }

  start(intervalMs = this.engine.config.watchdogIntervalMs): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(now = Date.now()): Promise<Array<{ swarm_id: string; reason: string }>> {
    const alerts: Array<{ swarm_id: string; reason: string }> = [];
    // Indexed active-only query: no 50-row cap, so old waves cannot hide a live one.
    const swarms = this.engine.db.listActiveSwarms();

    for (const swarm of swarms) {
      const workers = this.engine.db.listWorkers(swarm.id).filter((w) => w.state !== "killed");
      if (workers.length === 0) continue;

      const waitingWorkers = workers.filter((w) => w.state === "waiting");

      const tail = this.engine.db.readBoardTail(swarm.id, 200);
      const lastMsg = tail[tail.length - 1];
      if (!lastMsg) continue;
      if (lastMsg.sender === "coordinator" && lastMsg.tag === "done") continue;

      // A worker can still be "waiting" after its dispatch was recorded or claimed:
      // drainWorkerQueue only starts the turn after a global concurrency slot opens.
      const queued = new Map(this.engine.db.listPendingDispatches(undefined, swarm.id)
        .map((dispatch) => [dispatch.worker_name, dispatch.trigger_seq]));

      // Failed quota/auth turns do not enter the waiting-worker path below. Give
      // the coordinator one durable, non-waking recovery hint for the latest
      // still-unresolved failure; never retry or probe a provider here.
      for (const worker of workers) {
        if (worker.state !== "error" || queued.has(worker.name)) continue;
        const seat = this.engine.db.getSeatLifecycle(worker.id);
        if (seat && seat.seat_state !== "active") continue;
        const turn = this.engine.db.getLatestWorkerTurn(swarm.id, worker.name);
        if (!turn || turn.status !== "failed" || !turn.ended_at ||
            (turn.error_kind !== "quota_exhausted" && turn.error_kind !== "auth_error")) continue;
        if (tail.some((message) => message.seq > (turn.trigger_seq ?? 0) &&
            message.sender === "coordinator" && message.tag === "done")) continue;
        const hasNewCoordinatorBrief = tail.some((message) => {
          if (
            message.seq <= (turn.trigger_seq ?? 0) ||
            message.sender !== "coordinator" ||
            message.tag !== "brief" ||
            message.suppress_wake
          ) {
            return false;
          }
          const signals = parseMessageSignals(message.text);
          return signals.hasAll || signals.mentions.includes(worker.name.toLowerCase());
        });
        if (hasNewCoordinatorBrief) continue;

        const cooldownUntil = this.recoveryCooldownUntil(worker);
        const state = turn.error_kind === "auth_error"
          ? "auth-check"
          : cooldownUntil == null
            ? "quota-state-unknown"
            : cooldownUntil > now
              ? "cooldown-active"
              : "cooldown-elapsed";
        const triggerRef = turn.trigger_seq == null ? turn.id : String(turn.trigger_seq);
        const marker = `[recovery turn=${turn.id} #${triggerRef} ${state}]`;
        const noticeKey = `watchdog:recovery:${swarm.id}:${turn.id}`;
        if (this.pendingRecoveryNotices.has(noticeKey)) continue;

        const recovery = turn.error_kind === "auth_error"
          ? `轮次遇到认证错误。先人工确认所分配账号的登录与启用状态；Poly Swarm 不探测凭据、不自动换账号或重放该轮任务。定向 brief 只是一次显式再尝试，不代表认证检查必定通过。`
          : state === "cooldown-active"
            ? `轮次遇到额度限制；${worker.company_id || worker.agy_account_id ? "该绑定账号" : `${turn.backend} 后端`}当前共享冷却截至 ${new Date(cooldownUntil!).toISOString()}。其他任务可能延长同一冷却，截止时间不代表额度已恢复。冷却后人工确认账号/额度状态，再决定是否发送定向 brief；这只是显式再尝试，不代表派发检查必定通过。`
            : state === "cooldown-elapsed"
              ? `轮次遇到额度限制；当前共享冷却记录已到期，但这不证明额度已恢复。先人工确认所分配账号/额度状态，再决定是否发送定向 brief；这只是显式再尝试，不代表派发检查必定通过。`
              : `轮次遇到额度限制，但没有找到所分配账号/后端的冷却截止记录。请人工检查账号/额度；系统未探测额度或提交新任务。确认状态后可决定是否发送定向 brief，但这不代表派发检查必定通过。`;
        const text = `@coordinator [stall] ${marker} ${worker.name} (${turn.backend}): ${recovery}`;
        this.pendingRecoveryNotices.add(noticeKey);
        try {
          const posted = this.engine.db.postBoardMessageIfStateChanged({
            swarm_id: swarm.id,
            sender: "watchdog",
            channel: "main",
            tag: "stall",
            text,
            suppress_wake: true,
          }, noticeKey, state, {
            worker_id: worker.id,
            worker_name: worker.name,
            turn_id: turn.id,
            trigger_seq: turn.trigger_seq,
          });
          if (!posted) continue;
          this.engine.emit("board:message", posted.message);
          alerts.push({ swarm_id: swarm.id, reason: text });
        } finally {
          this.pendingRecoveryNotices.delete(noticeKey);
        }
      }

      if (waitingWorkers.length === 0) continue;

      // 1. Per-worker check: detect waiting workers with an unanswered direct/channel @mention past threshold
      let unansweredTarget: { workerName: string; seq: number; ageMs: number } | null = null;
      for (const w of waitingWorkers) {
        let workerChannels: string[] = ["main"];
        try {
          const parsed = JSON.parse(w.channels_json || '["main"]') as unknown;
          if (Array.isArray(parsed)) {
            workerChannels = parsed.filter((c): c is string => typeof c === "string");
          }
        } catch {
          workerChannels = ["main"];
        }

        for (let i = tail.length - 1; i >= 0; i--) {
          const m = tail[i]!;
          if (m.seq <= Math.max(w.last_post_seq, queued.get(w.name) ?? 0)) break;
          if (m.suppress_wake === 1) continue;
          if (m.sender === w.name || m.sender === "watchdog") continue;
          const mAge = now - m.created_at;
          if (mAge < this.engine.config.stallThresholdMs) continue;

          const sig = parseMessageSignals(m.text);
          const matched =
            sig.mentions.includes(w.name.toLowerCase()) ||
            sig.hasAll ||
            sig.channelMentions.some((ch) => workerChannels.includes(ch));
          if (matched) {
            const dedupKey = `${swarm.id}:w:${w.name}`;
            if (this.alertedKeyToSeq.get(dedupKey) === m.seq) break;
            unansweredTarget = { workerName: w.name, seq: m.seq, ageMs: mAge };
            break;
          }
        }
        if (unansweredTarget) break;
      }

      if (unansweredTarget) {
        const msg = `@coordinator [stall] Worker '${unansweredTarget.workerName}' has not answered #${unansweredTarget.seq} (idle ${Math.round(unansweredTarget.ageMs / 1000)}s).`;
        this.alertedKeyToSeq.set(
          `${swarm.id}:w:${unansweredTarget.workerName}`,
          unansweredTarget.seq,
        );
        await this.engine.postMessage({
          swarm_id: swarm.id,
          sender: "watchdog",
          channel: "main",
          tag: "stall",
          text: msg,
          suppressWake: true,
        });
        alerts.push({ swarm_id: swarm.id, reason: msg });
        continue;
      }

      // 2. Swarm-wide idle check when no worker is actively running
      if (workers.some((w) => w.state === "working")) continue;
      if (waitingWorkers.some((w) => queued.has(w.name))) continue;
      if (lastMsg.suppress_wake === 1) continue;
      if (lastMsg.sender === "watchdog" && lastMsg.tag === "stall") continue;

      const ageMs = now - lastMsg.created_at;
      if (ageMs < this.engine.config.stallThresholdMs) continue;

      const headDedupKey = `${swarm.id}:head`;
      if (this.alertedKeyToSeq.get(headDedupKey) === lastMsg.seq) continue;

      const sig = parseMessageSignals(lastMsg.text);
      const hasCoordinator = sig.mentions.includes("coordinator");
      const hasLiveWorker = sig.mentions.some((m) => workers.some((w) => w.name === m));
      if (!hasCoordinator && !hasLiveWorker && lastMsg.tag !== "done") {
        const msg = `@coordinator [stall] #${lastMsg.seq} (from ${lastMsg.sender}) addressed nobody; all workers waiting (${Math.round(ageMs / 1000)}s).`;
        this.alertedKeyToSeq.set(headDedupKey, lastMsg.seq);
        await this.engine.postMessage({
          swarm_id: swarm.id,
          sender: "watchdog",
          channel: "main",
          tag: "stall",
          text: msg,
          suppressWake: true,
        });
        alerts.push({ swarm_id: swarm.id, reason: msg });
      }
    }

    return alerts;
  }

  private recoveryCooldownUntil(worker: WorkerRecord): number | null {
    // Company cooldowns live in shared talent storage, so another task or host
    // using the same registered account can extend the deadline observed here.
    const deadlines: number[] = [];
    if (worker.agy_account_id) {
      const id = `agy-${worker.agy_account_id}`;
      const companyIds = new Set([id, ...(worker.company_id ? [worker.company_id] : [])]);
      for (const companyId of companyIds) {
        const company = this.engine.db.getCompany(companyId);
        if (company?.cooldown_until != null) deadlines.push(company.cooldown_until);
      }
      const agyCompany = this.engine.db.listAgyCompanies().find((item) => item.id === id);
      if (agyCompany?.cooldown_until != null) deadlines.push(agyCompany.cooldown_until);
    } else if (worker.company_id) {
      const company = this.engine.db.getCompany(worker.company_id);
      if (company?.cooldown_until != null) deadlines.push(company.cooldown_until);
    } else {
      const backend = this.engine.db.listBackendHealth().find((item) => item.backend === worker.backend);
      if (backend?.cooldown_until != null) deadlines.push(backend.cooldown_until);
    }
    return deadlines.length ? Math.max(...deadlines) : null;
  }
}
