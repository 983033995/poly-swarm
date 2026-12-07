import test from "node:test";
import assert from "node:assert/strict";
import { createBuiltinWorkflowDraft } from "../src/shared/deliverable_workflows.js";
import { deliverableWorkflowValidationMessages, renderDeliverableWorkflowPanel, renderTeamWorkflowDefaultsPanel } from "../src/ui/views_deliverable_workflow.js";
import type { DeliverableWorkflowData } from "../src/ui/views_deliverable_workflow.js";

function makeData(templateId: "analysis_research" | "business_decision" | "article_writing" | "short_video_plan" = "business_decision"): DeliverableWorkflowData {
  return {
    draft: createBuiltinWorkflowDraft(templateId),
    revision: 4,
    templates: [],
    run: null,
    seats: [{ capability:"verifier", id: "agy-assistant", name: "辅助账号", company_name: "AGY 辅助账号", backend: "agy" }],
  };
}

const options = (data: DeliverableWorkflowData, patch: Partial<Parameters<typeof renderDeliverableWorkflowPanel>[0]> = {}) => ({
  data, open: true, loading: false, busy: false, dirty: false, readOnly: false, error: null,
  pendingAssignees: {}, pendingReturnReason: "", showRerun: false,
  selectedStepId: null, contextOpen: false, ...patch,
});

test("team architecture owns defaults; the task view owns inputs and execution", () => {
  const data = makeData();
  data.draft.materials = [{label:"private source",content:"private notes"}];
  const config = renderTeamWorkflowDefaultsPanel({
    teams: [{team: {id:"team-a",name:"Editorial"}}] as Parameters<typeof renderTeamWorkflowDefaultsPanel>[0]["teams"],
    teamId:"team-a",workflowId:"business_decision",data:{team_id:"team-a",workflow_id:"business_decision",enabled:true,...data},loading:false,busy:false,dirty:true,error:null,
    selectedStepId:"independent_challenge",
  });
  assert.match(config, /data-team-workflow-preset/);
  assert.match(config, /data-team-dwf-staff="independent_challenge"/);
  assert.match(config, /data-action="team-dwf-save"/);
  assert.match(config, /辅助账号/);
  assert.doesNotMatch(config, /private notes|data-dwf-material-|data-action="dwf-start"/);
  const task = renderDeliverableWorkflowPanel(options(data));
  assert.match(task, /data-action="dwf-go-team-architecture"/);
  assert.match(task, /data-action="dwf-start"/);
  assert.doesNotMatch(task, /data-team-workflow-preset|data-action="team-dwf-save"|private notes/);
  assert.match(renderDeliverableWorkflowPanel(options(data,{contextOpen:true})), /private notes/);
});

test("switching teams never displays pending defaults from the previous team", () => {
  const data = makeData();
  const html = renderTeamWorkflowDefaultsPanel({
    teams: [{team:{id:"team-b", name:"Second"}}] as Parameters<typeof renderTeamWorkflowDefaultsPanel>[0]["teams"],
    teamId:"team-b",workflowId:"business_decision",data:{team_id:"team-a",workflow_id:"business_decision",enabled:true,...data},loading:true,busy:false,dirty:false,error:null,selectedStepId:null,
  });
  assert.match(html, /Second/);
  assert.doesNotMatch(html, /data-team-dwf-staff|data-action="team-dwf-save"/);
});

