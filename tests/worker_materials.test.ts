import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { MATERIAL_GRANTS, runWithWorkerMaterials } from "../src/core/worker_materials.js";
import type { BackendId } from "../src/shared/types.js";
import type { AdapterRunInput, AdapterRunResult, WorkerAdapter, NormalizedEvent } from "../src/core/adapters/base.js";

const sha = "a".repeat(40);
const reference = {id:"other",source:{repo:"sibling",commit:sha,path:"a.ts",first_line:2,text:"cross-private-value"}};
const need = (id:string, fields = {}) => "[need] " + JSON.stringify({id,reason:"verify the cited line",...fields});
const result = (reply:string):AdapterRunResult => ({ok:true,outputText:reply,finalReply:reply,sessionId:"session",errorKind:"none",
  toolCallsCount:1,durationMs:1,exitCode:0,usage:{accuracy:"exact",input_tokens:4,output_tokens:3,total_tokens:7,cost_usd:.01}});
function seat(impl:(input:AdapterRunInput)=>Promise<AdapterRunResult>): WorkerAdapter {
  return {id:"mock",capabilities:{supportsResume:true},runTurn:impl} as WorkerAdapter;
}
const basic = (cwd:string, events:NormalizedEvent[]=[]):AdapterRunInput=>({cwd,mode:"readonly",prompt:"Compare versions",timeoutMs:10000,hookMetricsDir:cwd,onEvent:e=>events.push(e)});

