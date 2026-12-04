import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine, SwarmMediaError } from "../src/core/engine.js";
import { runGit } from "../src/core/worktree.js";
import { startDashboardHttpServer } from "../src/server/http.js";
import { renderMarkdown } from "../src/ui/markdown.js";
import { renderDeliverablesPanel } from "../src/ui/views_session.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix = "poly-slice3-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function initTempRepo(): Promise<string> {
  const dir = makeTempDir("poly-slice3-repo-");
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Poly Test"]);
  await runGit(dir, ["config", "user.email", "poly@example.com"]);
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "init"]);
  return fs.realpathSync(dir);
}

async function waitForCondition(
  fn: () => boolean | Promise<boolean>,
  timeoutMs = 6000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Slice 3 UX, interrupt redirect, contained media, and plan freeze", () => {
  it("interrupts an active worker turn, clears old queue, and redirects to target trigger_seq", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-slice3-db-");
    const db = new PolySwarmDB(dataDir, {
      file: path.join(dataDir, "talent.db"),
      legacyFiles: [],
    });
    const engine = new PolySwarmEngine({
      db,
      config: loadPolySwarmConfig("/nonexistent-path"),
    });
    const originalGet = engine.registry.get.bind(engine.registry);
    let turn1Started = false;
    let turn1Aborted = false;
    let turn2Prompt = "";

    engine.registry.get = ((id) => {
      const real = originalGet(id);
      if (id !== "mock") return real;
      return {
        ...real,
        async runTurn(input) {
          if (input.prompt.includes("SLOW_FIRST_GOAL") && !input.prompt.includes("REDIRECTED_GOAL")) {
            turn1Started = true;
            await new Promise<void>((resolve) => {
              if (input.signal?.aborted) {
                turn1Aborted = true;
                resolve();
                return;
              }
              input.signal?.addEventListener(
                "abort",
                () => {
                  turn1Aborted = true;
                  resolve();
                },
                { once: true },
              );
            });
            return {
              ok: false,
              outputText: "",
              sessionId: input.sessionId ?? "mock-s1",
              errorKind: "cancelled",
              errorMessage: "Interrupted by owner",
              usage: {
                accuracy: "exact",
                input_tokens: 1,
                output_tokens: 0,
                total_tokens: 1,
                cost_usd: 0,
              },
              durationMs: 1,
              toolCallsCount: 0,
              exitCode: 130,
            };
          }
          turn2Prompt = input.prompt;
          return {
            ok: true,
            outputText: "[done] switched to redirected goal",
            sessionId: input.sessionId ?? "mock-s2",
            errorKind: "none",
            errorMessage: null,
            usage: {
              accuracy: "exact",
              input_tokens: 5,
              output_tokens: 5,
              total_tokens: 10,
              cost_usd: 0,
            },
            durationMs: 2,
            toolCallsCount: 0,
            exitCode: 0,
          };
        },
      };
    }) as typeof engine.registry.get;

    try {
      const swarm = await engine.createSwarm({
        title: "interrupt redirect",
        repo_root: repo,
        base_branch: "main",
      });
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        backend: "mock",
        workspace_mode: "inherit",
        brief: "SLOW_FIRST_GOAL",
      });
      await waitForCondition(() => turn1Started);

      const posted = await engine.postMessage({
        swarm_id: swarm.id,
        sender: "user",
        channel: "main",
        tag: "update",
        text: "@dev REDIRECTED_GOAL",
      });
      const queuedSnap = await engine.getDashboardSnapshot(swarm.id);
      const devQueued = queuedSnap.workers.find((w) => w.name === "dev");
      assert.equal(devQueued?.pending_dispatch_seq, posted.message.seq);

      const redir = engine.interruptAndRedirectWorker(swarm.id, "dev", posted.message.seq);
      assert.equal(redir.cancelled, true);
      assert.equal(redir.worker_name, "dev");
      assert.equal(redir.trigger_seq, posted.message.seq);

      await waitForCondition(() => turn1Aborted && turn2Prompt.includes("REDIRECTED_GOAL"));
      await waitForCondition(async () => {
        const snap = await engine.getDashboardSnapshot(swarm.id);
        return snap.workers.find((w) => w.name === "dev")?.state !== "working";
      });
      // A late click must not replay a message already consumed by the worker.
      assert.throws(() => engine.interruptAndRedirectWorker(swarm.id, "dev", posted.message.seq), /queued instruction/);
      assert.deepEqual(engine.interruptMentionedRunningWorkers(swarm.id, posted.message), []);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("enforces workspace containment on resolveContainedSwarmMedia and /api/swarm-media", async () => {
    const parentRoot = makeTempDir("poly-slice3-parent-");
    const repo = path.join(parentRoot, "repo");
    fs.mkdirSync(repo, { recursive: true });
    await runGit(repo, ["init", "-b", "main"]);
    await runGit(repo, ["config", "user.name", "Poly Test"]);
    await runGit(repo, ["config", "user.email", "poly@example.com"]);
    fs.mkdirSync(path.join(repo, "docs/media"), { recursive: true });
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    fs.writeFileSync(path.join(repo, "docs/media/shot.png"), pngBytes);
    fs.writeFileSync(path.join(repo, "docs/media/bad.svg"), "<svg></svg>", "utf8");
    fs.writeFileSync(path.join(repo, "docs/media/note.txt"), "hello", "utf8");

    const outsidePng = path.join(parentRoot, "secret.png");
    fs.writeFileSync(outsidePng, pngBytes);
    fs.symlinkSync(outsidePng, path.join(repo, "docs/media/escape.png"));

    await runGit(repo, ["add", "docs/media/shot.png", "docs/media/note.txt"]);
    await runGit(repo, ["commit", "-m", "add assets"]);

    const dataDir = makeTempDir("poly-slice3-media-db-");
    const db = new PolySwarmDB(dataDir, {
      file: path.join(dataDir, "talent.db"),
      legacyFiles: [],
    });
    const engine = new PolySwarmEngine({
      db,
      config: loadPolySwarmConfig("/nonexistent-path"),
    });
    const server = startDashboardHttpServer(engine, 0);
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once("listening", () => resolve());
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const origin = `http://127.0.0.1:${addr.port}`;

    try {
      const swarm = await engine.createSwarm({
        title: "media test",
        repo_root: repo,
        base_branch: "main",
      });

      const okRes = await fetch(
        `${origin}/api/swarm-media?swarm_id=${encodeURIComponent(swarm.id)}&path=${encodeURIComponent("docs/media/shot.png")}`,
      );
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get("content-type"), "image/png");
      assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
      const gotBytes = Buffer.from(await okRes.arrayBuffer());
      assert.deepEqual(gotBytes, pngBytes);

      const travRes = await fetch(
        `${origin}/api/swarm-media?swarm_id=${encodeURIComponent(swarm.id)}&path=${encodeURIComponent("../secret.png")}`,
      );
      assert.equal(travRes.status, 403);

      const symRes = await fetch(
        `${origin}/api/swarm-media?swarm_id=${encodeURIComponent(swarm.id)}&path=${encodeURIComponent("docs/media/escape.png")}`,
      );
      assert.equal(symRes.status, 403);

      const svgRes = await fetch(
        `${origin}/api/swarm-media?swarm_id=${encodeURIComponent(swarm.id)}&path=${encodeURIComponent("docs/media/bad.svg")}`,
      );
      assert.equal(svgRes.status, 400);

      const txtRes = await fetch(
        `${origin}/api/swarm-media?swarm_id=${encodeURIComponent(swarm.id)}&path=${encodeURIComponent("docs/media/note.txt")}`,
      );
      assert.equal(txtRes.status, 400);

      const missingRes = await fetch(
        `${origin}/api/swarm-media?swarm_id=${encodeURIComponent(swarm.id)}&path=${encodeURIComponent("docs/media/missing.png")}`,
      );
      assert.equal(missingRes.status, 404);

      assert.throws(
        () => engine.resolveContainedSwarmMedia(swarm.id, "docs/media/shot.png", 4),
        (err) => err instanceof SwarmMediaError && err.status === 413,
      );
    } finally {
      server.close();
      engine.shutdown();
      db.close();
    }
  });

  it("renders approved workspace images in renderMarkdown and blocks XSS / unsafe schemes", () => {
    const safeHtml = renderMarkdown(
      [
        "Look at ![Preview](docs/media/shot.png) and `docs/media/inline.webp`.",
        "",
        "Reject ![bad](javascript:alert(1)) and ![svg](data:image/svg+xml;base64,PHN2Zz4=) and ![ext](https://evil.test/x.png).",
        "",
        `<img src=x onerror="alert(2)"> <script>alert(3)</script>`,
      ].join("\n"),
      {
        resolveImageUrl: (src) => `/api/swarm-media?swarm_id=sw1&path=${encodeURIComponent(src)}`,
      },
    );

    assert.ok(safeHtml.includes('<figure class="board-img-card"><img class="board-img" src="/api/swarm-media?swarm_id=sw1&amp;path=docs%2Fmedia%2Fshot.png" alt="Preview" loading="lazy" /><figcaption>Preview</figcaption></figure>'));
    assert.ok(safeHtml.includes('src="/api/swarm-media?swarm_id=sw1&amp;path=docs%2Fmedia%2Finline.webp"'));
    assert.equal(safeHtml.includes("javascript:alert"), false);
    assert.equal(safeHtml.includes("data:image/svg+xml"), false);
    assert.equal(safeHtml.includes("https://evil.test"), false);
    assert.equal(safeHtml.includes("<img src=x"), false);
    assert.equal(safeHtml.includes("<script>"), false);

    // Even if resolver returns a dangerous external URL, markdown renderer refuses to emit <img>
    const poisoned = renderMarkdown("![Bypass](docs/media/shot.png)", {
      resolveImageUrl: () => "https://evil.test/x.png",
    });
    assert.equal(poisoned.includes("<img"), false);
  });

  it("freezes council plans idempotently by request_id and exposes drift / blocked evidence in renderDeliverablesPanel", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-slice3-plan-db-");
    const db = new PolySwarmDB(dataDir, {
      file: path.join(dataDir, "talent.db"),
      legacyFiles: [],
    });
    const engine = new PolySwarmEngine({
      db,
      config: loadPolySwarmConfig("/nonexistent-path"),
    });

    try {
      const swarm = await engine.createSwarm({
        title: "freeze plan",
        repo_root: repo,
        base_branch: "main",
      });
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        backend: "mock",
        workspace_mode: "share",
        brief: "wait",
      });

      const first = await engine.freezeCouncilPlan({
        swarm_id: swarm.id,
        request_id: "req-1",
        summary: "Freeze 3-station plan",
        acceptance: ["typecheck passes", "tests pass"],
        host_vendor_family: "gemini",
        council_workers: ["codex-arch"],
      });
      assert.equal(first.deduplicated, false);
      assert.equal(first.plan.revision, 1);
      assert.match(first.plan.plan_id, /^plan-/);

      const dup = await engine.freezeCouncilPlan({
        swarm_id: swarm.id,
        request_id: "req-1",
        summary: "Duplicate should be ignored",
      });
      assert.equal(dup.deduplicated, true);
      assert.equal(dup.plan.plan_id, first.plan.plan_id);
      assert.equal(dup.plan.revision, 1);

      const second = await engine.freezeCouncilPlan({
        swarm_id: swarm.id,
        request_id: "req-2",
        summary: "Updated frozen plan r2",
      });
      assert.equal(second.deduplicated, false);
      assert.equal(second.plan.plan_id, first.plan.plan_id);
      assert.equal(second.plan.revision, 2);

      const frozenMsgs = db
        .readBoardMessages({ swarm_id: swarm.id, since: 0, limit: 100 })
        .filter((m) => m.text.includes("[plan_frozen]"));
      assert.equal(frozenMsgs.length, 2);

      await engine.postMessage({
        swarm_id: swarm.id,
        sender: "verifier",
        channel: "main",
        tag: "blocked",
        text: "[blocked] @dev waiting on repro details",
        suppressWake: true,
      });

      const snap = await engine.getDashboardSnapshot(swarm.id);
      assert.equal(snap.council_plan?.revision, 2);
      assert.equal(snap.council_plan?.plan_id, first.plan.plan_id);

      const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const reviewedSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      snap.deliverables = {
        dev: {
          worker_name: "dev",
          branch: "swarm/dev",
          target_branch: "main",
          head_sha: headSha,
          reviewed_sha: reviewedSha,
          sha_matches: false,
          stale: true,
          dirty: false,
          dirty_files: [],
          latest_review: {
            seq: 9,
            swarm_id: swarm.id,
            channel: "main",
            tag: "review_fail",
            text: "Found blocking issue",
            sender: "verifier",
            mentions_json: "[]",
            refs_json: "[]",
            turn_id: null,
            created_at: Date.now(),
          },
          needs_independent_reviewer: false,
        },
      };

      const html = renderDeliverablesPanel(snap, false);
      assert.ok(html.includes("plan-frozen-banner"));
      assert.ok(html.includes(`定案冻结 r2`));
      assert.ok(html.includes(first.plan.plan_id));
      assert.ok(html.includes("HEAD 已漂移 · 需重新审校"));
      assert.ok(html.includes("[blocked]"));
      assert.ok(html.includes("审校未通过 FAIL"));
      assert.ok(html.includes(`title="${headSha}"`));
      assert.ok(/<button[^>]*data-action="safe-merge"[^>]*\sdisabled\b/.test(html));
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("persists per-swarm freeze results across A/B/A out-of-order retries, restarts, and message failures atomically", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-slice3-aba-db-");
    let db = new PolySwarmDB(dataDir, {
      file: path.join(dataDir, "talent.db"),
      legacyFiles: [],
    });
    let engine = new PolySwarmEngine({
      db,
      config: loadPolySwarmConfig("/nonexistent-path"),
    });

    try {
      const swarm1 = await engine.createSwarm({
        title: "A/B/A freeze swarm 1",
        repo_root: repo,
        base_branch: "main",
      });
      const swarm2 = await engine.createSwarm({
        title: "A/B/A freeze swarm 2",
        repo_root: repo,
        base_branch: "main",
      });

      const resA = await engine.freezeCouncilPlan({
        swarm_id: swarm1.id,
        request_id: "req-A",
        summary: "Plan A",
        acceptance: ["A1"],
      });
      assert.equal(resA.deduplicated, false);
      assert.equal(resA.plan.revision, 1);
      assert.equal(resA.plan.summary, "Plan A");

      const resB = await engine.freezeCouncilPlan({
        swarm_id: swarm1.id,
        request_id: "req-B",
        summary: "Plan B",
        acceptance: ["B1"],
      });
      assert.equal(resB.deduplicated, false);
      assert.equal(resB.plan.plan_id, resA.plan.plan_id);
      assert.equal(resB.plan.revision, 2);
      assert.equal(resB.plan.summary, "Plan B");

      // Out-of-order retry of A must NOT overwrite B/r2 or emit r3 / duplicate [plan_frozen].
      const replayA = await engine.freezeCouncilPlan({
        swarm_id: swarm1.id,
        request_id: "req-A",
        summary: "Plan A stale retry",
      });
      assert.equal(replayA.deduplicated, true);
      assert.equal(replayA.plan.plan_id, resA.plan.plan_id);
      assert.equal(replayA.plan.revision, 1);
      assert.equal(replayA.plan.request_id, "req-A");
      assert.equal(replayA.plan.summary, "Plan A");

      assert.equal(engine.getCouncilPlan(swarm1.id)?.revision, 2);
      assert.equal(engine.getCouncilPlan(swarm1.id)?.request_id, "req-B");
      assert.equal(engine.getCouncilPlan(swarm1.id)?.summary, "Plan B");
      const snapAfterReplay = await engine.getDashboardSnapshot(swarm1.id);
      assert.equal(snapAfterReplay.council_plan?.revision, 2);
      assert.equal(snapAfterReplay.council_plan?.summary, "Plan B");

      const frozenMsgsBeforeRestart = db
        .readBoardMessages({ swarm_id: swarm1.id, since: 0, limit: 100 })
        .filter((m) => m.text.includes("[plan_frozen]"));
      assert.equal(frozenMsgsBeforeRestart.length, 2);

      // Reopen DB + engine: persisted request result survives restart, replay still keeps B/r2.
      engine.shutdown();
      db.close();
      db = new PolySwarmDB(dataDir, {
        file: path.join(dataDir, "talent.db"),
        legacyFiles: [],
      });
      engine = new PolySwarmEngine({
        db,
        config: loadPolySwarmConfig("/nonexistent-path"),
      });

      const replayAAfterRestart = await engine.freezeCouncilPlan({
        swarm_id: swarm1.id,
        request_id: "req-A",
        summary: "Plan A",
      });
      assert.equal(replayAAfterRestart.deduplicated, true);
      assert.equal(replayAAfterRestart.plan.revision, 1);
      assert.equal(replayAAfterRestart.plan.summary, "Plan A");
      assert.equal(engine.getCouncilPlan(swarm1.id)?.revision, 2);
      assert.equal(engine.getCouncilPlan(swarm1.id)?.summary, "Plan B");

      // Same request_id on a different swarm is isolated per swarm.
      const swarm2ResA = await engine.freezeCouncilPlan({
        swarm_id: swarm2.id,
        request_id: "req-A",
        summary: "Swarm 2 Plan A",
      });
      assert.equal(swarm2ResA.deduplicated, false);
      assert.equal(swarm2ResA.plan.revision, 1);
      assert.equal(swarm2ResA.plan.swarm_id, swarm2.id);

      // Plan + board message save atomically: if postBoardMessage throws, plan & request KV roll back.
      const origPostBoardMessage = db.postBoardMessage.bind(db);
      db.postBoardMessage = (() => {
        throw new Error("Simulated board insert failure");
      }) as typeof db.postBoardMessage;
      await assert.rejects(
        engine.freezeCouncilPlan({
          swarm_id: swarm1.id,
          request_id: "req-atomic-fail",
          summary: "Should roll back",
        }),
        /Simulated board insert failure/,
      );
      db.postBoardMessage = origPostBoardMessage;

      assert.equal(engine.getCouncilPlan(swarm1.id)?.revision, 2);
      assert.equal(engine.getCouncilPlan(swarm1.id)?.summary, "Plan B");
      const frozenMsgsAfterFail = db
        .readBoardMessages({ swarm_id: swarm1.id, since: 0, limit: 100 })
        .filter((m) => m.text.includes("[plan_frozen]"));
      assert.equal(frozenMsgsAfterFail.length, 2);

      // Retrying the failed request_id after recovery proceeds cleanly to r3 with 1 new message.
      const recoveredC = await engine.freezeCouncilPlan({
        swarm_id: swarm1.id,
        request_id: "req-atomic-fail",
        summary: "Recovered Plan C",
      });
      assert.equal(recoveredC.deduplicated, false);
      assert.equal(recoveredC.plan.revision, 3);
      assert.equal(recoveredC.plan.summary, "Recovered Plan C");
      assert.equal(engine.getCouncilPlan(swarm1.id)?.revision, 3);
      const frozenMsgsFinal = db
        .readBoardMessages({ swarm_id: swarm1.id, since: 0, limit: 100 })
        .filter((m) => m.text.includes("[plan_frozen]"));
      assert.equal(frozenMsgsFinal.length, 3);
    } finally {
      engine.shutdown();
      db.close();
    }
  });
});
