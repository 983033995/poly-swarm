import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { PolySwarmDB } from "../src/core/db.js";
import { PolySwarmEngine } from "../src/core/engine.js";
import { loadPolySwarmConfig } from "../src/core/config.js";
import { startDashboardHttpServer } from "../src/server/http.js";
import { createBuiltinWorkflowDraft } from "../src/shared/deliverable_workflows.js";
import { DELIVERABLE_REQUEST, deliverableAction, TEAM_WORKFLOW_DEFAULT_REQUEST, teamWorkflowDefaultAction } from "../src/server/deliverable_actions.js";
import { TeamActionError } from "../src/server/team_actions.js";

function makeTeamTask(db: PolySwarmDB, root: string, name: string) {
  const team = db.createTeam({ name, repo_root: root });
  const swarm = db.createSwarm({ title: `${name} task`, repo_root: root, team_id: team.id });
  db.updateTeam(team.id, { active_swarm_id: swarm.id });
  return { team: db.getTeam(team.id)!, swarm };
}

function assertTeamError(action: () => unknown, status: number) {
  assert.throws(action, (error: unknown) =>
    error instanceof TeamActionError && error.status === status,
  );
}

it("shares only reusable settings within a project; rejects stale, foreign-origin and historical writes", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "poly-deliverable-actions-"));
  const db = new PolySwarmDB(root);
  const engine = new PolySwarmEngine({db,config:loadPolySwarmConfig(path.join(root,"backends.json"))});
  const first = db.createSwarm({title:"first",repo_root:root});
  const other = db.createSwarm({title:"second",repo_root:root});
  const outside = db.createSwarm({title:"outside",repo_root:path.join(root,"elsewhere")});
  const server = startDashboardHttpServer(engine,0);
  try {
    await once(server, "listening");
    const url = "http://127.0.0.1:"+(server.address() as AddressInfo).port;
    const post = (op:string, fields:Record<string,unknown> = {}, origin = url) =>
      fetch(url+"/api/deliverable-workflow",{method:"POST", headers:{"content-type":"application/json",Origin:origin},
        body:JSON.stringify({op,swarm_id:first.id,action_token:engine.getUiActionToken(),...fields})});
    const draft = {...createBuiltinWorkflowDraft("business_decision"),objective:"PRIVATE-TRIAL-47"};
    assert.equal((await post("save_draft",{draft,expected_revision:0},"http://localhost:1")).status,403);
    assert.equal((await post("save_draft",{draft,expected_revision:0,action_token:"wrong"})).status,403);
    assert.equal((await post("save_draft",{draft,expected_revision:0})).status,200);
    assert.equal((await post("save_draft",{draft,expected_revision:0})).status,409);
    const saved = await post("save_template",{name:"Review a channel",expected_revision:1});
    assert.equal(saved.status,200,await saved.text());
    const reused = await (await post("get",{swarm_id:other.id})).json() as {revision:number;templates:{id:string}[]};
    assert.equal(reused.templates.length,1);
    assert.equal(reused.revision,0);
    const templateId = reused.templates[0]!.id;
    const applied = await post("apply_template",{swarm_id:other.id,template_id:templateId,expected_revision:0});
    assert.equal(applied.status,200,await applied.text());
    assert.equal((await post("apply_template",{swarm_id:outside.id,template_id:templateId,expected_revision:0})).status,404);
    assert.doesNotMatch(JSON.stringify(reused),/PRIVATE-TRIAL-47/);
    assert.equal(((await (await post("get",{swarm_id:outside.id})).json()) as {templates:unknown[]}).templates.length,0);
    const closed = db.createTeam({name:"historic",repo_root:root,active_swarm_id:other.id});
    const historical = db.createSwarm({title:"history",repo_root:root,team_id:closed.id});
    assert.equal((await post("save_draft",{swarm_id:historical.id,draft,expected_revision:0})).status,409);
    const preview = createBuiltinWorkflowDraft("short_video_plan");
    assert.equal((await post("save_draft",{draft:preview,expected_revision:1})).status,200);
    assert.equal((await post("start",{request_id:"no-render",expected_revision:2})).status,400);
    assert.equal(db.listWorkflows(null).length,0,"save and preview must not start any steps");
    const wf = db.createWorkflow({swarm_id:first.id,description:"memo",definition:{description:"memo",
      phases:[{name:"first",mode:"pipeline",steps:[{id:"decision_brief",prompt:"PRIVATE-TRIAL-47",expected_company_id:"fixture-company"}]}]}});
    db.completeWorkflow(wf.id,{status:"completed",results:{decision_brief:"PRIVATE-TRIAL-47"}});
    assert.doesNotMatch(JSON.stringify(db.listDashboardWorkflows()),/PRIVATE-TRIAL-47/);
    assert.match(JSON.stringify(db.listWorkflows(first.id)),/PRIVATE-TRIAL-47/);
  } finally {
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    engine.shutdown();
    db.close();
    rmSync(root,{recursive:true,force:true});
  }
});

