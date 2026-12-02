import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { buildDispatchGraph, formatDispatchGraphSummary } from "../src/core/graph.js";
import { resolveDispatchPolicy } from "../src/core/policy.js";
import { runGit } from "../src/core/worktree.js";
import type { DispatchGraph, DispatchGraphEdge, DispatchGraphNode } from "../src/shared/types.js";
import { computeGraphFitZoom, GRAPH_FIT_MIN_ZOOM, layoutDispatchGraph, projectDispatchReplay, renderDispatchGraphSvg } from "../src/ui/graph_view.js";
import { selectTimelineEvents } from "../src/ui/flow_timeline.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function initTempRepo(): Promise<string> {
  const dir = makeTempDir("poly-graph-repo-");
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Poly Graph"]);
  await runGit(dir, ["config", "user.email", "graph@example.com"]);
  fs.writeFileSync(path.join(dir, "index.ts"), "export const x = 1;\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

async function waitForCondition(fn: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Dispatch Flow Graph & Planned Overlay", () => {
  it("records runtime organization edges, overlays planned topology, and renders XSS-safe SVG", async () => {
    const repo = await initTempRepo();
    const dataDir = makeTempDir("poly-graph-data-");
    const db = new PolySwarmDB(dataDir);
    const config = { ...loadPolySwarmConfig("/nonexistent-path"), requireIndependentReviewForMerge: false };
    const engine = new PolySwarmEngine({ db, config });

    try {
      const swarm = await engine.createSwarm({
        title: "Org Graph Swarm",
        repo_root: repo,
        policy: {
          identities: {
            "sec-audit": {
              label: "安全审计<script>",
              base_role: "verifier",
              capability: "verifier",
              system_prompt: "Check auth & XSS",
            },
          },
          topology: [
            { from: "coordinator", to: "dev", kind: "dispatch", label: "派发开发" },
            { from: "sec-audit", to: "dev", kind: "review", label: "预期安全审计" },
            { from: "dev", to: "lead", kind: "reports_to", label: "预期汇报" },
          ],
        },
      });

      // Before sec-audit is dispatched, planned-only sec-audit & repo appear in overlay
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "dev",
        role: "author",
        backend: "mock",
        workspace_mode: "share",
        reports_to: "lead",
        brief:
          'Write module [MOCK:{"writeFile":{"path":"feat.ts","content":"export const ok = true;\\n"},"text":"@coordinator [done] feat.ts ready"}]',
      });
      await waitForCondition(() => db.getWorker(swarm.id, "dev")?.state === "waiting");

      const graphMid = engine.getDispatchGraph(swarm.id);
      assert.equal(graphMid.backfilled, false);
      assert.ok(graphMid.nodes.some((n) => n.id === "plan:sec-audit" && n.is_planned_only));
      assert.ok(graphMid.nodes.some((n) => n.id === "plan:lead" && n.is_planned_only));
      assert.ok(
        graphMid.edges.some(
          (e) => e.mode === "planned" && e.from === "plan:sec-audit" && e.to === "dev" && e.kind === "review",
        ),
      );
      // Dispatch coordinator -> dev already happened in actual edges -> not duplicated in planned
      assert.equal(
        graphMid.edges.some((e) => e.mode === "planned" && e.from === "coordinator" && e.to === "dev"),
        false,
      );

      // Dispatch sec-audit using custom identity, plus lead, switch backend once, post review_pass, then merge dev
      await engine.addWorker({
        swarm_id: swarm.id,
        name: "lead",
        identity: "architect",
        backend: "mock",
        brief: 'Lead review [MOCK:{"text":"@coordinator [done] lead ready"}]',
      });
      await waitForCondition(() => db.getWorker(swarm.id, "lead")?.state === "waiting");

      await engine.addWorker({
        swarm_id: swarm.id,
        name: "sec1",
        identity: "sec-audit",
        backend: "mock",
        review_of: "dev",
        depends_on: ["dev"],
        brief: 'Review dev [MOCK:{"text":"@dev [review_pass] LGTM"}]',
      });
      await waitForCondition(() => db.getWorker(swarm.id, "sec1")?.state === "waiting");

      await engine.switchWorkerBackend({
        swarm_id: swarm.id,
        name: "dev",
        backend: "mock",
        reason: "test switch edge",
      });

      const mergeRes = await engine.mergeWorker(swarm.id, "dev");
      assert.equal(mergeRes.ok, true);

      const graphFinal = engine.getDispatchGraph(swarm.id);
      assert.equal(graphFinal.summary.planned_only_count, 0);
      assert.equal(graphFinal.summary.worker_count, 3);
      assert.equal(graphFinal.summary.review_pass_count, 1);
      assert.equal(graphFinal.summary.fallback_count, 1);
      assert.equal(graphFinal.summary.merge_count, 1);

      const edgeKinds = new Set(graphFinal.edges.map((e) => e.kind));
      for (const expectedKind of [
        "dispatch",
        "reports_to",
        "depends_on",
        "review",
        "review_pass",
        "handoff",
        "fallback",
        "merge",
      ] as const) {
        assert.ok(edgeKinds.has(expectedKind), `Missing edge kind '${expectedKind}'`);
      }

      const summaryText = formatDispatchGraphSummary(graphFinal);
      assert.ok(summaryText.includes("Org Graph Swarm"));
      assert.ok(summaryText.includes("review_pass"));

      // SVG layout & XSS escaping check
      const layoutAll = layoutDispatchGraph(graphFinal, "all");
      assert.ok(layoutAll.nodes.length >= 4);
      assert.ok(layoutAll.edges.length >= 6);
      const svg = renderDispatchGraphSvg(graphFinal, {
        filterMode: "all",
        selectedNodeId: "dev",
      });
      assert.ok(svg.startsWith("<svg"));
      assert.equal(svg.includes("<script>"), false);
      // Semantic engineering lane titles & path isolation assertions
      assert.ok(svg.includes("01 / 调度核心"));
      assert.ok(svg.includes("研发执行") || svg.includes("独立审校"));
      assert.ok(svg.includes("graph-edge-flow"));
      assert.equal(svg.match(/class="graph-edge-pulse"/g) ?? null, null);
      assert.ok(svg.includes("is-dim"));

      const zoomedSvg = renderDispatchGraphSvg(graphFinal, {
        filterMode: "actual",
        zoom: 1.3,
      });
      assert.ok(zoomedSvg.startsWith("<svg"));
      assert.ok(zoomedSvg.includes("is-zoomed"));
      assert.equal(zoomedSvg.includes("NaN"), false);

      const opening = projectDispatchReplay(graphFinal, 0);
      const first = projectDispatchReplay(graphFinal, 1);
      const firstEvent = graphFinal.timeline[0]!;
      assert.deepEqual(opening.edges, []);
      assert.equal(first.edges.length, 1);
      assert.deepEqual(first.edges.map((e) => [e.from, e.to, e.kind, e.mode, e.seq, e.count]),
        [[firstEvent.from_node, firstEvent.to_node, firstEvent.kind, "actual", firstEvent.seq, 1]]);
      assert.equal(first.nodes.some((n) => n.review_status === "pass"), false);
      const activeEdge = first.edges[0]!;
      const replaySvg = renderDispatchGraphSvg(first, { filterMode: "actual", activeEdgeIds: new Set([activeEdge.id]) });
      assert.equal(replaySvg.match(/class="graph-edge-pulse"/g)?.length, 1);
      assert.equal(replaySvg.includes("is-planned"), false);
    } finally {
      engine.shutdown();
      db.close();
    }
  });

  it("backfills dispatch graph from legacy swarms without dispatch_edges rows", () => {
    const dataDir = makeTempDir("poly-graph-backfill-");
    const db = new PolySwarmDB(dataDir);
    const config = loadPolySwarmConfig("/nonexistent-path");
    try {
      const swarm = db.createSwarm({ title: "Legacy Swarm", repo_root: dataDir });
      db.addWorker({
        swarm_id: swarm.id,
        name: "coder",
        role: "author",
        capability: "author",
        backend: "mock",
        workspace_mode: "share",
        workspace_path: dataDir,
      });
      db.addWorker({
        swarm_id: swarm.id,
        name: "checker",
        role: "verifier",
        capability: "verifier",
        backend: "mock",
        workspace_mode: "inherit",
        workspace_path: dataDir,
        review_of: "coder",
      });
      db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "coordinator",
        tag: "brief",
        text: "@coder build",
      });
      db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "checker",
        tag: "review_pass",
        text: "@coder @coordinator [review_pass] all good",
      });
      db.postBoardMessage({
        swarm_id: swarm.id,
        sender: "coordinator",
        tag: "done",
        text: "[merged] @coder branch merged",
      });

      const policy = resolveDispatchPolicy({ config, swarmId: swarm.id });
      const staffRoster = [
        { id: "st-coder", name: "搬砖工-1号", title: "开发", avatar: "leo" as const, backend: "codex" as const, model: "", role: "author" as const, capability: "author" as const, enabled: true, created_at: 1, updated_at: 1 },
      ];
      const graph = buildDispatchGraph({
        swarm,
        workers: db.listWorkers(swarm.id),
        boardMessages: db.readBoardMessages({ swarm_id: swarm.id, since: 0 }),
        persistedEdges: db.listDispatchEdges(swarm.id),
        workflows: [],
        policy,
        staffRoster,
      });
      // When staff_id is unset on coder, label still falls back to @coder
      assert.equal(graph.nodes.find((n) => n.id === "coder")?.label, "@coder");
      // With staff_id set, node.id remains coder while node.label displays employee name
      const linkedWorkers = db.listWorkers(swarm.id).map((w) =>
        w.name === "coder" ? { ...w, staff_id: "st-coder" } : w,
      );
      const linkedGraph = buildDispatchGraph({
        swarm,
        workers: linkedWorkers,
        boardMessages: db.readBoardMessages({ swarm_id: swarm.id, since: 0 }),
        persistedEdges: db.listDispatchEdges(swarm.id),
        workflows: [],
        policy,
        staffRoster,
      });
      assert.equal(linkedGraph.nodes.find((n) => n.id === "coder")?.id, "coder");
      assert.equal(linkedGraph.nodes.find((n) => n.id === "coder")?.label, "搬砖工-1号");
      // Duplicate resolved employee names disambiguate with (@seat) while keeping id unchanged
      const coderWorker = linkedWorkers.find((w) => w.name === "coder")!;
      const dupGraph = buildDispatchGraph({
        swarm,
        workers: [...linkedWorkers, { ...coderWorker, name: "coder-2" }],
        boardMessages: db.readBoardMessages({ swarm_id: swarm.id, since: 0 }),
        persistedEdges: db.listDispatchEdges(swarm.id),
        workflows: [],
        policy,
        staffRoster,
      });
      assert.equal(dupGraph.nodes.find((n) => n.id === "coder")?.id, "coder");
      assert.equal(dupGraph.nodes.find((n) => n.id === "coder")?.label, "搬砖工-1号 (@coder)");
      assert.equal(dupGraph.nodes.find((n) => n.id === "coder-2")?.id, "coder-2");
      assert.equal(dupGraph.nodes.find((n) => n.id === "coder-2")?.label, "搬砖工-1号 (@coder-2)");

      assert.equal(graph.backfilled, true);
      assert.equal(graph.summary.worker_count, 2);
      assert.equal(graph.summary.review_pass_count, 1);
      assert.ok(graph.edges.some((e) => e.from === "coordinator" && e.to === "coder" && e.kind === "dispatch"));
      assert.ok(graph.edges.some((e) => e.from === "checker" && e.to === "coder" && e.kind === "review_pass"));

      // Filter mode "actual" vs "planned"
      const actualOnly = layoutDispatchGraph(graph, "actual");
      assert.ok(actualOnly.edges.every((pe) => pe.edge.mode === "actual"));
      const plannedOnly = layoutDispatchGraph(graph, "planned");
      assert.equal(plannedOnly.edges.length, 0);

      // Cross-layer routing check: verifier (layer 3) -> coordinator (layer 0) across author (layer 2)
      assert.ok(
        actualOnly.edges.some((pe) => pe.isCrossLayer && Number.isFinite(pe.labelX) && Number.isFinite(pe.labelY)),
      );
      const crossSvg = renderDispatchGraphSvg(graph, { filterMode: "actual" });
      assert.ok(crossSvg.startsWith("<svg"));
      assert.equal(crossSvg.includes("NaN"), false);
      assert.equal(crossSvg.includes("is-planned"), false);
    } finally {
      db.close();
    }
  });

  it("handles large swarms with adaptive pill capsules, entry tags, long names, reduced motion, and empty views without dropping nodes or edges", () => {
    const authors: DispatchGraphNode[] = Array.from({ length: 6 }, (_, i) => ({
      id: `author-${i + 1}`,
      label: i === 0 ? "@super-long-frontend-architect-author-with-xss<img src=x>" : `@author-${i + 1}`,
      kind: "worker",
      layer: 2,
      is_planned_only: false,
      identity_id: "author",
      role: "author",
      backend: i % 2 === 0 ? "codex" : "grok",
      model: "gpt-5.2-codex-extra-long-model-name",
      state: i === 0 ? "working" : "waiting",
      turns: i + 1,
      total_tokens: (i + 1) * 150_000,
      review_status: i === 1 ? "pass" : "pending",
    }));
    const verifiers: DispatchGraphNode[] = Array.from({ length: 5 }, (_, i) => ({
      id: `verifier-${i + 1}`,
      label: `@verifier-${i + 1}`,
      kind: "worker",
      layer: 3,
      is_planned_only: false,
      identity_id: "verifier",
      role: "verifier",
      backend: "codex",
      model: "gpt-5.2-codex",
      state: "waiting",
      turns: 2,
      total_tokens: 45_000,
      review_status: "pending",
    }));
    const nodes: DispatchGraphNode[] = [
      { id: "user", label: "用户 (User)", kind: "user", layer: 0, is_planned_only: false, state: "active" },
      { id: "coordinator", label: "协调者 (Coordinator)", kind: "coordinator", layer: 0, is_planned_only: false, state: "active" },
      { id: "architect-1", label: "@architect-1", kind: "worker", layer: 1, is_planned_only: false, identity_id: "architect", role: "researcher", backend: "codex", model: "gpt-5.2-codex", state: "waiting", turns: 2, total_tokens: 80_000 },
      ...authors,
      ...verifiers,
      { id: "repo", label: "主干 (main)", kind: "repo", layer: 4, is_planned_only: false, state: "merged" },
    ];
    const edges: DispatchGraphEdge[] = [
      { id: "e-user", from: "user", to: "coordinator", kind: "handoff", mode: "actual", count: 1 },
      { id: "e-arch", from: "coordinator", to: "architect-1", kind: "dispatch", mode: "actual", count: 1 },
      ...authors.map((a, i): DispatchGraphEdge => ({
        id: `e-a-${i}`,
        from: "coordinator",
        to: a.id,
        kind: "dispatch",
        mode: "actual",
        count: 1,
      })),
      ...verifiers.map((v, i): DispatchGraphEdge => ({
        id: `e-v-${i}`,
        from: v.id,
        to: authors[i]!.id,
        kind: "review",
        mode: "actual",
        count: 1,
      })),
      { id: "e-merge", from: "author-2", to: "repo", kind: "merge", mode: "actual", count: 1 },
    ];
    const largeGraph: DispatchGraph = {
      swarm_id: "sw-large",
      title: "Large Mesh Swarm",
      backfilled: false,
      nodes,
      edges,
      timeline: [],
      summary: {
        worker_count: authors.length + verifiers.length + 1,
        planned_only_count: 0,
        actual_edge_count: edges.length,
        planned_edge_count: 0,
        review_pass_count: 1,
        review_fail_count: 0,
        pending_review_count: 5,
        fallback_count: 0,
        merge_count: 1,
      },
      generated_at: 1000,
    };

    const layout = layoutDispatchGraph(largeGraph, "all", { density: "auto" });
    assert.equal(layout.nodes.length, nodes.length, "must never drop nodes on large graphs");
    assert.equal(layout.edges.length, edges.length, "must never drop edges on large graphs");
    assert.equal(layout.nodes.find((n) => n.node.id === "user")?.shape, "entry");
    assert.equal(layout.nodes.find((n) => n.node.id === "coordinator")?.shape, "hub");
    assert.equal(layout.nodes.find((n) => n.node.id === "architect-1")?.shape, "card");
    assert.equal(layout.nodes.find((n) => n.node.id === "author-1")?.shape, "pill");
    assert.equal(layout.nodes.find((n) => n.node.id === "verifier-1")?.shape, "pill");
    assert.equal(layout.nodes.find((n) => n.node.id === "repo")?.shape, "hub");
    for (const pn of layout.nodes) {
      assert.ok(Number.isFinite(pn.x) && Number.isFinite(pn.y) && pn.w > 0 && pn.h > 0);
    }

    const activeSet = new Set(["e-a-0"]);
    const animatedSvg = renderDispatchGraphSvg(largeGraph, {
      filterMode: "all",
      activeEdgeIds: activeSet,
      animated: true,
      entryTags: [
        { id: "t1", label: "ON START", detail: "Wave <script>", tone: "light" },
        { id: "t2", label: "POLICY", detail: "3L", tone: "dark" },
      ],
      workerActivities: new Map([["author-1", "read_file"]]),
    });
    assert.ok(animatedSvg.includes("is-core-hub"));
    assert.ok(animatedSvg.includes("is-repo-hub"));
    assert.ok(animatedSvg.includes("graph-pill-node"));
    assert.ok(animatedSvg.includes("graph-edge-spark"));
    assert.equal(animatedSvg.match(/class="graph-dispatch-motion"/g)?.length, 6, "recorded dispatch links keep a visual flow without an active turn");
    assert.ok(animatedSvg.includes('data-convergence-from="author-1"'));
    assert.equal(animatedSvg.includes('data-convergence-from="author-2"'), false, "actual merge replaces the guide");
    assert.equal(animatedSvg.match(/data-graph-edge=/g)?.length, largeGraph.edges.length, "guides are not dispatch records");
    assert.ok(animatedSvg.includes('data-edge-from="coordinator"'));
    assert.equal(animatedSvg.includes("<img src=x>"), false);
    assert.equal(animatedSvg.includes("<script>"), false);
    assert.equal(animatedSvg.includes("NaN"), false);

    // Reduced motion strips animated spark & orbital spin classes
    const staticSvg = renderDispatchGraphSvg(largeGraph, {
      filterMode: "all",
      activeEdgeIds: activeSet,
      animated: false,
    });
    assert.equal(staticSvg.includes("graph-edge-spark"), false);
    assert.equal(staticSvg.includes("graph-dispatch-motion"), false);
    assert.ok(staticSvg.includes('data-convergence-from="author-1"'), "reduced motion keeps the path visible");
    assert.equal(staticSvg.includes("is-spinning"), false);

    // Empty planned filter yields safe empty state; coordinator-only omits fake right target
    const emptyPlanned = renderDispatchGraphSvg(largeGraph, { filterMode: "planned" });
    assert.ok(emptyPlanned.includes("graph-empty-state"));
    assert.equal(emptyPlanned.includes("mesh-convergence-guide"), false);

    const coordOnly: DispatchGraph = {
      ...largeGraph,
      nodes: [{ id: "coordinator", label: "协调者 (Coordinator)", kind: "coordinator", layer: 0, is_planned_only: false, state: "active" }],
      edges: [],
    };
    const coordOnlySvg = renderDispatchGraphSvg(coordOnly, { baseBranch: "main" });
    assert.ok(coordOnlySvg.includes("is-core-hub"));
    assert.equal(coordOnlySvg.includes("mesh-target-anchor"), false);

    // Worker swarm without repo shows passive target anchor for real baseBranch
    const noRepoYet: DispatchGraph = {
      ...largeGraph,
      nodes: nodes.filter((n) => n.kind !== "repo"),
      edges: edges.filter((e) => e.to !== "repo"),
    };
    const awaitingSvg = renderDispatchGraphSvg(noRepoYet, { baseBranch: "main" });
    assert.ok(awaitingSvg.includes("mesh-target-anchor"));
    assert.ok(awaitingSvg.includes('data-convergence-from="author-2"'));
    assert.ok(awaitingSvg.includes("main"));
  });

  it("computes adaptive fit zoom with readable floor and prevents replay future-state leakage before successful merge", () => {
    // 1. Fit zoom calculation across desktop, small-graph, and narrow mobile viewports
    assert.equal(
      computeGraphFitZoom({ viewWidth: 1390, viewHeight: 440, availWidth: 890, availHeight: 400 }),
      0.64,
    );
    assert.equal(
      computeGraphFitZoom({ viewWidth: 480, viewHeight: 240, availWidth: 890, availHeight: 400 }),
      1,
    );
    assert.equal(
      computeGraphFitZoom({ viewWidth: 1390, viewHeight: 440, availWidth: 320, availHeight: 380 }),
      GRAPH_FIT_MIN_ZOOM,
    );

    // 2. Replay isolation: step 0 & pre-merge steps must never leak future VERIFIED OUTPUT or Done state
    const settledGraph: DispatchGraph = {
      swarm_id: "sw-replay",
      title: "Replay Isolation Swarm",
      backfilled: false,
      nodes: [
        { id: "coordinator", label: "协调者 (Coordinator)", kind: "coordinator", layer: 0, is_planned_only: false, state: "completed" },
        { id: "dev", label: "@dev", kind: "worker", layer: 2, is_planned_only: false, identity_id: "author", role: "author", backend: "codex", model: "gpt-5.2-codex", state: "merged", turns: 3, total_tokens: 120_000, review_status: "pass" },
        { id: "rev", label: "@rev", kind: "worker", layer: 3, is_planned_only: false, identity_id: "verifier", role: "verifier", backend: "grok", model: "grok-4.7", state: "waiting", turns: 1, total_tokens: 30_000, review_status: "pass" },
        { id: "repo", label: "主干 (main)", kind: "repo", layer: 4, is_planned_only: false, state: "merged" },
      ],
      edges: [
        { id: "actual::coordinator::dev::dispatch", from: "coordinator", to: "dev", kind: "dispatch", mode: "actual", count: 1, seq: 1, created_at: 100 },
        { id: "actual::rev::dev::review_pass", from: "rev", to: "dev", kind: "review_pass", mode: "actual", count: 1, seq: 2, created_at: 200 },
        { id: "actual::dev::repo::merge", from: "dev", to: "repo", kind: "merge", mode: "actual", count: 1, seq: 3, created_at: 400 },
      ],
      timeline: [
        { id: 1, swarm_id: "sw-replay", from_node: "coordinator", to_node: "dev", kind: "dispatch", seq: 1, turn_id: null, label: "派发", meta_json: null, created_at: 100 },
        { id: 2, swarm_id: "sw-replay", from_node: "rev", to_node: "dev", kind: "review_pass", seq: 2, turn_id: null, label: "审校通过", meta_json: null, created_at: 200 },
        { id: 3, swarm_id: "sw-replay", from_node: "dev", to_node: "repo", kind: "merge", seq: 3, turn_id: null, label: "合并失败", meta_json: JSON.stringify({ ok: false }), created_at: 300 },
        { id: 4, swarm_id: "sw-replay", from_node: "dev", to_node: "repo", kind: "merge", seq: 4, turn_id: null, label: "合并成功", meta_json: JSON.stringify({ ok: true }), created_at: 400 },
      ],
      summary: {
        worker_count: 2,
        planned_only_count: 0,
        actual_edge_count: 3,
        planned_edge_count: 0,
        review_pass_count: 1,
        review_fail_count: 0,
        pending_review_count: 0,
        fallback_count: 0,
        merge_count: 1,
      },
      generated_at: 500,
    };

    // Step 0: 0 edges -> repo stays pending/dim/static, unreached workers show 未到达 (no VERIFIED OUTPUT, no Done, no 审校✓)
    const step0 = projectDispatchReplay(settledGraph, 0);
    assert.equal(step0.edges.length, 0);
    assert.equal(step0.nodes.find((n) => n.id === "repo")?.state, "planned");
    assert.equal(step0.nodes.find((n) => n.id === "dev")?.state, "planned");
    assert.equal(step0.nodes.find((n) => n.id === "dev")?.review_status, null);
    const svg0 = renderDispatchGraphSvg(step0, { filterMode: "actual", animated: true, replaying: true });
    assert.ok(svg0.includes("is-pending-repo"));
    assert.ok(svg0.includes("待合流"));
    assert.ok(svg0.includes("is-unreached"));
    assert.ok(svg0.includes("未到达"));
    assert.equal(svg0.includes("VERIFIED OUTPUT"), false);
    assert.equal(svg0.includes("mesh-convergence-guide"), false);
    assert.equal(svg0.match(/class="mesh-hub-aura"/g)?.length ?? 0, 1, "only coordinator has aura before merge");
    assert.equal(svg0.includes("is-spinning"), false);
    assert.equal(svg0.includes("is-bar-"), false);
    assert.equal(svg0.includes("审校✓"), false);
    assert.equal(svg0.includes("已合入"), false);
    assert.equal(svg0.includes("Done"), false);

    // Step 2: after review_pass, before merge -> dev shows 审校✓, rev reached, repo STILL pending/dim
    const step2 = projectDispatchReplay(settledGraph, 2);
    assert.equal(step2.nodes.find((n) => n.id === "dev")?.review_status, "pass");
    assert.equal(step2.nodes.find((n) => n.id === "repo")?.state, "planned");
    const svg2 = renderDispatchGraphSvg(step2, { filterMode: "actual", animated: true, replaying: true });
    assert.ok(svg2.includes("审校✓"));
    assert.ok(svg2.includes("is-pending-repo"));
    assert.equal(svg2.includes("VERIFIED OUTPUT"), false);
    assert.equal(svg2.includes("graph-dispatch-motion"), false, "replay highlights the latest event only");
    assert.ok(svg2.includes('data-convergence-from="dev"'));

    // Step 3: after failed merge (ok: false) -> repo STILL pending, no VERIFIED OUTPUT
    const step3 = projectDispatchReplay(settledGraph, 3);
    assert.equal(step3.nodes.find((n) => n.id === "repo")?.state, "planned");
    const svg3 = renderDispatchGraphSvg(step3, { filterMode: "actual", animated: true, replaying: true });
    assert.ok(svg3.includes("is-pending-repo"));
    assert.equal(svg3.includes("VERIFIED OUTPUT"), false);
    assert.match(svg3, /dev → repo · 合并受阻/);

    // Step 4: after successful merge (ok: true) -> repo lights up as VERIFIED OUTPUT and dev becomes 已合入, with identical node coordinates
    const step4 = projectDispatchReplay(settledGraph, 4);
    assert.equal(step4.nodes.find((n) => n.id === "repo")?.state, "merged");
    assert.equal(step4.nodes.find((n) => n.id === "dev")?.state, "merged");
    const svg4 = renderDispatchGraphSvg(step4, { filterMode: "actual", animated: true, replaying: true });
    assert.ok(svg4.includes("VERIFIED OUTPUT"));
    assert.ok(svg4.includes("已合入"));
    assert.equal(svg4.includes("is-pending-repo"), false);
    assert.equal(svg4.includes('data-convergence-from="dev"'), false);
    assert.equal(svg4.match(/class="mesh-hub-aura"/g)?.length ?? 0, 2, "both coordinator and merged repo have aura");

    const history = settledGraph.timeline;
    const timelineIds = (filter: "merge" | "alert" | "dispatch", actor: string | null) =>
      selectTimelineEvents(history, { filter, actor, milestones: false }).selected.map(({ event }) => event.id);
    assert.deepEqual(timelineIds("merge", null), [4], "successful merges never include blocked attempts");
    assert.deepEqual(timelineIds("alert", null), [3]);
    assert.deepEqual(timelineIds("dispatch", "dev"), [1]);
    assert.deepEqual(timelineIds("dispatch", "rev"), []);

    const layout0 = layoutDispatchGraph(step0, "actual");
    const layout4 = layoutDispatchGraph(step4, "actual");
    assert.deepEqual(
      layout0.nodes.map((pn) => [pn.node.id, pn.x, pn.y]),
      layout4.nodes.map((pn) => [pn.node.id, pn.x, pn.y]),
      "replay node coordinates must remain stable across steps",
    );
  });
});