it("serves requested Git lines from the authorized commit and supplies a sibling excerpt only to the requesting seat",async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"poly-materials-"));
  try {
    const git=(...args:string[])=>execFileSync("git",args,{cwd:dir,encoding:"utf8"});
    git("init","-q");fs.mkdirSync(path.join(dir,"src"));const f=path.join(dir,"src","sample.txt");
    fs.writeFileSync(f,"not selected\nfrozen answer\n");git("add","--","src/sample.txt");git("-c","user.name=Test","-c","user.email=t@local","commit","-qm","fixture");
    const commit=git("rev-parse","HEAD").trim();fs.writeFileSync(f,"dirty answer\n");
    const events:NormalizedEvent[]=[],calls:AdapterRunInput[]=[];
    const adapter=seat(async i=>{
      calls.push(i);
      if(calls.length===1) {assert.doesNotMatch(i.prompt,/frozen answer|cross-private-value/);return result(need("current",{path:"src/sample.txt",first_line:2,last_line:2}));}
      assert.equal(i.sessionId,"session");assert.match(i.prompt,/frozen answer/);assert.doesNotMatch(i.prompt,/dirty answer|not selected/);
      if(calls.length===2){assert.doesNotMatch(i.prompt,/cross-private-value/);return result(need("other"));}
      assert.match(i.prompt,/cross-private-value/);return result("[done] comparison");
    });
    const res=await runWithWorkerMaterials(adapter,basic(dir,events),MATERIAL_GRANTS.parse([{id:"current",directory:"src",commit},reference]));
    assert.equal(res.ok,true);assert.equal(res.finalReply,"[done] comparison");assert.equal(res.usage.total_tokens,21);assert.equal(res.toolCallsCount,3);
    assert.deepEqual(events.filter(e=>e.title==="Host supplied evidence").map(e=>JSON.parse(e.content).origin),["host_git","coordinator_excerpt"]);
    assert.doesNotMatch(JSON.stringify(events),/frozen answer|cross-private-value/);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

it("does not replay writes, call a new provider after refusal, or repeat the same material request",async()=>{
  for (const variant of ["write","unexpected-write","refused","repeat","unknown","escape","malformed","progress-only"]){
    const inputs=basic(os.tmpdir());if(variant==="write")inputs.mode="write";
    let calls=0;
    const r=await runWithWorkerMaterials(seat(async i=>{
      calls++;
      if(variant==="refused")i.onEvent({kind:"error",content:"permission denied"});
      const reply=result(variant==="escape"?need("local",{path:"../escape",first_line:1,last_line:2}):variant==="unknown"?need("missing"):variant==="malformed"?"[need] invalid":need("other"));
      if(variant==="progress-only")reply.finalReply=null;
      if(variant==="unexpected-write")reply.hadFileChange=true;
      return reply;
    }),inputs,[reference,{id:"local",commit:sha,directory:"src"}]);
    assert.equal(r.ok,false,variant);assert.equal(r.errorKind,"evidence_missing",variant);
    assert.equal(calls,variant==="repeat"?2:1,variant);
  }
});

it("keeps workbench materials on their selected step, omits disabled steps, and validates the source range", async()=>{
  const {stepMaterialInputs,renderStepMaterialEditor}=await import("../src/ui/step_materials.js");
  const d={repo:"sibling",commit:sha,path:"src/sample.ts",text:"<script>source</script>",firstLine:"12",literal:"needle"};
  const mapping=stepMaterialInputs({research:d,disabled:{text:"should not be sent"}},["research","verify"]);
  assert.deepEqual(Object.keys(mapping),["research"]);
  assert.deepEqual(mapping.research?.requires,["text_search"]);
  assert.deepEqual(mapping.research?.operation_scope,{text_search:{literal:"needle"}});
  assert.equal(mapping.research?.sources?.[0]?.first_line,12);
  assert.doesNotMatch(renderStepMaterialEditor("research",d,false),/<script>/);
  assert.throws(()=>stepMaterialInputs({scope:{repo:"sibling",text:"incomplete"}},["scope"]));
});

it("preflight rejects missing grants before spending a turn",async()=>{
  const {prepareWorkerInputs}=await import("../src/core/prepare_worker_inputs.js");
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"unavailable-grant-"));
  try{
    execFileSync("git",["init","-q"],{cwd:dir});
    await assert.rejects(prepareWorkerInputs(dir,false,{on_request:[{id:"docs",commit:sha,directory:"docs"}]}),/docs requires an existing commit/);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

it("executes the real workflow DAG with step-private material and blocks a read-only answer when a personal search was required",async()=>{
  const {PolySwarmEngine}=await import("../src/core/engine.js");
  const {PolySwarmDB}=await import("../src/core/db.js");
  const {AdapterRegistry}=await import("../src/core/adapters/registry.js");
  const {loadPolySwarmConfig}=await import("../src/core/config.js");
  const {WorkflowRunner}=await import("../src/core/workflow.js");
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"poly-private-dag-"));
  const db=new PolySwarmDB(path.join(dir,"data"));
  const calls:string[]=[];
  class Fixture extends AdapterRegistry{
    override get(id:BackendId) {
      const adapter=super.get(id);
      if(id!=="mock")return adapter;
      return {...adapter,capabilities:adapter.capabilities,runTurn:async(i:AdapterRunInput)=>{
        calls.push(i.prompt);
        if(i.prompt.includes("compare pinned excerpts")&&!i.prompt.includes("Requested evidence from the coordinator"))return result(need("other"));
        if(i.prompt.includes("personal search")) {
          i.onEvent({kind:"tool_call",title:"read_file",content:'{"path":"file"}'});
          i.onEvent({kind:"tool_result",title:"read_file",content:"I already know the answer",meta:{status:"done"}});
        }
        return result(i.prompt.includes("Final deliverable schema") ? JSON.stringify({conclusion:"derived answer"}) : "[done] derived answer");
      }} as WorkerAdapter;
    }
  }
  const engine=new PolySwarmEngine({db,registry:new Fixture(),config:loadPolySwarmConfig(path.join(dir,"missing.json"))});
  try {
    const swarm=await engine.createSwarm({title:"DAG material test",repo_root:dir});
    const frozen=await engine.addWorker({swarm_id:swarm.id,name:"private-reader",role:"researcher",workspace_mode:"inherit",
      backend:"mock",brief:"Wait for source",inputs:{on_request:[reference]},auto_fallback:true,deferWake:true});
    assert.equal(frozen.worker.auto_fallback,0);
    await assert.rejects(engine.switchWorkerBackend({swarm_id:swarm.id,name:"private-reader",backend:"codex"}),/private evidence/);
    const runner=new WorkflowRunner(engine);
    const wf=await runner.run({swarm_id:swarm.id,description:"private per-step grant",phases:[{name:"compare",mode:"pipeline",steps:[
      {id:"compare",backend:"mock",prompt:"compare pinned excerpts",json_schema:{type:"object",required:["conclusion"],properties:{conclusion:{type:"string"}}},worker_inputs:{on_request:[reference]}},
      {id:"independent",backend:"mock",prompt:"independent assessment of {{compare}}"},
    ]}]});
    assert.equal(wf.status,"completed",wf.error??"");
    assert.equal(calls.length,3);assert.doesNotMatch(calls[0]!,/cross-private-value/);
    assert.match(calls[1]!,/cross-private-value/);assert.doesNotMatch(calls[2]!,/cross-private-value/);
    assert.doesNotMatch(wf.definition_json,/cross-private-value/);
    const failed=await runner.run({swarm_id:swarm.id,description:"do not accept known-file reads as search",phases:[{name:"lookup",mode:"pipeline",steps:[
      {id:"find",backend:"mock",prompt:"personal search",worker_inputs:{requires:["text_search"]}},
    ]}]});
    assert.equal(failed.status,"failed");assert.match(failed.error??"",/evidence_missing/);
    assert.doesNotMatch(failed.results_json??"",/derived answer/);
  } finally {await engine.shutdown();db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