describe("team workflow defaults", () => {
  it("isolates team defaults and snapshots task defaults at creation time", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "poly-team-workflow-default-"));
    const db = new PolySwarmDB(root);
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(path.join(root, "backends.json")) });
    try {
      const firstTeam = db.createTeam({ name: "渠道团队", repo_root: root });
      const secondTeam = db.createTeam({ name: "内容团队", repo_root: root });

      const firstDefault = teamWorkflowDefaultAction(engine, { op: "get", team_id: firstTeam.id });
      assert.equal(firstDefault.revision, 0);
      assert.equal(firstDefault.draft.title, "");
      assert.equal(firstDefault.draft.objective, "");
      assert.deepEqual(firstDefault.draft.materials, []);
      assert.deepEqual(firstDefault.seats, []);

      const reusable = createBuiltinWorkflowDraft("business_decision", "PRIVATE-TASK-TITLE");
      reusable.objective = "PRIVATE-OBJECTIVE-62";
      reusable.audience = "PRIVATE-AUDIENCE-62";
      reusable.materials = [{ label: "private.csv", content: "PRIVATE-MATERIAL-62" }];
      reusable.acceptance = ["Team version one check"];
      reusable.steps.find((step) => step.id === "market_estimate")!.enabled = true;
      const savedDefault = teamWorkflowDefaultAction(engine, {
        op: "save",
        team_id: firstTeam.id,
        expected_revision: 0,
        draft: reusable,
      });
      assert.equal(savedDefault.revision, 1);
      assert.equal(savedDefault.draft.title, "");
      assert.equal(savedDefault.draft.objective, "");
      assert.equal(savedDefault.draft.audience, "");
      assert.deepEqual(savedDefault.draft.materials, []);
      assert.deepEqual(savedDefault.draft.acceptance, ["Team version one check"]);
      assert.equal(savedDefault.draft.steps.find((step) => step.id === "market_estimate")!.enabled, true);
      assert.doesNotMatch(JSON.stringify(db.getAppKv(`team_workflow_default:${firstTeam.id}`)), /PRIVATE-|private\.csv/);

      const taskBeforeDefaultEdit = db.createSwarm({
        title: "Task frozen on team default v1",
        repo_root: root,
        team_id: firstTeam.id,
      });
      db.updateTeam(firstTeam.id, { active_swarm_id: taskBeforeDefaultEdit.id });
      const frozenTask = db.createSwarm({
        title: "First opened after team default v2",
        repo_root: root,
        team_id: firstTeam.id,
      });
      const longTitleTask = db.createSwarm({
        title: "Task ".repeat(300),
        repo_root: root,
        team_id: firstTeam.id,
      });
      db.updateTeam(firstTeam.id, { active_swarm_id: longTitleTask.id });
      const longTitleDraft = await deliverableAction(engine, { op: "get", swarm_id: longTitleTask.id });
      assert.equal(longTitleDraft.draft.title.length, 500);

      const taskLocal = createBuiltinWorkflowDraft("business_decision", taskBeforeDefaultEdit.title);
      taskLocal.objective = "TASK-LOCAL-OBJECTIVE";
      taskLocal.acceptance = ["Task-specific check"];
      db.updateTeam(firstTeam.id, { active_swarm_id: taskBeforeDefaultEdit.id });
      await deliverableAction(engine, {
        op: "save_draft",
        swarm_id: taskBeforeDefaultEdit.id,
        expected_revision: 0,
        draft: taskLocal,
      });

      const newerDefault = createBuiltinWorkflowDraft("business_decision");
      newerDefault.acceptance = ["Team version two check"];
      const updatedDefault = teamWorkflowDefaultAction(engine, {
        op: "save",
        team_id: firstTeam.id,
        expected_revision: 1,
        draft: newerDefault,
      });
      assert.equal(updatedDefault.revision, 2);

      // createSwarm seeds revision zero, so reading after a team-default update
      // still uses the version that was in effect when this task was created.
      const inheritedAfterUpdate = await deliverableAction(engine, { op: "get", swarm_id: frozenTask.id });
      assert.equal(inheritedAfterUpdate.draft.title, frozenTask.title);
      assert.equal(inheritedAfterUpdate.inherited_team_default_revision, 1);
      assert.deepEqual(inheritedAfterUpdate.draft.acceptance, ["Team version one check"]);
      assert.equal(inheritedAfterUpdate.draft.objective, "");
      assert.deepEqual(inheritedAfterUpdate.draft.materials, []);

      const savedTaskAfterDefaultUpdate = await deliverableAction(engine, {
        op: "get",
        swarm_id: taskBeforeDefaultEdit.id,
      });
      assert.deepEqual(savedTaskAfterDefaultUpdate.draft.acceptance, ["Task-specific check"]);
      assert.equal(savedTaskAfterDefaultUpdate.draft.objective, "TASK-LOCAL-OBJECTIVE");

      db.updateTeam(firstTeam.id, { active_swarm_id: frozenTask.id });
      const savedFrozen = await deliverableAction(engine, {
        op: "save_draft",
        swarm_id: frozenTask.id,
        expected_revision: 0,
        draft: inheritedAfterUpdate.draft,
      });
      assert.deepEqual(savedFrozen.draft.acceptance, ["Team version one check"]);

      const secondDefault = teamWorkflowDefaultAction(engine, { op: "get", team_id: secondTeam.id });
      assert.equal(secondDefault.revision, 0);
      assert.deepEqual(secondDefault.draft.acceptance, []);
      assert.equal(secondDefault.draft.steps.find((step) => step.id === "market_estimate")!.enabled, false);
      const secondSwarm = db.createSwarm({ title: "Second team task", repo_root: root, team_id: secondTeam.id });
      db.updateTeam(secondTeam.id, { active_swarm_id: secondSwarm.id });
      const secondTeamUpdated = teamWorkflowDefaultAction(engine, {
        op: "save",
        team_id: secondTeam.id,
        expected_revision: 0,
        draft: { ...createBuiltinWorkflowDraft("business_decision"), acceptance: ["Second team only"] },
      });
      assert.deepEqual(secondTeamUpdated.draft.acceptance, ["Second team only"]);
      assert.deepEqual(teamWorkflowDefaultAction(engine, { op: "get", team_id: firstTeam.id }).draft.acceptance, ["Team version two check"]);
      assert.equal(db.listWorkflows(null).length, 0);
    } finally {
      engine.shutdown();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires a live team and uses revision compare-and-swap for saves", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "poly-team-workflow-version-"));
    const db = new PolySwarmDB(root);
    const engine = new PolySwarmEngine({ db, config: loadPolySwarmConfig(path.join(root, "backends.json")) });
    try {
      assertTeamError(() => teamWorkflowDefaultAction(engine, { op: "get", team_id: "tm-missing" }), 404);
      const team = db.createTeam({ name: "Versioned", repo_root: root });
      const draft = createBuiltinWorkflowDraft("business_decision");
      draft.acceptance = ["One measurable condition"];
      assertTeamError(() => teamWorkflowDefaultAction(engine, { op: "save", team_id: team.id, draft }), 400);
      assertTeamError(() => teamWorkflowDefaultAction(engine, { op: "save", team_id: team.id, expected_revision: 2, draft }), 409);
      const saved = teamWorkflowDefaultAction(engine, { op: "save", team_id: team.id, expected_revision: 0, draft });
      assert.equal(saved.revision, 1);
      assertTeamError(() => teamWorkflowDefaultAction(engine, { op: "save", team_id: team.id, expected_revision: 0, draft }), 409);
      assert.equal(TEAM_WORKFLOW_DEFAULT_REQUEST.safeParse({ op: "get", team_id: team.id, surprise: true }).success, false);
      assert.equal(DELIVERABLE_REQUEST.safeParse({
        op: "reassign",
        swarm_id: "sw-invalid",
        run_id: "run-invalid",
        run_revision: 0,
        step_id: "decision_brief",
        staff_id: "a name with spaces",
      }).success, false);
    } finally {
      engine.shutdown();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