test("same team keeps independent research and technical preset settings", () => {
  const research = makeData("analysis_research");
  research.seats.push({ capability: "architect", id: "research-architect", name: "调研架构师", company_name: "Research", backend: "agy" });
  const researchTask = renderDeliverableWorkflowPanel(options(research, { selectedStepId: "research_report" }));
  assert.match(researchTask, /开始分析调研/);
  assert.doesNotMatch(researchTask, /开始业务决策/);
  const researchHtml = renderTeamWorkflowDefaultsPanel({
    teams:[{team:{id:"team-a",name:"One team"}}] as Parameters<typeof renderTeamWorkflowDefaultsPanel>[0]["teams"],
    teamId:"team-a",workflowId:"analysis_research",
    data:{team_id:"team-a",workflow_id:"analysis_research",enabled:true,...research},
    loading:false,busy:false,dirty:false,error:null,selectedStepId:"research_report",
  });
  assert.match(researchHtml,/data-team-workflow-preset/);
  assert.match(researchHtml, /<option value="research-architect"[^>]*>调研架构师/);
  assert.match(researchHtml,/data-team-dwf-preset-enabled[^>]*checked/);
  assert.match(researchHtml,/明确问题与证据范围/);
  assert.match(researchHtml,/形成结论与依据/);
  assert.match(researchHtml,/收集可核实的证据/);
  assert.match(researchHtml,/只读调研/);
  assert.match(researchHtml,/source/i);
  assert.doesNotMatch(researchHtml,/data-team-dwf-template/);

  const codeHtml = renderTeamWorkflowDefaultsPanel({
    teams:[{team:{id:"team-a",name:"One team"}}] as Parameters<typeof renderTeamWorkflowDefaultsPanel>[0]["teams"],
    teamId:"team-a",workflowId:"reviewed_change",
    data:{team_id:"team-a",workflow_id:"reviewed_change",enabled:false,draft:null,revision:3,seats:[]},
    loading:false,busy:false,dirty:true,error:null,selectedStepId:null,
  });
  assert.match(codeHtml,/data-team-dwf-preset-enabled/);
  assert.doesNotMatch(codeHtml,/data-team-dwf-preset-enabled[^>]*checked/);
  assert.match(codeHtml,/技术协作/);
  assert.doesNotMatch(codeHtml,/data-team-dwf-template|data-team-dwf-staff|data-team-dwf-overall-acceptance/);
  assert.match(codeHtml,/data-action="team-dwf-save"/);
});

test("preview-only templates cannot expose a start action", () => {
  const data = makeData("article_writing");
  const html = renderDeliverableWorkflowPanel(options(data));
  assert.match(html, /流程预览/);
  assert.doesNotMatch(html, /data-action="dwf-start"/);
});

test("history/read-only mode hides editing and run actions", () => {
  const data = makeData();
  const html = renderDeliverableWorkflowPanel(options(data, { readOnly: true }));
  assert.doesNotMatch(html, /data-action="dwf-save"/);
  assert.doesNotMatch(html, /data-action="dwf-start"/);
  assert.match(html, /历史任务只读/);
});

test("route receipt makes technical routing explicit without showing the business editor", () => {
  const data=makeData();
  const html=renderDeliverableWorkflowPanel(options(data,{
    route:{workflow_id:"reviewed_change",reason:"目标是修改仓库程序并通过审校。",deliverable:"隔离分支中的已验证代码修改",status:"started"},
  }));
  assert.match(html,/研发变更/);
  assert.match(html,/目标是修改仓库程序/);
  assert.match(html,/隔离分支中的已验证代码修改/);
  assert.match(html,/data-action="set-flow-section" data-section="graph"/);
  assert.doesNotMatch(html,/<div class="dwf-editor">/);
});

test("task content and unavailable locked seats are escaped and explicit", () => {
  const data = makeData();
  data.draft.objective = "<img src=x onerror=alert(1)>";
  data.draft.steps.find((step) => step.id === "evidence_scan")!.staff_id = "removed-seat";
  const html = renderDeliverableWorkflowPanel(options(data, {selectedStepId:"evidence_scan"}));
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img/);
  assert.match(html, /指定席位不可用：removed-seat/);
});

test("draft validation is surfaced before start", () => {
  const data = makeData();
  data.draft.objective = "";
  const blockers = deliverableWorkflowValidationMessages(data);
  assert.ok(blockers.length > 0);
  const html = renderDeliverableWorkflowPanel(options(data));
  assert.match(renderDeliverableWorkflowPanel(options(data, {contextOpen:true})), /dwf-validation/);
  assert.match(html, /data-action="dwf-start"[^>]*disabled/);
});
