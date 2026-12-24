import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  mergeModelOptions,
  parseAgyModelsOutput,
  parseCodeBuddyModelsFromHelp,
  parseCursorModelsOutput,
  parseQoderModelsOutput,
  parseTraeModelsOutput,
} from "../src/core/adapters/models.js";
import { AgyAdapter } from "../src/core/adapters/agy.js";
import { BaseCliAdapter, classifyError, createTurnTracker, spawnStreamingCli, type AdapterTurnApprovalBridge } from "../src/core/adapters/base.js";
import type { NormalizedEvent } from "../src/core/adapters/base.js";
import { createWorkerOperationProofTracker, trackWorkerOperationProof } from "../src/core/worker_proof.js";
import { CodeBuddyAdapter, extractCodeBuddyTurnCredits } from "../src/core/adapters/codebuddy.js";
import { ClaudeCodeAdapter } from "../src/core/adapters/claude_code.js";
import { CodexAdapter } from "../src/core/adapters/codex.js";
import { CursorAdapter } from "../src/core/adapters/cursor.js";
import { GrokAdapter } from "../src/core/adapters/grok.js";
import { MockAdapter } from "../src/core/adapters/mock.js";
import { OpenCodeAdapter } from "../src/core/adapters/opencode.js";
import { decodeByteArrayOutput, extractBlockedAction } from "../src/core/adapters/permissions.js";
import { extractQoderResultCredits, QoderAdapter } from "../src/core/adapters/qoder.js";
import { TraeAdapter } from "../src/core/adapters/trae.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("CLI Adapters & Stream Parsers", () => {
  it("builds TRAE stdin commands with an explicit sandbox on fresh turns and resume", () => {
    const adapter = new TraeAdapter();
    const base = {
      prompt: "fixture\nsecond line", cwd: "/tmp", mode: "readonly" as const,
      timeoutMs: 1000, hookMetricsDir: "/tmp", onEvent: () => {},
    };
    assert.deepEqual(adapter.buildCommand({ ...base, model: "auto" }), {
      args: ["exec", "--json", "-C", "/tmp", "--skip-git-repo-check", "-s", "read-only", "-c", 'approval_policy="never"', "-"],
      stdinText: base.prompt,
    });
    assert.deepEqual(adapter.buildCommand({ ...base, mode: "write", model: "doubao-seed-code", effort: "high" }).args, [
      "exec", "--json", "-C", "/tmp", "--skip-git-repo-check", "-s", "workspace-write",
      "-c", 'approval_policy="never"', "-m", "doubao-seed-code", "-c", 'model_reasoning_effort="high"', "-",
    ]);
    for (const [mode, sandbox] of [["readonly", "read-only"], ["write", "workspace-write"]] as const) {
      assert.deepEqual(adapter.buildCommand({ ...base, mode, sessionId: "tr-thread", override: { defaultModel: "auto" } }).args, [
        "exec", "resume", "tr-thread", "--json", "--skip-git-repo-check",
        "-c", `sandbox_mode="${sandbox}"`, "-c", 'approval_policy="never"', "-",
      ]);
    }
    assert.equal(adapter.capabilities.supportsStrictReadonly, true);
    assert.equal(adapter.capabilities.hasOsReadonlySandbox, true);
  });

  it("runs a local TRAE fixture through the shared stream parser and generic fallback", async () => {
    const dir = makeTempDir("poly-trae-stream-");
    const fake = path.join(dir, "trae-fixture.mjs");
    fs.writeFileSync(fake, `#!${process.execPath}
import assert from "node:assert/strict";
import fs from "node:fs";
const args = process.argv.slice(2);
assert.equal(args.at(-1), "-");
assert.equal(args[args.indexOf("-s") + 1], "read-only");
const prompt = fs.readFileSync(0, "utf8");
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
if (prompt === "fail") {
  emit({ type: "turn.failed", error: { message: "429 rate limit exceeded" } });
} else {
  assert.equal(prompt, "fixture\\ninput");
  emit({ type: "thread.started", thread_id: "tr-thread" });
  emit({ type: "turn.started", model: "doubao-seed-code" });
  emit({ type: "item.started", item: { type: "command_execution", command: "fixture-command" } });
  emit({ type: "item.completed", item: { type: "command_execution", aggregated_output: "fixture-output" } });
  emit({ type: "turn.completed", usage: { input_tokens: 240, cached_input_tokens: 200, output_tokens: 15 } });
  emit({ type: "result", result: "Fixture complete" });
}
`, { mode: 0o700 });
    const titles: Array<string | undefined> = [];
    const adapter = new TraeAdapter();
    const input = {
      cwd: dir, mode: "readonly" as const, model: "auto", timeoutMs: 5000,
      hookMetricsDir: dir, override: { command: fake }, onEvent: (event: { title?: string }) => titles.push(event.title),
    };
    const ok = await adapter.runTurn({ ...input, prompt: "fixture\ninput" });
    assert.equal(ok.ok, true);
    assert.equal(ok.sessionId, "tr-thread");
    assert.equal(ok.actualModel, "doubao-seed-code");
    assert.equal(ok.outputText, "Fixture complete");
    assert.equal(ok.finalReply, "Fixture complete");
    assert.equal(ok.toolCallsCount, 1);
    assert.equal(ok.usage.accuracy, "exact");
    assert.equal(ok.usage.cache_read_tokens, 200);
    assert.equal(ok.usage.total_tokens, 255);
    assert.ok(titles.includes("TRAE Usage"));

    const failed = await adapter.runTurn({ ...input, prompt: "fail" });
    assert.equal(failed.ok, false);
    assert.equal(failed.errorKind, "quota_exhausted");
  });

  it("keeps nested and foreign CLI events out of the parent seat's reply, session and operation evidence", async () => {
    const cwd = makeTempDir("poly-agent-boundaries-");
    const command = path.join(cwd, "fixture.mjs");
    fs.writeFileSync(command, `#!${process.execPath}
import fs from 'node:fs';
const emit = frame => process.stdout.write(JSON.stringify(frame) + "\\n");
const message = text => ({type: 'item.completed', item: {type: 'agent_message', text}});
if (process.argv.includes('-p')) {
  emit({type:'assistant', message:{content:[{type:'text',text:'[done] progress'}]}});
  emit({type:'result', parent_tool_use_id:'nested', result:'[done] child'});
  if (process.argv.includes('success')) emit({type:'result', subtype:'success', result:'parent reply'});
} else {
  const prompt = fs.readFileSync(0, 'utf8');
  emit({type:'thread.started', thread_id:'parent'});
  emit(message('[done] progress'));
  emit({type:'thread.started', thread_id:'child', parent_thread_id:'parent'});
  emit({...message('[done] child'), parent_tool_use_id:'nested'});
  emit({type:'item.completed', item:{type:'agent_message', sub_agent_id:'nested', text:'[done] child'}});
  emit({type:'item.started', subagentId:'nested', item:{type:'command_execution',command:'child-only'}});
  emit({...message('[done] foreign'), thread_id:'other'});
  emit({type:'turn.completed', thread_id:'other'});
  if (prompt === 'success') emit(message('parent reply'));
  emit({type:'turn.completed', thread_id:'parent'});
}
`, { mode: 0o700 });
    for (const adapter of [new CodexAdapter(), new ClaudeCodeAdapter()]) {
      for (const prompt of ["interrupted", "success"]) {
        const events: NormalizedEvent[] = [];
        const result = await adapter.runTurn({ prompt, cwd, mode: "write", override: { command },
          timeoutMs: 5000, hookMetricsDir: cwd, onEvent: e => events.push(e) });
        assert.equal(result.ok, true, result.errorMessage ?? "");
        assert.equal(result.finalReply, prompt === "success" ? "parent reply" : null);
        assert.equal(result.toolCallsCount, 0);
        if (adapter.id === "codex") assert.equal(result.sessionId, "parent");
        assert.doesNotMatch(JSON.stringify([events, result.outputText]), /child-only|\[done\] (child|foreign)/);
      }
    }
  });

  it("uses the TRAE catalog when available and falls back without an authenticated catalog", async () => {
    const dir = makeTempDir("poly-trae-models-");
    const fake = path.join(dir, "trae-fixture");
    fs.writeFileSync(fake, `#!/bin/sh
[ "$*" = 'models --json' ] || exit 2
[ "$POLY_TRAE_CATALOG" = yes ] || exit 1
echo '{"models":[{"id":"custom-trae","display_name":"TRAE Custom"}]}'
`, { mode: 0o700 });
    const adapter = new TraeAdapter();
    const detected = await adapter.listAvailableModels({ command: fake, env: { POLY_TRAE_CATALOG: "yes" } });
    assert.deepEqual(detected.map(({ id, source }) => [id, source]).slice(0, 2), [
      ["custom-trae", "detected"], ["auto", "fallback"],
    ]);
    const fallback = await adapter.listAvailableModels({ command: fake, env: { POLY_TRAE_CATALOG: "no" } });
    assert.equal(fallback[0]?.label, "Auto (TRAE 智能路由)");
    assert.ok(fallback.every((model) => model.source === "fallback"));
    assert.deepEqual(parseTraeModelsOutput("Available models:\nmodel-one\nseed-code\tSeed Code\nseed-code - duplicate"), [
      { id: "model-one", label: "model-one" }, { id: "seed-code", label: "Seed Code" },
    ]);
  });

  it("omits redundant or incompatible AGY effort for concrete catalog models", () => {
    const adapter = new AgyAdapter();
    const base = {
      prompt: "fixture", cwd: "/tmp", mode: "readonly" as const,
      timeoutMs: 1000, hookMetricsDir: "/tmp", onEvent: () => {},
    };
    assert.deepEqual(adapter.buildCommand({
      ...base, override: { defaultModel: "gemini-4-hydrogen-high", defaultEffort: "xhigh" },
    }).args.slice(-2), ["--model", "gemini-4-hydrogen-high"]);
    assert.deepEqual(adapter.buildCommand({
      ...base, model: "gemini-4-hydrogen-xhigh", effort: "high", sessionId: "resume",
    }).args.slice(-2), ["--model", "gemini-4-hydrogen-xhigh"]);
    assert.deepEqual(adapter.buildCommand({
      ...base, model: "gemini-pro-orchestrator-neon", effort: "xhigh",
    }).args.slice(-2), ["--model", "gemini-pro-orchestrator-neon"]);
    assert.deepEqual(adapter.buildCommand({
      ...base, model: "gemini-4-hydrogen", effort: "xhigh",
    }).args.slice(-4), ["--model", "gemini-4-hydrogen", "--effort", "xhigh"]);
  });

  it("grounds an AGY read-only launch in verified workspace paths without opening file contents", async () => {
    const dir = makeTempDir("poly-agy-workspace-paths-");
    const outside = makeTempDir("poly-agy-external-");
    fs.mkdirSync(path.join(dir, "desktop", "native"), { recursive: true });
    fs.writeFileSync(path.join(dir, "desktop", "native", "cloud.mjs"), "export default 1");
    fs.mkdirSync(path.join(dir, "src", "fixture"), { recursive: true });
    fs.mkdirSync(path.join(dir, "tests"));
    fs.writeFileSync(path.join(dir, "README.md"), "private content not needed for path hints");
    fs.writeFileSync(path.join(dir, "src", "fixture", "playout_engine.py"), "# Path is present even without a Git index");
    fs.writeFileSync(path.join(dir, "tests", "test_media_pipeline.py"), "");
    fs.writeFileSync(path.join(dir, "api-token.json"), "{}");
    fs.writeFileSync(path.join(dir, "api_credentials.json"), "{}");
    fs.mkdirSync(path.join(dir, "src", "secrets"));
    fs.writeFileSync(path.join(dir, "src", "secrets", "private-data.json"), "{}");
    fs.writeFileSync(path.join(outside, "note-outside.md"), "");
    fs.symlinkSync(outside, path.join(dir, "docs"), "dir");
    fs.mkdirSync(path.join(dir, "packages", "ui", "source", "v1"), { recursive: true });
    fs.writeFileSync(path.join(dir, "packages", "ui", "source", "v1", "widget.ts"), "");
    fs.symlinkSync(path.join(dir, "packages", "ui", "source", "v1"), path.join(dir, "app"), "dir");
    const fake = path.join(dir, "agy-fixture");
    fs.writeFileSync(fake, `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const args = process.argv.slice(2);
const instructions = args[args.indexOf("-p") + 1];
assert.equal(args[args.indexOf("--mode") + 1], "plan");
assert.ok(!args.includes("--dangerously-skip-permissions"));
assert.match(instructions, /Locate before reading/);
assert.ok(instructions.includes("packages/ui/source/v1/widget.ts"));
assert.equal(process.env.POLY_SWARM_HOST, undefined);
assert.equal(process.env.CODEX_THREAD_ID, undefined);
assert.equal(process.env.ANTIGRAVITY_SESSION, undefined);
assert.ok(instructions.includes("desktop/native/cloud.mjs"));
assert.match(instructions, /"README.md"/);
assert.match(instructions, /"tests\\/test_media_pipeline.py"/);
assert.doesNotMatch(instructions, /note-outside|api-token|api_credentials|private-data|private content|playout\\.py/);
const target = "src/fixture/playout_engine.py";
assert.ok(instructions.includes(JSON.stringify(target)));
assert.ok(fs.existsSync(target));
process.stdout.write(JSON.stringify({event:"result",result:{status:"success",response:"verified known path"}}) + "\\n");
`, { mode: 0o700 });
    const adapter = new AgyAdapter();
    const input = { prompt: "Find the playout implementation.", cwd: dir, mode: "readonly" as const,
      timeoutMs: 4000, hookMetricsDir: dir, onEvent: () => {}, override: { command: fake, env: { POLY_SWARM_HOST: "fixture", CODEX_THREAD_ID: "fixture", ANTIGRAVITY_SESSION: "fixture" } } };
    const result = await adapter.runTurn(input);
    assert.equal(result.ok, true, result.errorMessage ?? undefined);
    assert.equal(result.outputText, "verified known path");
    assert.equal(adapter.buildCommand({ ...input, mode: "write" }).args[1], input.prompt);
  });

  it("removes out-of-workspace AGY read hints even for missing leaves, without changing the assignment or patch", () => {
    const cwd = makeTempDir("poly-agy-path-filter-");
    const outside = makeTempDir("poly-agy-not-assigned-");
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src", "local.md"), "fixture");
    fs.symlinkSync("src", path.join(cwd, "alias"));
    fs.symlinkSync(outside, path.join(cwd, "production"));
    fs.symlinkSync("../production", path.join(cwd, "src", "linked"));
    fs.symlinkSync(path.join(outside, "absent"), path.join(cwd, "bad link"));
    fs.symlinkSync(path.join(outside, "file.md"), path.join(cwd, "linked.md"));
    const adapter = new AgyAdapter();
    const events: NormalizedEvent[] = [];
    const prompt = [
      "优先看 production/project/qa/ 下的截图，若不可读仅按摘要。",
      `其次看 ${cwd}/production/project/video.md、${outside}/other.md 和 \`bad link/中文 资料.md\`。`,
      "Look at ./src/linked/subdir/file.txt, .git/HEAD, linked.md, ../sibling/source.ts and production/../out.md.",
      "Keep alias/local.md, src/not-yet.ts, https://example.org/production/project and GET /api/workers.",
    ].join("\n");
    const base = { prompt, cwd, mode: "readonly" as const, timeoutMs: 1000, hookMetricsDir: cwd,
      onEvent: (event: NormalizedEvent) => events.push(event) };
    const filtered = adapter.buildCommand(base).args[1]!;
    assert.doesNotMatch(filtered.replace("https://example.org/production/project", ""), /production\/|bad link|linked\.md|src\/linked|\.git\/HEAD|sibling\/source|other\.md/);
    assert.match(filtered, /若不可读仅按摘要/);
    assert.match(filtered, /Keep alias\/local.md, src\/not-yet.ts, https:\/\/example.org\/production\/project and GET \/api\/workers\./);
    assert.ok(!filtered.includes(outside));
    assert.ok(events.some(ev => ev.kind === "system" && /工作区/.test(ev.content)));
    assert.ok(!JSON.stringify(events).includes(outside));
    assert.equal(adapter.buildCommand({ ...base, mode: "write" }).args[1], prompt);
    const patch = "diff --git a/info b/info\n+production/project/qa/";
    assert.ok(adapter.buildCommand({ ...base, prompt: patch, formalReview: true }).args[1]!.endsWith(patch));
    const live = '历史：请看production/private.log，或 "请读 production/a.txt"。';
    const withPatch = adapter.buildCommand({ ...base, prompt: live + "\n" + patch, formalReview: true,
      workspaceBrief: { start: 0, end: live.length } }).args[1]!;
    assert.doesNotMatch(withPatch, /private\.log|production\/a\.txt/);
    assert.ok(withPatch.endsWith(patch));
    const nonFiles = '替代/改良的方案，API /api/workers 和 /health，GET /v1/job.json，2 / 3；新建 src/planned.ts。';
    const optional = `参考 file://${outside}/extra%20file.md 和 production/note.txt，${nonFiles}`;
    const screened = adapter.buildCommand({ ...base, prompt: optional }).args[1]!;
    assert.doesNotMatch(screened, /extra%20file|production\/note/);
    assert.ok(screened.endsWith(nonFiles));
    const children = adapter.buildCommand({ ...base, prompt: '请参考 production 下 first.jpg、v02/summary.md 和 src/local.md。另看 src/planned.ts。' }).args[1]!;
    assert.doesNotMatch(children, /production|first\.jpg|v02\/summary\.md/);
    assert.ok(children.endsWith('和 src/local.md。另看 src/planned.ts。'));
    assert.doesNotMatch(adapter.buildCommand({ ...base, prompt: 'file:///tmp/%zz.md' }).args[1]!, /%zz/);
    assert.doesNotMatch(adapter.buildCommand({ ...base, prompt: '见 file://localhost/tmp/test-file.md' }).args[1]!, /test-file/);
  });

  it("bounds AGY read-only misses while allowing successful reads and relocation", async () => {
    const dir = makeTempDir("poly-agy-read-guard-");
    const fake = path.join(dir, "agy-fixture");
    fs.writeFileSync(fake, `#!/usr/bin/env node
const send = (step)=>process.stdout.write(JSON.stringify({event:"step_update",step_update:step})+"\\n");
const miss = ()=>send({step_type:"tool",state:"error",tool_name:"read_file",tool_info:{error:{message:"file does not exist"}}});
const [steps, finish] = process.argv.slice(-2);
for (const tool of steps.split(",")) {
  if (tool === "miss") miss();
  else send({step_type:"tool",state:"done",tool_name:tool,tool_info:{result:"located or read source"}});
}
if (finish === "hold") setInterval(() => {}, 100);
else process.stdout.write(JSON.stringify({event:"result",result:{status:"success",response:"verified actual path"}})+"\\n");
`, { mode: 0o700 });
    const adapter = new AgyAdapter();
    const run = (steps: string, hold = false) => adapter.runTurn({ prompt: "Find the file.", cwd: dir, mode: "readonly",
      timeoutMs: 4000, hookMetricsDir: dir, onEvent: () => {},
      override: { command: fake, extraArgs: [steps, hold ? "hold" : "reply"] } });
    const fourMisses = "miss,read_file,miss,grep_search,miss,list_dir,miss";
    for (const steps of ["miss,read_file,miss", "miss,grep_search,miss", fourMisses]) {
      const result = await run(steps);
      assert.equal(result.ok, true, steps + ": " + result.errorMessage);
      assert.equal(result.outputText, "verified actual path");
    }
    for (const steps of ["miss,miss", fourMisses + ",read_file,miss"]) {
      const result = await run(steps, true);
      assert.equal(result.ok, false, steps);
      assert.equal(result.errorKind, "file_lookup_exhausted");
      assert.equal(result.outputText, "");
    }
  });

  it("distinguishes a denied read-only shell with no answer from a recovered AGY turn", async () => {
    const dir = makeTempDir("poly-agy-denied-");
    const fake = path.join(dir, "agy-fixture");
    fs.writeFileSync(fake, `#!/usr/bin/env node
const assert = require("node:assert/strict");
const args = process.argv.slice(2);
assert.equal(args[args.indexOf("--mode") + 1], "plan");
assert.ok(!args.includes("--dangerously-skip-permissions"));
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const step = (step_update) => send({ event: "step_update", step_update });
const [instructions, prompt] = args[args.indexOf("-p") + 1].split("\\n\\n");
assert.match(instructions, /list_dir, grep_search and read_file/);
assert.match(instructions, /Do not use run_command/);
assert.match(instructions, /do not retry via another tool/);
if (prompt === "resume-recover") assert.equal(args[args.indexOf("--conversation") + 1], "previous-session");
if (prompt === "read-progress" || prompt === "read-complete") {
  step({ step_type: "tool", state: "error",
    tool_info: { error: { message: "permission check failed for grep_search: user denied permission" } } });
  step({ step_type: "agent_response", text_delta: "Looking at the supplied summary." });
  if (prompt === "read-complete") send({ event: "result", result: { status: "SUCCESS", response: "[done] From summary only." } });
  process.exit(0);
}
if (prompt === "readonly-file") {
  step({ step_type: "tool", tool_name: "read_file", state: "error",
    tool_info: { error: { message: "permission check failed for read_file: user denied permission" } } });
  process.stderr.write('jetski: no output produced — a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied.\\n');
  process.exit(0);
}
step({ step_type: "agent_response", text_delta: "I will inspect the workspace." });
step({ step_type: "tool", tool_name: "run_command", state: "error",
  tool_info: { error: { message: "permission check failed for unsandboxed command" } } });
if (prompt === "recover" || prompt === "resume-recover") {
  step({ step_type: "tool", tool_name: "read_file", state: "done", result: "source read" });
  send({ event: "result", result: { status: "SUCCESS", response: "[done] Verified using read_file.", conversation_id: "agy-test" } });
} else if (prompt === "duplicate-reply") {
  send({ event: "result", result: { status: "SUCCESS", response: "I will inspect the workspace." } });
} else if (prompt === "terminal-error") {
  send({ event: "result", result: { status: "ERROR", error: "invalid model selection" } });
} else {
  send({ event: "result", result: { status: "SUCCESS" } });
}
`, { mode: 0o700 });
    const adapter = new AgyAdapter();
    const run = (prompt: string, sessionId?: string) => adapter.runTurn({
      prompt, sessionId, cwd: dir, mode: "readonly", timeoutMs: 5_000, hookMetricsDir: dir,
      override: { command: fake }, onEvent: () => {},
    });
    const blocked = await run("blocked");
    assert.equal(blocked.ok, false);
    assert.equal(blocked.finalReply, null);
    assert.equal(blocked.errorKind, "permission_denied");
    assert.match(blocked.errorMessage ?? "", /no follow-up answer/);
    assert.match(blocked.errorMessage ?? "", /required for run_command/);
    const duplicate = await run("duplicate-reply");
    assert.equal(duplicate.ok, true, duplicate.errorMessage ?? "");
    assert.equal(duplicate.outputText.includes("I will inspect the workspace."), true);
    assert.equal(/no follow-up answer/.test(duplicate.errorMessage ?? ""), false);
    const fileDenied = await run("readonly-file");
    assert.equal(fileDenied.ok, false);
    assert.equal(fileDenied.errorKind, "permission_denied");
    assert.match(fileDenied.errorMessage ?? "", /required for read_file/);
    assert.match(fileDenied.errorMessage ?? "", /permitted workspace inputs/);
    assert.equal(fileDenied.deniedWorkspaceRead, true);
    const progress = await run("read-progress");
    assert.equal(progress.errorKind, "permission_denied");
    assert.equal(progress.deniedWorkspaceRead, true);
    assert.equal(progress.finalReply, null);
    assert.equal((await run("read-complete")).finalReply, "[done] From summary only.");
    const recovered = await run("recover");
    assert.equal(recovered.ok, true);
    assert.equal(recovered.outputText, "[done] Verified using read_file.");
    assert.equal(recovered.finalReply, "[done] Verified using read_file.");
    assert.equal(recovered.sessionId, "agy-test");
    assert.equal((await run("resume-recover", "previous-session")).ok, true);
    const failed = await run("terminal-error");
    assert.equal(failed.ok, false);
    assert.equal(failed.errorKind, "config_error");
  });

  it("builds accurate CLI flags for all 7 backends in readonly and write modes", () => {
    const baseInput = {
      cwd: "/tmp/proj",
      prompt: "hello",
      mode: "readonly" as const,
      sessionId: "ses-123",
      model: "test-model",
      effort: "high",
      jsonSchema: { type: "object" },
      timeoutMs: 10000,
      hookMetricsDir: "/tmp/hooks",
      onEvent: () => {},
    };

    const agyArgs = new AgyAdapter().buildCommand(baseInput).args;
    assert.ok(agyArgs.includes("--output-format") && agyArgs.includes("stream-json"));
    assert.ok(agyArgs.includes("--conversation") && agyArgs.includes("ses-123"));
    assert.ok(agyArgs.includes("--mode") && agyArgs.includes("plan"));
    assert.ok(agyArgs.includes("--json-schema"));

    const cursorWrite = new CursorAdapter().buildCommand({ ...baseInput, mode: "write" }).args;
    assert.ok(cursorWrite.includes("-f"));
    assert.ok(cursorWrite.includes("--trust"));
    assert.ok(cursorWrite.includes("--workspace") && cursorWrite.includes("/tmp/proj"));
    assert.ok(cursorWrite.includes("--resume") && cursorWrite.includes("ses-123"));

    const cursorRo = new CursorAdapter().buildCommand(baseInput).args;
    assert.ok(cursorRo.includes("--mode") && cursorRo.includes("ask"));
    const cursorSandbox = cursorRo.indexOf("--sandbox");
    assert.ok(cursorSandbox !== -1 && cursorRo[cursorSandbox + 1] === "enabled");
    assert.ok(cursorRo.includes("--trust"));
    assert.ok(cursorRo.includes("--workspace") && cursorRo.includes("/tmp/proj"));
    const curModelIdx = cursorRo.indexOf("--model");
    assert.ok(curModelIdx !== -1 && cursorRo[curModelIdx + 1] === "test-model[effort=high]");

    const cursorParam = new CursorAdapter().buildCommand({
      ...baseInput,
      model: "claude-opus-4-8[context=1m]",
      effort: "xhigh",
    }).args;
    const curParamIdx = cursorParam.indexOf("--model");
    assert.ok(
      curParamIdx !== -1 && cursorParam[curParamIdx + 1] === "claude-opus-4-8[context=1m,effort=xhigh]",
    );

    const cursorAuto = new CursorAdapter().buildCommand({
      ...baseInput,
      model: "auto",
      effort: "high",
    }).args;
    const curAutoIdx = cursorAuto.indexOf("--model");
    assert.ok(curAutoIdx !== -1 && cursorAuto[curAutoIdx + 1] === "auto");

    const cursorPreset = new CursorAdapter().buildCommand({
      ...baseInput,
      model: "grok-4.7-high-fast",
      effort: "high",
    }).args;
    const curPresetIdx = cursorPreset.indexOf("--model");
    assert.ok(curPresetIdx !== -1 && cursorPreset[curPresetIdx + 1] === "grok-4.7-high-fast");

    const grokArgs = new GrokAdapter().buildCommand(baseInput).args;
    assert.ok(grokArgs.includes("streaming-json"));
    assert.ok(grokArgs.includes("--permission-mode") && grokArgs.includes("dontAsk"));
    assert.ok(!grokArgs.includes("plan"));
    const grokSbIdx = grokArgs.indexOf("--sandbox");
    assert.ok(grokSbIdx !== -1 && grokArgs[grokSbIdx + 1] === "read-only");
    assert.ok(grokArgs.includes("--deny") && grokArgs.includes("Write") && grokArgs.includes("Edit"));
    assert.ok(!grokArgs.includes("--allow"));
    assert.ok(grokArgs.includes("-r") && grokArgs.includes("ses-123"));

    const grokFreshArgs = new GrokAdapter().buildCommand({ ...baseInput, sessionId: null }).args;
    assert.ok(grokFreshArgs.includes("--sandbox") && grokFreshArgs.includes("read-only"));
    assert.ok(grokFreshArgs.includes("dontAsk") && grokFreshArgs.includes("Write"));
    assert.ok(!grokFreshArgs.includes("--allow"));

    const grokReviewArgs = new GrokAdapter().buildCommand({ ...baseInput, formalReview: true }).args;
    assert.ok(grokReviewArgs.includes("--no-memory") && grokReviewArgs.includes("--disable-web-search"));
    assert.ok(grokReviewArgs.includes("dontAsk") && grokReviewArgs.includes("read-only"));
    assert.ok(!grokReviewArgs.includes("--allow") && !grokReviewArgs.includes("bypassPermissions"));
    assert.ok(!grokArgs.includes("--no-memory"));
    for (const args of [grokFreshArgs, grokArgs, grokReviewArgs]) {
      const prompt = args[args.indexOf("-p") + 1]!;
      assert.match(prompt, /^Headless read-only:.*agent-memory__memory_context.*\[blocked\]/);
      assert.ok(prompt.endsWith(baseInput.prompt));
    }

    const grokWriteArgs = new GrokAdapter().buildCommand({ ...baseInput, mode: "write" }).args;
    assert.ok(grokWriteArgs.includes("--permission-mode") && grokWriteArgs.includes("bypassPermissions"));
    assert.equal(grokWriteArgs[grokWriteArgs.indexOf("-p") + 1], baseInput.prompt);
    assert.ok(!grokWriteArgs.includes("dontAsk"));
    assert.ok(!grokWriteArgs.includes("--sandbox"));

    const ocArgs = new OpenCodeAdapter().buildCommand({ ...baseInput, mode: "write" }).args;
    assert.deepEqual(ocArgs.slice(0, 4), ["run", "--format", "json", "--thinking"]);
    assert.equal(ocArgs.includes("--dir"), false);
    assert.equal(ocArgs.includes("--variant"), false);
    assert.ok(ocArgs.includes("--auto"));
    assert.ok(ocArgs.includes("-s") && ocArgs.includes("ses-123"));
    const mIdx = ocArgs.indexOf("-m");
    assert.ok(mIdx !== -1 && ocArgs[mIdx + 1] === "test-model#high");

    const codexNewCmd = new CodexAdapter().buildCommand({ ...baseInput, sessionId: null });
    const codexNew = codexNewCmd.args;
    assert.ok(codexNew.includes("exec") && codexNew.includes("--sandbox") && codexNew.includes("read-only"));
    assert.ok(codexNew.includes("--skip-git-repo-check"));
    assert.equal(codexNew.includes("--trust"), false);
    assert.ok(codexNew.includes('approval_policy="never"'));
    assert.ok(codexNew.includes("-c") && codexNew.includes('model_reasoning_effort="high"'));
    assert.equal(codexNew[codexNew.length - 1], "-");
    assert.equal(codexNewCmd.stdinText, "hello");

    const codexResumeCmd = new CodexAdapter().buildCommand(baseInput);
    const codexResume = codexResumeCmd.args;
    assert.deepEqual(codexResume.slice(0, 3), ["exec", "resume", "ses-123"]);
    assert.equal(codexResume.includes("-C"), false);
    assert.equal(codexResume.includes("--trust"), false);
    assert.ok(codexResume.includes('sandbox_mode="read-only"'));
    assert.ok(codexResume.includes('approval_policy="never"'));
    assert.ok(codexResume.includes("-c") && codexResume.includes('model_reasoning_effort="high"'));
    assert.equal(codexResume[codexResume.length - 1], "-");
    assert.equal(codexResumeCmd.stdinText, "hello");

    const codexResumeWrite = new CodexAdapter().buildCommand({ ...baseInput, mode: "write" }).args;
    assert.ok(codexResumeWrite.includes('sandbox_mode="workspace-write"'));
    assert.ok(codexResumeWrite.includes('approval_policy="never"'));

    assert.equal(new CodexAdapter().capabilities.supportsStrictReadonly, true);
    assert.equal(new CodexAdapter().capabilities.hasOsReadonlySandbox, true);
    assert.equal(new CursorAdapter().capabilities.supportsStrictReadonly, true);
    assert.equal(new OpenCodeAdapter().capabilities.supportsStrictReadonly, false);

    const qoderArgs = new QoderAdapter().buildCommand({ ...baseInput, mode: "write" }).args;
    assert.ok(qoderArgs.includes("--yolo"));
    assert.ok(qoderArgs.includes("-o") && qoderArgs.includes("stream-json"));
    assert.ok(qoderArgs.includes("-r") && qoderArgs.includes("ses-123"));
    assert.ok(qoderArgs.includes("-m") && qoderArgs.includes("test-model"));
    assert.ok(qoderArgs.includes("--reasoning-effort") && qoderArgs.includes("high"));

    const qoderRo = new QoderAdapter().buildCommand(baseInput).args;
    assert.ok(
      qoderRo.includes("--permission-mode") &&
        qoderRo.includes("dont_ask") &&
        qoderRo.includes("--disallowed-tools"),
    );

    const cbCmd = new CodeBuddyAdapter().buildCommand(baseInput);
    const cbArgs = cbCmd.args;
    assert.ok(cbArgs.includes("-p") && cbArgs.includes("stream-json") && cbArgs.includes("--verbose"));
    assert.ok(cbArgs.includes("-r") && cbArgs.includes("ses-123"));
    assert.ok(cbArgs.includes("--permission-mode") && cbArgs.includes("dontAsk"));
    assert.ok(!cbArgs.includes("plan"));
    assert.ok(!cbArgs.includes("--allowedTools"));
    const cbDisIdx = cbArgs.indexOf("--disallowedTools");
    assert.ok(cbDisIdx !== -1 && (cbArgs[cbDisIdx + 1] ?? "").split(",").includes("Bash"));
    assert.ok(cbArgs.includes("--strict-mcp-config"));
    assert.deepEqual(cbCmd.trailingArgs, ["--", baseInput.prompt]);
    assert.ok(cbArgs.includes("--model") && cbArgs.includes("test-model"));
    assert.ok(cbArgs.includes("--effort") && cbArgs.includes("high"));
    assert.ok(cbArgs.includes("--json-schema"));

    const cbFreshCmd = new CodeBuddyAdapter().buildCommand({ ...baseInput, sessionId: null });
    const cbFreshDisIdx = cbFreshCmd.args.indexOf("--disallowedTools");
    assert.ok(cbFreshDisIdx !== -1 && (cbFreshCmd.args[cbFreshDisIdx + 1] ?? "").split(",").includes("Bash"));
    assert.ok(!cbFreshCmd.args.includes("--allowedTools"));
    assert.ok(cbFreshCmd.args.includes("--strict-mcp-config"));
    assert.deepEqual(cbFreshCmd.trailingArgs, ["--", baseInput.prompt]);

    const cbWriteCmd = new CodeBuddyAdapter().buildCommand({ ...baseInput, mode: "write" });
    assert.ok(cbWriteCmd.args.includes("-y"));
    assert.ok(!cbWriteCmd.args.includes("--strict-mcp-config"));
    assert.deepEqual(cbWriteCmd.trailingArgs, ["--", baseInput.prompt]);
  });

  it("parses opencode multi-step JSON stream with exact accumulated tokens and cost", () => {
    const adapter = new OpenCodeAdapter() as unknown as {
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const tracker = createTurnTracker();
    const events: Array<{ kind: string; title?: string; content: string }> = [];
    const lines = [
      JSON.stringify({ type: "step_start", sessionID: "ses_oc_99", part: { snapshot: "s1" } }),
      JSON.stringify({ type: "thinking", sessionID: "ses_oc_99", part: { text: "inspecting..." } }),
      JSON.stringify({
        type: "tool_use",
        sessionID: "ses_oc_99",
        part: { tool: "read", state: { input: { file: "a.ts" }, output: "content" } },
      }),
      JSON.stringify({ type: "text", sessionID: "ses_oc_99", part: { text: "All good." } }),
      JSON.stringify({
        type: "step_finish",
        sessionID: "ses_oc_99",
        part: {
          reason: "stop",
          tokens: { total: 500, input: 100, output: 50, reasoning: 20, cache: { read: 300, write: 30 } },
          cost: 0.0025,
        },
      }),
      JSON.stringify({
        type: "step_finish",
        sessionID: "ses_oc_99",
        part: {
          reason: "stop",
          tokens: { total: 200, input: 120, output: 80, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0.0015,
        },
      }),
    ];

    for (const line of lines) {
      adapter.handleStdoutLine(line, tracker, (e) => events.push(e as { kind: string; title?: string; content: string }));
    }

    assert.equal(tracker.sessionId, "ses_oc_99");
    assert.equal(tracker.toolCallsCount, 1);
    assert.equal(tracker.textParts.join(""), "All good.");
    assert.equal(tracker.finalReply, "All good.");
    assert.equal(tracker.usage?.accuracy, "exact");
    assert.equal(tracker.usage?.input_tokens, 220);
    assert.equal(tracker.usage?.output_tokens, 130);
    assert.equal(tracker.usage?.cache_read_tokens, 300);
    assert.ok(Math.abs((tracker.usage?.cost_usd ?? 0) - 0.004) < 1e-9);
    assert.ok(events.some((e) => e.kind === "thought"));
    assert.ok(events.some((e) => e.kind === "tool_call" && e.title === "read"));
  });

  it("parses codex JSON events and extracts thread_id and usage", () => {
    const adapter = new CodexAdapter() as unknown as {
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const tracker = createTurnTracker();
    const events: unknown[] = [];

    const lines = [
      JSON.stringify({ type: "thread.started", thread_id: "0199a213-thread" }),
      JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "npm test" } }),
      JSON.stringify({ type: "item.completed", item: { type: "command_execution", aggregated_output: "PASS" } }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Fixed bug." } }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 2400, cached_input_tokens: 2000, output_tokens: 150 },
      }),
    ];

    for (const l of lines) adapter.handleStdoutLine(l, tracker, (e) => events.push(e));
    assert.equal(tracker.sessionId, "0199a213-thread");
    assert.equal(tracker.toolCallsCount, 1);
    assert.equal(tracker.textParts.join(""), "Fixed bug.");
    assert.equal(tracker.usage?.input_tokens, 2400);
    assert.equal(tracker.usage?.cache_read_tokens, 2000);
    assert.equal(tracker.usage?.output_tokens, 150);
    assert.equal(tracker.usage?.total_tokens, 2550);
  });

  it("keeps terminal review replies separate from progress, truncated frames and echoed input", () => {
    const verdict = "[review_fail] commit: " + "b".repeat(40);
    const simulate = (adapter: CodexAdapter | GrokAdapter, frames: object[]) => {
      const parser = adapter as unknown as { handleStdoutLine(line: string, t: ReturnType<typeof createTurnTracker>, cb: () => void): void };
      const t = createTurnTracker();
      for (const frame of frames) parser.handleStdoutLine(JSON.stringify(frame), t, () => {});
      return t.finalReply ?? null;
    };
    const msg = (text: string, type = "item.completed", phase?: string) => ({type, item: { type: "agent_message", text, phase }});
    const done = {type:"turn.completed"};
    assert.equal(simulate(new CodexAdapter(), [msg("正在核对。"), msg(verdict), done]), verdict);
    assert.equal(simulate(new CodexAdapter(), [msg(verdict), msg("只有进度", "item.started"), done]), null);
    assert.equal(simulate(new CodexAdapter(), [msg(verdict, "item.completed", "commentary"), done]), null);
    assert.equal(simulate(new CodexAdapter(), [msg(verdict)]), null);
    const started = { type: "turn.started", turn_id: "live" };
    assert.equal(simulate(new CodexAdapter(), [started, msg(verdict), { ...done, turn_id: "previous" }]), null);
    assert.equal(simulate(new CodexAdapter(), [started, { ...msg(verdict), turn_id: "previous" }, { ...done, turn_id: "live" }]), null);
    assert.equal(simulate(new CodexAdapter(), [started, msg(verdict), { ...done, turn_id: "live" }]), verdict);
    const grok = new GrokAdapter();
    const chunks = [{type:"text", data:"[review_"}, {type:"text", data:verdict.slice(8)}];
    const end = {type:"end", stopReason:"end_turn"};
    assert.equal(simulate(grok, [{type:"text",data:"正在读。"}, {type:"tool_call"}, {type:"thinking"}, ...chunks, end]), verdict);
    assert.equal(simulate(grok, [...chunks, {type:"user",text:verdict}, end]), null);
    assert.equal(simulate(grok, [...chunks, {type:"end", stopReason:"length"}]), null);
    assert.equal(simulate(grok, chunks), null);
  });

  it("preserves a completed Codex review when an earlier turn reports usage late", () => {
    const adapter = new CodexAdapter() as unknown as {
      handleStdoutLine(line: string, tracker: ReturnType<typeof createTurnTracker>, emit: () => void): void;
    };
    const tracker = createTurnTracker();
    const send = (frame: object) => adapter.handleStdoutLine(JSON.stringify(frame), tracker, () => {});
    const verdict = "[review_pass] commit: " + "b".repeat(40) + "\nChecked the complete patch.";
    send({ type: "turn.started", turn_id: "old" });
    send({ type: "turn.completed", turn_id: "old", seq: 1, usage: { input_tokens: 100, output_tokens: 10 } });
    send({ type: "turn.started", turn_id: "live", model: "live-model" });
    send({ type: "item.completed", turn_id: "live", item: { type: "agent_message", phase: "final_answer", text: verdict } });
    send({ type: "turn.completed", turn_id: "live", usage: { input_tokens: 220, output_tokens: 19 } });
    assert.equal(tracker.finalReply, verdict);
    send({ type: "turn.completed", turn_id: "old", model: "old-model", seq: 2, usage: { input_tokens: 120, output_tokens: 11 } });
    assert.equal(tracker.finalReply, verdict);
    assert.equal(tracker.actualModel, "live-model");
    assert.deepEqual(tracker.usageSnapshots.map(s => [s.vendorTurnId, s.input_tokens]), [["old", 120], ["live", 220]]);
    assert.equal(tracker.usage?.total_tokens, 239);
    send({ type: "turn.started", turn_id: "next" });
    assert.equal(tracker.finalReply, null);
  });

  it("accepts Grok structured reports only at a successful end after the last tool", () => {
    const parser = new GrokAdapter() as unknown as { handleStdoutLine(line: string, t: ReturnType<typeof createTurnTracker>, cb: () => void): void };
    const result = { type: "result", structured_output: { conclusion: "verified" } };
    const end = { type: "end", stopReason: "end_turn" };
    const report = (...frames: object[]) => {
      const tracker = createTurnTracker();
      for (const frame of frames) parser.handleStdoutLine(JSON.stringify(frame), tracker, () => {});
      return tracker.structuredJson;
    };
    assert.equal(report(result), null);
    assert.equal(report(result, { ...end, stopReason: "length" }), null);
    assert.equal(report(result, { type: "tool_call_update" }, end), null);
    assert.equal(report({ type: "tool_call_update" }, result, end), JSON.stringify(result.structured_output));
  });

  it("uses AGY and Cursor result frames as terminal review replies, never progress text", () => {
    const simulate = (adapter: AgyAdapter | CursorAdapter, frames: object[]) => {
      const parser = adapter as unknown as { handleStdoutLine(line: string, t: ReturnType<typeof createTurnTracker>, cb: () => void): void };
      const tracker = createTurnTracker();
      for (const frame of frames) parser.handleStdoutLine(JSON.stringify(frame), tracker, () => {});
      return tracker.finalReply ?? null;
    };
    const oldFail = "[review_fail] commit: " + "a".repeat(40);
    const newPass = "[review_pass] commit: " + "b".repeat(40);
    assert.equal(simulate(new AgyAdapter(), [
      { event: "step_update", step_update: { step_type: "agent_response", text_delta: oldFail } },
      { event: "result", result: { status: "SUCCESS", response: newPass } },
    ]), newPass);
    assert.equal(simulate(new AgyAdapter(), [
      { event: "step_update", step_update: { step_type: "agent_response", text_delta: oldFail } },
    ]), null);
    assert.equal(simulate(new AgyAdapter(), [
      { event: "step_update", step_update: { step_type: "agent_response", text_delta: oldFail } },
      { event: "result", result: { status: "ERROR", response: newPass, error: "failed" } },
    ]), null);
    assert.equal(simulate(new CursorAdapter(), [
      { type: "assistant", message: { content: [{ type: "text", text: oldFail }] } },
      { type: "result", is_error: false, result: newPass },
    ]), newPass);
    assert.equal(simulate(new CursorAdapter(), [
      { type: "assistant", message: { content: [{ type: "text", text: oldFail }] } },
    ]), null);
    assert.equal(simulate(new CursorAdapter(), [
      { type: "assistant", message: { content: [{ type: "text", text: oldFail }] } },
      { type: "result", is_error: true, result: newPass },
    ]), null);
  });

  it("runs fake streaming CLI subprocess via CursorAdapter, consumes hook metrics, and supports abort", async () => {
    const workDir = makeTempDir("poly-cursor-sim-");
    const hookDir = makeTempDir("poly-cursor-hooks-");
    const fakeScript = path.join(workDir, "fake-cursor.mjs");
    fs.writeFileSync(
      fakeScript,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--slow")) {
  setTimeout(() => {}, 15000);
} else {
  console.log(JSON.stringify({ type: "system", session_id: "cur-ses-77", model: "sonnet-4" }));
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "checking" }] } }));
  console.log(JSON.stringify({ type: "tool_call", subtype: "started", tool_call: { readToolCall: { args: { path: "a.ts" } } } }));
  console.log(JSON.stringify({ type: "tool_call", subtype: "completed", tool_call: { readToolCall: { result: { ok: true } } } }));
  if (!args.includes("--no-result")) console.log(JSON.stringify({ type: "result", session_id: "cur-ses-77", result: "[done] verified" }));
}
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(hookDir, "cursor-cur-ses-77.json"),
      JSON.stringify({ input_tokens: 888, output_tokens: 111, cache_read_tokens: 222, cost_usd: 0.005 }),
      "utf8",
    );

    const adapter = new CursorAdapter();
    const events: Array<{ kind: string }> = [];
    const res = await adapter.runTurn({
      cwd: workDir,
      prompt: "review",
      mode: "readonly",
      timeoutMs: 5000,
      hookMetricsDir: hookDir,
      override: { command: fakeScript },
      onEvent: (ev) => events.push(ev),
    });

    assert.equal(res.ok, true);
    assert.equal(res.sessionId, "cur-ses-77");
    assert.equal(res.outputText, "[done] verified");
    assert.equal(res.finalReply, "[done] verified");
    assert.equal(res.toolCallsCount, 1);
    assert.equal(res.usage.accuracy, "hook");
    assert.equal(res.usage.input_tokens, 888);
    assert.equal(res.usage.output_tokens, 111);
    assert.ok(events.some((e) => e.kind === "thought"));

    const noTerminal = await adapter.runTurn({
      cwd: workDir,
      prompt: "review",
      mode: "readonly",
      timeoutMs: 5000,
      hookMetricsDir: hookDir,
      override: { command: fakeScript, extraArgs: ["--no-result"] },
      onEvent: () => {},
    });
    assert.equal(noTerminal.ok, true);
    assert.equal(noTerminal.outputText.includes("[done] verified"), false);
    assert.equal(noTerminal.finalReply, null);

    // Abort cancellation check
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 80);
    const cancelledRes = await adapter.runTurn({
      cwd: workDir,
      prompt: "slow",
      mode: "readonly",
      timeoutMs: 10000,
      hookMetricsDir: hookDir,
      override: { command: fakeScript, extraArgs: ["--slow"] },
      signal: controller.signal,
      onEvent: () => {},
    });
    assert.equal(cancelledRes.ok, false);
    assert.equal(cancelledRes.errorKind, "cancelled");
  });

  it("classifies quota, auth, timeout, and cancellation errors reliably", () => {
    assert.equal(
      classifyError({ exitCode: 1, stderr: "HTTP 429 rate limit exceeded", timedOut: false, cancelled: false }),
      "quota_exhausted",
    );
    assert.equal(
      classifyError({ exitCode: 1, stderr: "401 Unauthorized: login required", timedOut: false, cancelled: false }),
      "auth_error",
    );
    assert.equal(
      classifyError({ exitCode: 1, stderr: "", timedOut: true, cancelled: false }),
      "timeout",
    );
    assert.equal(
      classifyError({ exitCode: 1, stderr: "", timedOut: false, cancelled: true }),
      "cancelled",
    );
  });

  it("classifies Codex missing environment and Cursor stalled reconnects separately", () => {
    const status = { exitCode: 1, stderr: "", timedOut: false, cancelled: false };
    assert.equal(classifyError({ ...status, lastErrorText: "Missing environment variable: `CLIPROXY_API_KEY`." }), "config_error");
    assert.equal(classifyError({ ...status, stderr: "RetriableError: Agent turn stopped after repeated resume attempts made no progress" }), "connection_error");
    assert.equal(classifyError({ ...status, stderr: "Error: [unavailable]" }), "connection_error");
    assert.equal(classifyError({ ...status, stderr: "Error: [unavailable] feature flag" }), "unknown");
  });

  it("sanitizes AGY account-verification challenges before returning or publishing diagnostics", async () => {
    const browserCheck = { exitCode: 1, stderr: "Please verify your account in your browser.", timedOut: false, cancelled: false };
    assert.equal(classifyError({ ...browserCheck, backend: "agy" }), "auth_error");
    assert.equal(classifyError({ ...browserCheck, backend: "grok" }), "unknown");
    const dir = makeTempDir("poly-agy-account-verification-");
    const fake = path.join(dir, "agy-fixture");
    const secretUrl = "https://accounts.example.invalid/verify?access_token=fixture-secret&state=fixture-state";
    fs.writeFileSync(fake, `#!/usr/bin/env node
const error = ${JSON.stringify(`Eligibility check failed: Your current account is not eligible for Antigravity. Verify at ${secretUrl}.`)};
process.stdout.write(JSON.stringify({event:"result",result:{status:"error",error}})+"\\n");
`, { mode: 0o700 });
    for (const mode of ["write", "readonly"] as const) {
      const events: Array<{ kind: string; content: string }> = [];
      const result = await new AgyAdapter().runTurn({
        cwd: dir, prompt: "Run a task", mode, timeoutMs: 3000, hookMetricsDir: dir,
        override: { command: fake }, onEvent: (event) => events.push({ kind: event.kind, content: event.content }),
      });

      assert.equal(result.ok, false, mode);
      assert.equal(result.errorKind, "auth_error", mode);
      assert.match(result.errorMessage ?? "", /browser check/i);
      assert.doesNotMatch(result.errorMessage ?? "", /https?:|fixture-secret|fixture-state/);
      assert.ok(events.some((event) => event.kind === "error"));
      assert.ok(events.every((event) => !/https?:|fixture-secret|fixture-state/.test(event.content)));
    }
  });

  it("passes an owner-only environment file to the worker and rejects an exposed file before starting it", async () => {
    const dir = makeTempDir("poly-codex-env-");
    const file = path.join(dir, "credential");
    const cli = path.join(dir, "fake-codex");
    fs.writeFileSync(file, "fixture-value\n", { mode: 0o600 });
    fs.writeFileSync(cli, `#!${process.execPath}
if (process.env.POLY_TEST_CREDENTIAL !== "fixture-value") process.exit(1);
process.stdout.write(JSON.stringify({ type:"item.completed", item:{type:"agent_message", text:"bridge ok"} }) + "\\n");
`, { mode: 0o700 });
    const input = {
      cwd: dir, prompt: "test", mode: "readonly" as const, timeoutMs: 5000, hookMetricsDir: dir,
      override: { command: cli, envFiles: { POLY_TEST_CREDENTIAL: file } }, onEvent: () => {},
    };
    const adapter = new CodexAdapter();
    const ok = await adapter.runTurn(input);
    assert.equal(ok.ok, true);
    assert.equal(ok.outputText, "bridge ok");
    assert.equal(process.env.POLY_TEST_CREDENTIAL, undefined);
    fs.chmodSync(file, 0o644);
    const blocked = await adapter.runTurn(input);
    assert.equal(blocked.errorKind, "config_error");
    assert.equal(blocked.exitCode, null);
    assert.match(blocked.errorMessage ?? "", /private environment file for POLY_TEST_CREDENTIAL/);
    assert.equal(blocked.errorMessage?.includes(file), false);
  });

  it("parses real grok streaming-json events with data chunks, tool_call_update, and end cumulative usage", () => {
    const adapter = new GrokAdapter() as unknown as {
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const tracker = createTurnTracker();
    const events: Array<{ kind: string; title?: string; content: string }> = [];
    const lines = [
      JSON.stringify({ type: "available_commands", tools: ["read_file", "grep"], commands: ["compact"] }),
      JSON.stringify({ type: "text", data: "@coordinator " }),
      JSON.stringify({ type: "text", data: "[review_pass] ok" }),
      JSON.stringify({
        type: "usage",
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cache_read_input_tokens: 500,
          cache_creation_input_tokens: 0,
          reasoning_tokens: 50,
        },
      }),
      JSON.stringify({ type: "tool_call" }),
      JSON.stringify({
        type: "tool_call_update",
        toolCallId: "call-1",
        status: null,
        locations: [{ path: "/tmp/proj/package.json" }],
      }),
      JSON.stringify({
        type: "tool_call_update",
        toolCallId: "call-1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "{\"name\":\"poly-swarm\"}" } }],
        rawOutput: { type: "ReadFile" },
      }),
      JSON.stringify({
        type: "end",
        stopReason: "end_turn",
        sessionId: "grok-real-ses-1",
        usage: {
          input_tokens: 33435,
          cache_read_input_tokens: 34944,
          cache_creation_input_tokens: 0,
          output_tokens: 1657,
          reasoning_tokens: 1507,
          total_tokens: 70036,
        },
        total_cost_usd: 0.03205656,
      }),
    ];

    for (const line of lines) {
      adapter.handleStdoutLine(line, tracker, (e) =>
        events.push(e as { kind: string; title?: string; content: string }),
      );
    }

    assert.equal(tracker.sessionId, "grok-real-ses-1");
    assert.equal(tracker.toolCallsCount, 1);
    assert.equal(tracker.textParts.join(""), "@coordinator [review_pass] ok");
    assert.equal(tracker.finalReply, null);
    assert.equal(events.some((e) => e.kind === "raw"), false);
    assert.ok(events.some((e) => e.kind === "tool_result" && e.title === "ReadFile"));
    assert.equal(tracker.usage?.input_tokens, 33435);
    assert.equal(tracker.usage?.cache_read_tokens, 34944);
    assert.equal(tracker.usage?.output_tokens, 1657);
    assert.equal(tracker.usage?.total_tokens, 70036);
    assert.ok(Math.abs((tracker.usage?.cost_usd ?? 0) - 0.03205656) < 1e-9);
  });

  it("parses opencode v2.3.2 retry rate-limit events into structured error events", () => {
    const adapter = new OpenCodeAdapter() as unknown as {
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const tracker = createTurnTracker();
    const events: Array<{ kind: string; title?: string; content: string }> = [];
    adapter.handleStdoutLine(
      JSON.stringify({
        type: "retry",
        sessionID: "ses_oc_retry_1",
        attempt: 2,
        nextRetryAt: Date.now() + 30_000,
        error: {
          type: "provider.rate-limit",
          message: "Resource has been exhausted (e.g. check quota).",
          status: 429,
        },
      }),
      tracker,
      (e) => events.push(e as { kind: string; title?: string; content: string }),
    );

    assert.equal(tracker.sessionId, "ses_oc_retry_1");
    assert.equal(events[0]?.kind, "error");
    assert.equal(events[0]?.title, "OpenCode Retry");
    assert.ok(tracker.lastErrorText?.includes("HTTP 429"));
    assert.equal(
      classifyError({
        exitCode: 1,
        stderr: "",
        lastErrorText: tracker.lastErrorText,
        timedOut: false,
        cancelled: false,
      }),
      "quota_exhausted",
    );
  });

  it("parses codex turn.started/error notice and codebuddy system/errors without false quota cooldown", () => {
    const codexAdapter = new CodexAdapter() as unknown as {
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const codexTracker = createTurnTracker();
    const codexEvents: Array<{ kind: string; title?: string }> = [];
    codexAdapter.handleStdoutLine(
      JSON.stringify({ type: "turn.started" }),
      codexTracker,
      (e) => codexEvents.push(e as { kind: string; title?: string }),
    );
    codexAdapter.handleStdoutLine(
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_0", type: "error", message: "`[features].multi_agent` is deprecated." },
      }),
      codexTracker,
      (e) => codexEvents.push(e as { kind: string; title?: string }),
    );
    assert.equal(codexEvents[0]?.kind, "system");
    assert.equal(codexEvents[0]?.title, "turn.started");
    assert.equal(codexEvents[1]?.kind, "system");
    assert.equal(codexEvents[1]?.title, "codex.notice");

    const cbAdapter = new CodeBuddyAdapter() as unknown as {
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const cbTracker = createTurnTracker();
    const cbEvents: Array<{ kind: string; title?: string; content: string }> = [];
    cbAdapter.handleStdoutLine(
      JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: "cb-ses-1",
        model: "hy4-preview",
        permissionMode: "plan",
      }),
      cbTracker,
      (e) => cbEvents.push(e as { kind: string; title?: string; content: string }),
    );
    cbAdapter.handleStdoutLine(
      JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        session_id: "cb-ses-1",
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
        errors: ["Authentication required. Please use /login command to sign in to your account"],
        _meta: { creditStatus: "unknown" },
      }),
      cbTracker,
      (e) => cbEvents.push(e as { kind: string; title?: string; content: string }),
    );

    assert.equal(cbTracker.sessionId, "cb-ses-1");
    assert.equal(cbEvents[0]?.kind, "system");
    assert.equal(cbEvents[0]?.title, "init");
    assert.equal(cbEvents.some((e) => e.kind === "usage"), false);
    assert.equal(
      cbTracker.lastErrorText,
      "Authentication required. Please use /login command to sign in to your account",
    );
    assert.equal(
      classifyError({
        exitCode: 1,
        stderr: "",
        lastErrorText: cbTracker.lastErrorText,
        timedOut: false,
        cancelled: false,
      }),
      "auth_error",
    );
  });

  it("keeps new and resumed CodeBuddy commit authors in the headless sandbox", async () => {
    const adapter = new CodeBuddyAdapter();
    const base = {
      prompt: "fixture", cwd: "/tmp", mode: "write" as const, commitRequired: true,
      timeoutMs: 1000, hookMetricsDir: "/tmp", onEvent: () => {},
    };
    for (const sessionId of [null, "continued"]) {
      const { args } = adapter.buildCommand({ ...base, sessionId });
      assert.equal(args.includes("-y"), false);
      assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk");
      assert.ok(args.includes("--strict-mcp-config"));
      assert.deepEqual(args.filter(arg => arg.startsWith("Bash(")), ["Bash(git add -- *)", "Bash(git commit -m *)"]);
      assert.deepEqual(JSON.parse(args[args.indexOf("--settings") + 1]!).sandbox, {
        enabled: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, excludedCommands: [],
      });
    }
    for (const override of [{ extraArgs: ["-y"] }, { protocol: "acp" as const }]) {
      const res = await adapter.runTurn({ ...base, override: { ...override, command: "/nonexistent-fixture" } });
      assert.equal(res.errorKind, "config_error");
      assert.equal(res.toolCallsCount, 0);
    }
    const readonly = adapter.buildCommand({ ...base, mode: "readonly" }).args;
    assert.ok(readonly.includes("--disallowedTools") && !readonly.includes("--allowedTools"));
  });

  it("matches CodeBuddy write and Git receipts by top-level call ID, never by output text", () => {
    const adapter = new CodeBuddyAdapter() as unknown as {
      handleStdoutLine(line: string, tracker: ReturnType<typeof createTurnTracker>, emit: (e: NormalizedEvent) => void): void;
    };
    const stream = createTurnTracker();
    const proof = createWorkerOperationProofTracker(["workspace_write", "git_commit"], { git_commit: { path: "badge.txt" } });
    const events: NormalizedEvent[] = [];
    const send = (type: string, block: object, parent?: string) => adapter.handleStdoutLine(
      JSON.stringify({ type, parent_tool_use_id: parent, message: { content: [block] } }), stream,
      e => { events.push(e); trackWorkerOperationProof(proof, e); },
    );
    const bash = (id: string, command = "git commit -m QA", extra = {}, parent?: string) =>
      send("assistant", { type: "tool_use", name: "Bash", id, input: { command, ...extra } }, parent);
    const ok = { exitCode: 0, signal: null, interrupted: false, sandboxDenied: false };
    const result = (id: string, rawResponse?: object, parent?: string, error = false) =>
      send("user", { type: "tool_result", tool_use_id: id, is_error: error, content: "Exit Code: 0", _meta: { rawResponse } }, parent);
    send("assistant", { type: "tool_use", id: "w", name: "Write", input: { file_path: "badge.txt", content: "private body" } });
    result("write_file");
    assert.equal(proof.satisfied.has("workspace_write"), false);
    result("w");
    assert.ok(proof.satisfied.has("workspace_write"));
    assert.doesNotMatch(JSON.stringify(events), /private body/);
    bash("mixed", "git add -- badge.txt && git status --porcelain");
    result("mixed", ok);
    assert.equal(proof.gitAddCommandSucceeded, false);
    bash("a", "git add -- badge.txt");
    result("a", ok);
    assert.ok(proof.gitAddTargetsSucceeded.has("badge.txt"));
    for (const [i, raw] of [undefined, {}, { ...ok, exitCode: 1 }, { ...ok, signal: "SIGTERM" },
      { ...ok, interrupted: true }, { ...ok, exitCode: "0" }].entries()) {
      bash(String(i));
      result(String(i), raw);
    }
    bash("err"); result("err", ok, undefined, true);
    bash("child", undefined, {}, "nested"); result("child", ok, "nested");
    bash("bg", undefined, { run_in_background: true }); result("bg", ok);
    bash("dup"); bash("dup"); result("dup", ok);
    bash("chain", "git add -- badge.txt && git commit -m QA"); result("chain", ok);
    bash("c"); result("wrong", ok); result("c", ok, "nested"); result("", ok);
    assert.equal(proof.gitCommitCommandsSucceeded, 0);
    assert.equal(proof.gitWritePermissionDenied, false);
    result("c", ok); result("c", ok);
    assert.equal(proof.gitCommitCommandsSucceeded, 1);
    assert.equal(proof.satisfied.has("git_commit"), false, "the engine must still verify actual Git history");
    bash("denied"); result("denied", { ...ok, sandboxDenied: true });
    assert.equal(proof.gitCommitCommandsSucceeded, 1);
    assert.equal(proof.gitWritePermissionDenied, true);
  });

  it("ignores non-fatal MCP stderr warnings when exitCode is 0 and parses codebuddy assistant/user stream cleanly", () => {
    assert.equal(
      classifyError({
        exitCode: 0,
        stderr:
          '2026-11-23T03:13:03Z ERROR rmcp::transport::worker: when AuthRequired(AuthRequiredError { www_authenticate_header: "Bearer" })',
        lastErrorText: null,
        timedOut: false,
        cancelled: false,
      }),
      "none",
    );

    const cursorAdapter = new CursorAdapter() as unknown as {
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const curTracker = createTurnTracker();
    const curEvents: Array<{ kind: string; title?: string }> = [];
    cursorAdapter.handleStdoutLine(
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "prompt" }] } }),
      curTracker,
      (e) => curEvents.push(e as { kind: string; title?: string }),
    );
    assert.equal(curEvents[0]?.kind, "system");

    const cbAdapter = new CodeBuddyAdapter() as unknown as {
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const cbTracker = createTurnTracker();
    const cbEvents: Array<{ kind: string; title?: string; content: string }> = [];
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "cb-ok-1", model: "fast-model", permissionMode: "plan" }),
      JSON.stringify({
        type: "assistant",
        session_id: "cb-ok-1",
        message: {
          content: [{ type: "tool_use", id: "call_1", name: "Read", input: { file_path: "package.json" } }],
        },
      }),
      JSON.stringify({
        type: "user",
        session_id: "cb-ok-1",
        message: {
          content: [{ type: "tool_result", tool_use_id: "call_1", content: '{"name":"poly-swarm"}' }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        session_id: "cb-ok-1",
        message: {
          content: [
            { type: "thinking", thinking: "Verified package.json." },
            { type: "text", text: "@coordinator [review_pass] poly-swarm v0.1.0" },
          ],
        },
      }),
      JSON.stringify({
        type: "result",
        is_error: false,
        session_id: "cb-ok-1",
        result: "@coordinator [review_pass] poly-swarm v0.1.0",
        usage: { input_tokens: 76101, output_tokens: 151, cache_read_input_tokens: 50432 },
        total_cost_usd: 0,
      }),
    ];

    for (const line of lines) {
      cbAdapter.handleStdoutLine(line, cbTracker, (e) =>
        cbEvents.push(e as { kind: string; title?: string; content: string }),
      );
    }

    assert.equal(cbTracker.sessionId, "cb-ok-1");
    assert.equal(cbTracker.toolCallsCount, 1);
    assert.equal(cbTracker.lastResultText, "@coordinator [review_pass] poly-swarm v0.1.0");
    assert.equal(cbTracker.finalReply, "@coordinator [review_pass] poly-swarm v0.1.0");
    assert.equal(cbTracker.textParts.join(""), "@coordinator [review_pass] poly-swarm v0.1.0");
    assert.equal(cbEvents.some((e) => e.kind === "raw"), false);
    assert.ok(cbEvents.some((e) => e.kind === "thought"));
    assert.ok(cbEvents.some((e) => e.kind === "tool_call" && e.title === "Read"));
    assert.ok(cbEvents.some((e) => e.kind === "tool_result" && e.title === "call_1"));
    assert.equal(cbTracker.usage?.input_tokens, 76101);
    assert.equal(cbTracker.usage?.cache_read_tokens, 50432);
    assert.equal(cbTracker.usage?.output_tokens, 151);
  });

  it("parses real agy init and step_update stream with exact usage and tool calls", () => {
    const adapter = new AgyAdapter() as unknown as {
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const tracker = createTurnTracker();
    const events: Array<{ kind: string; title?: string; content: string }> = [];
    const lines = [
      JSON.stringify({ event: "init", conversation_id: "agy-conv-1", init: { cwd: "/tmp/repo", tools: ["read_file", "run_command"] } }),
      JSON.stringify({ event: "step_update", step_update: { step_index: 0, state: "DONE", step_type: "user_input" } }),
      JSON.stringify({ event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "agent_response", text_delta: "Hello " } }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "Poly-Swarm",
          usage: { input_tokens: 1200, output_tokens: 80, thinking_tokens: 40, cache_read_tokens: 300 },
        },
      }),
      JSON.stringify({ event: "step_update", step_update: { step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: "src/a.ts" } } } }),
      JSON.stringify({ event: "step_update", step_update: { step_index: 3, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { result: "ok" } } }),
      JSON.stringify({ event: "step_update", step_update: { step_index: 4, state: "ERROR", step_type: "tool", tool_name: "run_command", tool_info: { error: { message: "denied" } } } }),
    ];

    for (const line of lines) {
      adapter.handleStdoutLine(line, tracker, (e) => events.push(e as { kind: string; title?: string; content: string }));
    }

    assert.equal(tracker.sessionId, "agy-conv-1");
    assert.equal(tracker.textParts.join(""), "Hello Poly-Swarm");
    assert.equal(tracker.finalReply, null);
    assert.equal(tracker.toolCallsCount, 1);
    assert.equal(tracker.usage?.accuracy, "exact");
    assert.equal(tracker.usage?.input_tokens, 1200);
    assert.equal(tracker.usage?.output_tokens, 80);
    assert.equal(tracker.usage?.reasoning_tokens, 40);
    assert.equal(tracker.usage?.cache_read_tokens, 300);
    assert.equal(events.some((e) => e.kind === "raw"), false);
    assert.ok(events.some((e) => e.kind === "error" && e.title === "run_command" && e.content === "denied"));
  });

  it("catches exit-0 fatal is_error (codebuddy 400), detects config_error, avoids 14013 false positive, and recovers opencode retry", async () => {
    const workDir = makeTempDir("poly-cb-err-");
    const fakeCb = path.join(workDir, "fake-cb.mjs");
    fs.writeFileSync(
      fakeCb,
      `#!/usr/bin/env node
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "cb-err-1", model: "primary-model" }));
console.log(JSON.stringify({ type: "result", is_error: true, session_id: "cb-err-1", result: "400 model [primary-model] service info not found" }));
`,
      { mode: 0o755 },
    );

    const cbRes = await new CodeBuddyAdapter().runTurn({
      cwd: workDir,
      prompt: "hi",
      mode: "readonly",
      timeoutMs: 5000,
      hookMetricsDir: workDir,
      override: { command: fakeCb },
      onEvent: () => {},
    });
    assert.equal(cbRes.ok, false);
    assert.equal(cbRes.errorKind, "config_error");

    assert.equal(
      classifyError({
        exitCode: 1,
        stderr: 'Ambiguous model "DeepSeek-Flash". Specify a model key: dfmodel',
        timedOut: false,
        cancelled: false,
      }),
      "config_error",
    );

    assert.equal(
      classifyError({
        exitCode: 1,
        stderr: "Build failed on line 14013",
        timedOut: false,
        cancelled: false,
      }),
      "unknown",
    );

    const oc = new OpenCodeAdapter() as unknown as {
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const ocTracker = createTurnTracker();
    oc.handleStdoutLine(
      JSON.stringify({ type: "retry", error: { type: "rate-limit", status: 429, message: "retry" } }),
      ocTracker,
      () => {},
    );
    oc.handleStdoutLine(JSON.stringify({ type: "text", part: { text: "Recovered OK" } }), ocTracker, () => {});
    oc.handleStdoutLine(JSON.stringify({ type: "step_finish", part: { reason: "stop" } }), ocTracker, () => {});
    assert.equal(
      classifyError({
        exitCode: 0,
        stderr: "",
        lastErrorText: ocTracker.lastErrorText,
        hasFatalError: ocTracker.hasFatalError,
        timedOut: false,
        cancelled: false,
      }),
      "none",
    );
  });

  it("parses model lists from agy, cursor, codebuddy, and qoder CLI outputs", () => {
    const agyModels = parseAgyModelsOutput("Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\n");
    assert.deepEqual(agyModels, [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }]);

    const curModels = parseCursorModelsOutput("Available models\n\nauto - Auto (default)\ngrok-4.7-high-fast - Grok 4.7 High Fast\n");
    assert.equal(curModels.length, 2);
    assert.equal(curModels[1]?.id, "grok-4.7-high-fast");

    const cbModels = parseCodeBuddyModelsFromHelp("  --model <model>  Currently supported: (hy4std, hy4flash-free, glm-5.3)");
    assert.equal(cbModels.length, 3);
    assert.equal(cbModels[1]?.id, "hy4flash-free");

    const qoderModels = parseQoderModelsOutput("MODEL\nAuto\nDeepSeek-Flash\nDeepSeek-Flash\ngpt-6-luna (custom-id-1)\n");
    assert.ok(qoderModels.some((m) => m.id === "Auto"));
    assert.ok(qoderModels.some((m) => m.id === "dfmodel"));
    assert.ok(qoderModels.some((m) => m.id === "custom-id-1"));
  });

  it("classifies multiline 400 model errors as config_error, catches opencode step_finish error, and flags Workspace Trust", () => {
    assert.equal(
      classifyError({
        exitCode: 1,
        stderr: "Workspace Trust Required\nDo you trust the contents of this directory?",
        timedOut: false,
        cancelled: false,
      }),
      "auth_error",
    );
    assert.equal(
      classifyError({
        exitCode: 1,
        stderr: "Request failed with status 400\nBad Request: invalid model tier specified",
        timedOut: false,
        cancelled: false,
      }),
      "config_error",
    );

    const oc = new OpenCodeAdapter() as unknown as {
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const tracker = createTurnTracker();
    oc.handleStdoutLine(
      JSON.stringify({ type: "step_finish", part: { reason: "error" } }),
      tracker,
      () => {},
    );
    assert.equal(tracker.hasFatalError, true);
    assert.ok(tracker.lastErrorText);
    assert.notEqual(
      classifyError({
        exitCode: 0,
        stderr: "",
        lastErrorText: tracker.lastErrorText,
        hasFatalError: tracker.hasFatalError,
        timedOut: false,
        cancelled: false,
      }),
      "none",
    );

    // exitCode=0 with stderr 429 and empty output must be classified as quota_exhausted
    assert.equal(
      classifyError({
        exitCode: 0,
        stderr: "HTTP 429 rate limit exceeded",
        hasOutput: false,
        timedOut: false,
        cancelled: false,
      }),
      "quota_exhausted",
    );
    assert.equal(
      classifyError({
        exitCode: 0,
        stderr: "HTTP 429 warning but succeeded",
        hasOutput: true,
        timedOut: false,
        cancelled: false,
      }),
      "none",
    );
  });

  it("delivers large prompts via stdinText without ARG_MAX E2BIG errors", async () => {
    const dir = makeTempDir("poly-stdin-");
    const echoScript = path.join(dir, "echo-stdin.mjs");
    fs.writeFileSync(
      echoScript,
      `#!/usr/bin/env node
let data = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { data += c; });
process.stdin.on("end", () => { process.stdout.write(String(Buffer.byteLength(data, "utf8"))); });
`,
      { mode: 0o755 },
    );

    const largeText = "中文测试载荷".repeat(4000);
    const lines: string[] = [];
    const res = await spawnStreamingCli({
      command: echoScript,
      args: ["-"],
      cwd: dir,
      stdinText: largeText,
      timeoutMs: 5000,
      onLine: (stream, line) => {
        if (stream === "stdout") lines.push(line);
      },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(Number(lines.join("")), Buffer.byteLength(largeText, "utf8"));
  });

  it("classifies E2BIG and ENOENT spawn failures as adapter results", async () => {
    const dir = makeTempDir("poly-spawn-error-");
    const missingInterpreter = path.join(dir, "missing-interpreter");
    const fixture = path.join(dir, "spawn-error-fixture");
    fs.writeFileSync(fixture, `#!${missingInterpreter}\n`, { mode: 0o755 });
    const cases = [
      { command: process.execPath, prompt: "x".repeat(4 * 1024 * 1024), code: "E2BIG", kind: "config_error" },
      { command: fixture, prompt: "read", code: "ENOENT", kind: "binary_missing" },
    ] as const;
    for (const { command, prompt, code, kind } of cases) {
      const errors: string[] = [];
      const result = await new QoderAdapter().runTurn({
        cwd: dir, prompt, mode: "readonly", sessionId: "prior-session", timeoutMs: 5000,
        hookMetricsDir: dir, override: { command },
        onEvent: (event) => { if (event.kind === "error") errors.push(event.content); },
      });
      assert.equal(result.ok, false);
      assert.equal(result.errorKind, kind);
      assert.equal(result.exitCode, null);
      assert.equal(result.sessionId, "prior-session");
      assert.match(result.errorMessage ?? "", new RegExp(code));
      assert.deepEqual(errors, [result.errorMessage]);
    }
  });

  for (const shutdown of ["abort", "hard", "idle"] as const) {
    it(`reaps a SIGTERM-resistant CLI descendant after ${shutdown} and leader exit`, {
      skip: process.platform === "win32", timeout: 10_000,
    }, async () => {
      const dir = makeTempDir("poly-cli-group-");
      const fixture = path.join(dir, "group-fixture.cjs");
      fs.writeFileSync(fixture, `
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", ${JSON.stringify(`
  process.on("SIGTERM", () => {});
  setTimeout(() => process.exit(0), 9000);
  process.stdout.write("ready\\n");
`)}], { stdio: ["ignore", "pipe", process.argv[2]] });
child.stdout.once("data", () => process.stdout.write(String(child.pid) + "\\n"));
`);
      const controller = new AbortController();
      let descendant = 0;
      try {
        const result = await spawnStreamingCli({
          command: process.execPath,
          args: [fixture, shutdown === "idle" ? "inherit" : "ignore"],
          cwd: dir, timeoutMs: shutdown === "hard" ? 1000 : 6000,
          idleTimeoutMs: shutdown === "idle" ? 1000 : undefined,
          signal: controller.signal,
          onLine: (stream, line) => {
            if (stream !== "stdout") return;
            descendant = Number(line);
            if (shutdown === "abort") controller.abort();
          },
        });
        assert.ok(descendant > 0, "the SIGTERM handler must be installed before shutdown");
        assert.equal(result.cancelled, shutdown === "abort");
        assert.equal(result.timeoutReason, shutdown === "abort" ? null : shutdown);
        // SIGKILL delivery is asynchronous; a zombie is already stopped.
        let running = true;
        for (let attempt = 0; running && attempt < 20; attempt++) {
          try {
            process.kill(descendant, 0);
            if (process.platform === "linux") {
              const stat = fs.readFileSync(`/proc/${descendant}/stat`, "utf8");
              running = stat[stat.lastIndexOf(")") + 2] !== "Z";
            }
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code !== "ESRCH" && code !== "ENOENT") throw err;
            running = false;
          }
          if (running) await delay(10);
        }
        assert.equal(running, false, "turn settled while its descendant was still running");
      } finally {
        if (descendant > 0) {
          try { process.kill(descendant, "SIGKILL"); } catch { /* already gone */ }
        }
      }
    });
  }

  it("keeps Codex workspace-write scoped to the assigned worktree and tracks file_change events", () => {
    const repo = makeTempDir("poly-codex-wt-");
    execFileSync("git", ["init", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Poly Test"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "poly@example.com"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "a.txt"), "hi\n", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
    const wtDir = path.join(repo, ".poly-swarm-test-wt");
    execFileSync("git", ["worktree", "add", "-b", "feat/x", wtDir, "HEAD"], { cwd: repo });

    const adapter = new CodexAdapter() as unknown as {
      buildCommand: CodexAdapter["buildCommand"];
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const writeCmd = adapter.buildCommand({
      cwd: wtDir,
      prompt: "edit",
      mode: "write",
      timeoutMs: 10000,
      hookMetricsDir: "/tmp/hooks",
      onEvent: () => {},
    }).args;
    assert.equal(writeCmd.includes("--add-dir"), false);
    assert.equal(writeCmd.includes("--trust"), false);
    assert.ok(writeCmd.includes("--sandbox") && writeCmd.includes("workspace-write"));

    const traeWriteCmd = new TraeAdapter().buildCommand({
      cwd: wtDir,
      prompt: "edit",
      mode: "write",
      timeoutMs: 10000,
      hookMetricsDir: "/tmp/hooks",
      onEvent: () => {},
    }).args;
    assert.equal(traeWriteCmd.includes("--add-dir"), false);

    const roCmd = adapter.buildCommand({
      cwd: wtDir,
      prompt: "read",
      mode: "readonly",
      timeoutMs: 10000,
      hookMetricsDir: "/tmp/hooks",
      onEvent: () => {},
    }).args;
    assert.equal(roCmd.includes("--add-dir"), false);
    assert.equal(roCmd.includes("--trust"), false);

    const tracker = createTurnTracker();
    adapter.handleStdoutLine(
      JSON.stringify({ type: "item.started", item: { type: "file_change" } }),
      tracker,
      () => {},
    );
    assert.equal(tracker.hadFileChange, true);
  });

  it("supports idle activity renewal, idle timeout precedence over stderr noise, and hard turn limit", async () => {
    const dir = makeTempDir("poly-timeout-");
    const fakeCli = path.join(dir, "fake-cli.mjs");
    fs.writeFileSync(
      fakeCli,
      `#!/usr/bin/env node
const mode = process.argv[2];
if (mode === "heartbeat") {
  console.log(JSON.stringify({ text: "beat-0" }));
  let count = 0;
  const iv = setInterval(() => {
    count += 1;
    console.log(JSON.stringify({ text: "beat-" + count }));
    if (count >= 10) {
      clearInterval(iv);
      process.exit(0);
    }
  }, 180);
} else if (mode === "silent-with-stderr") {
  console.error("ERROR rmcp::transport::worker: AuthRequired unrelated MCP noise");
  setTimeout(() => process.exit(0), 4000);
} else if (mode === "endless-stdout") {
  console.log(JSON.stringify({ text: "tick-0" }));
  const iv = setInterval(() => console.log(JSON.stringify({ text: "tick" })), 60);
}
`,
      { mode: 0o755 },
    );

    class TestStreamAdapter extends BaseCliAdapter {
      readonly id = "mock" as const;
      readonly capabilities = {
        supportsAcp: false,
        supportsHeadless: true,
        supportsResume: false,
        supportsExactUsage: false,
        supportsStrictReadonly: true,
        defaultBinaryCandidates: [fakeCli],
      };
      buildCommand() {
        return { args: [] };
      }
      protected handleStdoutLine(line: string, tracker: ReturnType<typeof createTurnTracker>) {
        const parsed = JSON.parse(line) as { text?: string };
        if (parsed.text) tracker.textParts.push(parsed.text);
      }
    }

    const adapter = new TestStreamAdapter();

    // 1. Active stdout heartbeats reset idle timer and succeed beyond single idleTimeoutMs
    const okRes = await adapter.runTurn({
      cwd: dir,
      prompt: "hb",
      mode: "readonly",
      timeoutMs: 6000,
      idleTimeoutMs: 1400,
      hookMetricsDir: dir,
      override: { command: fakeCli, extraArgs: ["heartbeat"] },
      onEvent: () => {},
    });
    assert.equal(okRes.ok, true, okRes.errorMessage ?? "");
    assert.match(okRes.outputText, /beat-10/);

    // 2. Idle hang with noisy stderr fails with idle timeout message, not masked by stderr
    const idleRes = await adapter.runTurn({
      cwd: dir,
      prompt: "idle",
      mode: "readonly",
      timeoutMs: 4000,
      idleTimeoutMs: 350,
      hookMetricsDir: dir,
      override: { command: fakeCli, extraArgs: ["silent-with-stderr"] },
      onEvent: () => {},
    });
    assert.equal(idleRes.ok, false);
    assert.equal(idleRes.errorKind, "timeout");
    assert.match(idleRes.errorMessage ?? "", /idle limit 350ms with no stdout activity/);
    assert.equal(/rmcp::transport/.test(idleRes.errorMessage ?? ""), false);

    // 3. Endless stdout past hard wall-clock timeout fails with hard limit message
    const hardRes = await adapter.runTurn({
      cwd: dir,
      prompt: "hard",
      mode: "readonly",
      timeoutMs: 900,
      idleTimeoutMs: 750,
      hookMetricsDir: dir,
      override: { command: fakeCli, extraArgs: ["endless-stdout"] },
      onEvent: () => {},
    });
    assert.equal(hardRes.ok, false);
    assert.equal(hardRes.errorKind, "timeout");
    assert.match(hardRes.errorMessage ?? "", /Timed out after 900ms \(hard turn limit\)/);
  });

  it("reports honest supportsAcp/cliSupportsAcp/activeProtocol, preserves model provenance, and extracts actualModel only when reported", async () => {
    for (const adapter of [
      new AgyAdapter(),
      new CodeBuddyAdapter(),
      new GrokAdapter(),
      new OpenCodeAdapter(),
      new QoderAdapter(),
      new TraeAdapter(),
    ]) {
      assert.equal(adapter.capabilities.supportsAcp, false);
      assert.equal(adapter.capabilities.cliSupportsAcp, true);
      assert.equal(adapter.capabilities.activeProtocol, "headless_cli");
    }
    for (const adapter of [new CodexAdapter(), new CursorAdapter(), new MockAdapter()]) {
      assert.equal(adapter.capabilities.supportsAcp, false);
      assert.equal(adapter.capabilities.cliSupportsAcp, false);
      assert.equal(adapter.capabilities.activeProtocol, "headless_cli");
    }

    const detectedTs = 1_700_000_000_123;
    const merged = mergeModelOptions(
      [{ id: "live-m1", label: "Live 1" }],
      [{ id: "static-m1", label: "Static 1" }],
      "custom-cfg",
      detectedTs,
    );
    assert.deepEqual(merged[0], {
      id: "custom-cfg",
      label: "custom-cfg (当前配置)",
      source: "configured",
      detected_at: null,
    });
    assert.deepEqual(merged[1], {
      id: "live-m1",
      label: "Live 1",
      source: "detected",
      detected_at: detectedTs,
    });
    assert.deepEqual(merged[2], {
      id: "static-m1",
      label: "Static 1",
      source: "fallback",
      detected_at: null,
    });

    const dir = makeTempDir("poly-actual-model-");
    const fakeScript = path.join(dir, "fake-stream.mjs");
    fs.writeFileSync(
      fakeScript,
      `#!/usr/bin/env node
if (process.argv.includes("cursor")) {
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-c", model: "gpt-5.6-sol-high" }));
  console.log(JSON.stringify({ type: "result", is_error: false, result: "ok" }));
} else if (process.argv.includes("no-model")) {
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } }));
  console.log(JSON.stringify({ type: "result", is_error: false, result: "hi" }));
}
`,
      { mode: 0o755 },
    );

    const cursorRes = await new CursorAdapter().runTurn({
      cwd: dir,
      prompt: "test",
      mode: "readonly",
      model: "requested-only",
      timeoutMs: 3000,
      hookMetricsDir: dir,
      override: { command: fakeScript, extraArgs: ["cursor"] },
      onEvent: () => {},
    });
    assert.equal(cursorRes.actualModel, "gpt-5.6-sol-high");

    const unknownRes = await new CursorAdapter().runTurn({
      cwd: dir,
      prompt: "test",
      mode: "readonly",
      model: "requested-only",
      timeoutMs: 3000,
      hookMetricsDir: dir,
      override: { command: fakeScript, extraArgs: ["no-model"] },
      onEvent: () => {},
    });
    assert.equal(unknownRes.actualModel, null);
  });

  it("handles traecli exec/resume flags, auto model omission, and grok cancelled permission denial", async () => {
    const trae = new TraeAdapter();
    const newCmd = trae.buildCommand({
      cwd: "/tmp/proj",
      prompt: "run checks",
      mode: "readonly",
      model: "auto",
      effort: "high",
      timeoutMs: 10000,
      hookMetricsDir: "/tmp/hooks",
      onEvent: () => {},
    });
    assert.ok(newCmd.args.includes("exec") && newCmd.args.includes("-s") && newCmd.args.includes("read-only"));
    assert.equal(newCmd.args.includes("-m"), false);
    assert.equal(newCmd.args.includes("--trust"), false);
    assert.equal(newCmd.args.at(-1), "-");
    assert.equal(newCmd.stdinText, "run checks");

    const resumeCmd = trae.buildCommand({
      cwd: "/tmp/proj",
      prompt: "continue",
      mode: "write",
      sessionId: "trae-ses-1",
      model: "doubao-seed-code",
      timeoutMs: 10000,
      hookMetricsDir: "/tmp/hooks",
      onEvent: () => {},
    });
    assert.deepEqual(resumeCmd.args.slice(0, 3), ["exec", "resume", "trae-ses-1"]);
    assert.ok(resumeCmd.args.includes('sandbox_mode="workspace-write"'));
    assert.ok(resumeCmd.args.includes("-m") && resumeCmd.args.includes("doubao-seed-code"));

    assert.equal(
      classifyError({
        exitCode: 1,
        stderr: "Error: headless Codebase Git authentication failed",
        timedOut: false,
        cancelled: false,
      }),
      "auth_error",
    );

    const dir = makeTempDir("poly-grok-perm-");
    const fakeGrok = path.join(dir, "fake-grok");
    fs.writeFileSync(
      fakeGrok,
      `#!/usr/bin/env node
console.log(JSON.stringify({ type: "text", text: "Starting inspection..." }));
console.error("permission required: codegraph__codegraph_explore was not run, as a headless run cannot ask for approval");
console.log(JSON.stringify({ type: "end", stopReason: "cancelled", usage: { input_tokens: 10, output_tokens: 5 } }));
`,
      { mode: 0o755 },
    );
    const grokRes = await new GrokAdapter().runTurn({
      cwd: dir,
      prompt: "inspect",
      mode: "readonly",
      timeoutMs: 5000,
      hookMetricsDir: dir,
      override: { command: fakeGrok },
      onEvent: () => {},
    });
    assert.equal(grokRes.ok, false);
    assert.equal(grokRes.errorKind, "permission_denied");
    assert.match(grokRes.errorMessage ?? "", /approval required for codegraph__codegraph_explore/);
    assert.doesNotMatch(grokRes.errorMessage ?? "", /MCP/);

    // Grok Bash byte-array decoding & ANSI stripping
    const grokParser = new GrokAdapter() as unknown as {
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const byteTracker = createTurnTracker();
    const byteEvents: Array<{ kind: string; title?: string; content: string }> = [];
    grokParser.handleStdoutLine(
      JSON.stringify({
        type: "tool_call_update",
        toolCallId: "call-bash-1",
        status: "completed",
        rawOutput: {
          type: "Bash",
          output: [...Buffer.from("\x1b[1mhi\x1b[0m\n")],
          output_for_prompt: "",
        },
      }),
      byteTracker,
      (e) => byteEvents.push(e as { kind: string; title?: string; content: string }),
    );
    assert.ok(byteEvents.some((e) => e.kind === "tool_result" && e.title === "Bash" && e.content === "hi\n"));

    // Empty byte array must not mask non-empty failure content
    const emptyByteEvents: Array<{ kind: string; title?: string; content: string }> = [];
    grokParser.handleStdoutLine(
      JSON.stringify({
        type: "tool_call_update",
        toolCallId: "call-bash-2",
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "command denied" } }],
        rawOutput: { type: "Bash", output: [], output_for_prompt: "" },
      }),
      byteTracker,
      (e) => emptyByteEvents.push(e as { kind: string; title?: string; content: string }),
    );
    assert.ok(emptyByteEvents.some((e) => e.kind === "tool_result" && e.content === "command denied"));

    // CodeBuddy extraArgs must be placed before `--` when spawned via BaseCliAdapter
    const cbDir = makeTempDir("poly-cb-extra-");
    const fakeCb = path.join(cbDir, "fake-cb");
    fs.writeFileSync(
      fakeCb,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
console.log(JSON.stringify({ type: "result", result: JSON.stringify(args) }));
`,
      { mode: 0o755 },
    );
    const cbRun = await new CodeBuddyAdapter().runTurn({
      cwd: cbDir,
      prompt: "--",
      mode: "readonly",
      timeoutMs: 5000,
      hookMetricsDir: cbDir,
      override: { command: fakeCb, extraArgs: ["--max-turns", "3"] },
      onEvent: () => {},
    });
    assert.equal(cbRun.ok, true);
    const receivedArgs = JSON.parse(cbRun.outputText) as string[];
    assert.deepEqual(receivedArgs.slice(-4), ["--max-turns", "3", "--", "--"]);

    // permissions.ts helpers unit tests
    assert.equal(
      extractBlockedAction(
        "permission required: Execute `rtk ls -la` was not run, as a headless run cannot ask for approval",
      ),
      "Execute `rtk ls -la`",
    );
    assert.equal(extractBlockedAction("unrelated stderr"), null);
    assert.equal(
      decodeByteArrayOutput([...Buffer.from("\x1b]0;title\x07\x1b[32mok\x1b[0m\n")]),
      "ok\n",
    );
    assert.equal(decodeByteArrayOutput([300]), null);
    assert.equal(decodeByteArrayOutput("not-an-array"), null);

    // Grok sandbox fail-closed & sandbox resume conflict
    const sbFailDir = makeTempDir("poly-grok-sbfail-");
    const fakeGrokSbFail = path.join(sbFailDir, "fake-grok-sbfail");
    fs.writeFileSync(
      fakeGrokSbFail,
      `#!/usr/bin/env node
console.error("warning: sandbox could not be applied: test");
setTimeout(() => {
  console.log(JSON.stringify({ type: "text", text: "should not complete" }));
  console.log(JSON.stringify({ type: "end", stopReason: "end_turn" }));
}, 2000);
`,
      { mode: 0o755 },
    );
    const sbFailStart = Date.now();
    const sbFailRes = await new GrokAdapter().runTurn({
      cwd: sbFailDir,
      prompt: "inspect",
      mode: "readonly",
      timeoutMs: 5000,
      hookMetricsDir: sbFailDir,
      override: { command: fakeGrokSbFail },
      onEvent: () => {},
    });
    assert.equal(sbFailRes.ok, false);
    assert.equal(sbFailRes.errorKind, "config_error");
    assert.match(sbFailRes.errorMessage ?? "", /fail-closed/i);
    assert.ok(Date.now() - sbFailStart < 1500);

    const fakeGrokSbConflict = path.join(sbFailDir, "fake-grok-sbconflict");
    fs.writeFileSync(
      fakeGrokSbConflict,
      `#!/usr/bin/env node
console.error("error: cannot resume session with a different sandbox profile");
process.exit(1);
`,
      { mode: 0o755 },
    );
    const sbConflictRes = await new GrokAdapter().runTurn({
      cwd: sbFailDir,
      prompt: "continue",
      mode: "readonly",
      sessionId: "old",
      timeoutMs: 5000,
      hookMetricsDir: sbFailDir,
      override: { command: fakeGrokSbConflict },
      onEvent: () => {},
    });
    assert.equal(sbConflictRes.ok, false);
    assert.equal(sbConflictRes.errorKind, "config_error");
    assert.match(sbConflictRes.errorMessage ?? "", /fresh session/);
  });

  it("rejects conflicting Cursor readonly extraArgs before starting a process", async () => {
    const dir = makeTempDir("poly-cursor-ro-");
    const started = path.join(dir, "started");
    const fake = path.join(dir, "cursor-fixture");
    fs.writeFileSync(fake, `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(started)}, "1");
console.log("ok");
`, { mode: 0o755 });
    const run = (extraArgs: string[]) => new CursorAdapter().runTurn({
      cwd: dir,
      prompt: "read",
      mode: "readonly",
      timeoutMs: 3000,
      hookMetricsDir: dir,
      override: { command: fake, extraArgs },
      onEvent: () => {},
    });
    for (const extraArgs of [["-f"], ["--force"], ["--yolo"], ["--sandbox=disabled"], ["--sandbox", "disabled"]]) {
      const blocked = await run(extraArgs);
      assert.equal(blocked.ok, false, extraArgs.join(" "));
      assert.equal(blocked.errorKind, "config_error");
      assert.match(blocked.errorMessage ?? "", /Conflicting extraArgs are not permitted in Cursor readonly mode/);
      assert.equal(fs.existsSync(started), false, extraArgs.join(" "));
    }
    const allowed = await run(["--sandbox", "enabled"]);
    assert.equal(allowed.ok, true);
    assert.equal(fs.existsSync(started), true);
  });

  it("rejects readonly permission, sandbox and tool overrides before CLI or ACP launch", async () => {
    const dir = makeTempDir("poly-cli-readonly-");
    const started = path.join(dir, "started");
    const fake = path.join(dir, "readonly-fixture");
    fs.writeFileSync(fake, `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(started)}, "1");
process.stdout.write("fixture reply\\n");
`, { mode: 0o755 });
    const input = {
      cwd: dir, prompt: "read", mode: "readonly" as const, timeoutMs: 3000,
      hookMetricsDir: dir, onEvent: () => {},
    };
    const cases = [
      { adapter: new AgyAdapter(), flags: [["--mode", "configured"], ["--dangerously-skip-permissions"]] },
      { adapter: new GrokAdapter(), flags: [["--sandbox=configured"], ["--deny", "configured"], ["--allow=configured"], ["--subagents"]] },
      { adapter: new QoderAdapter(), flags: [["--disallowed-tools=configured"], ["--yolo"]] },
      { adapter: new CodeBuddyAdapter(), flags: [["--disallowedTools", "configured"], ["--allowedTools=configured"], ["-y"], ["-vy"]] },
      { adapter: new CodeBuddyAdapter(), protocol: "acp" as const, flags: [["--mcp-config=configured"]] },
    ];
    for (const { adapter, protocol, flags } of cases) {
      for (const extraArgs of [...flags, ["--permission-mode=configured"], ["--"]]) {
        const label = `${adapter.id} ${protocol ?? "headless"} ${extraArgs.join(" ")}`;
        const result = await adapter.runTurn({ ...input, override: { command: fake, protocol, extraArgs } });
        assert.equal(result.ok, false, label);
        assert.equal(result.errorKind, "config_error", label);
        assert.match(result.errorMessage ?? "", /readonly.*extraArgs/i, label);
        assert.equal(fs.existsSync(started), false, label);
      }
    }
    for (const { adapter, protocol, flags } of cases) {
      if (protocol) continue;
      const readonly = await adapter.runTurn({ ...input, override: { command: fake, extraArgs: ["--max-turns", "3"] } });
      assert.equal(readonly.ok, true, adapter.id);
      const write = await adapter.runTurn({ ...input, mode: "write", override: { command: fake, extraArgs: flags[0] } });
      assert.equal(write.ok, true, adapter.id);
    }
  });

  it("passes a Qoder readonly prompt after the option terminator and disallows Bash", async () => {
    const dir = makeTempDir("poly-qoder-argv-");
    const fake = path.join(dir, "qoder-argv-fixture");
    fs.writeFileSync(fake, `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ type: "result", result: JSON.stringify(process.argv.slice(2)) }) + "\\n");
`, { mode: 0o755 });
    const result = await new QoderAdapter().runTurn({
      cwd: dir, prompt: "--fixture-text", mode: "readonly", timeoutMs: 3000,
      hookMetricsDir: dir, override: { command: fake, extraArgs: ["--max-turns", "3"] }, onEvent: () => {},
    });
    assert.equal(result.ok, true);
    const args = JSON.parse(result.outputText) as string[];
    assert.equal(args[args.indexOf("--disallowed-tools") + 1], "Write,Edit,MultiEdit,NotebookEdit,Bash");
    assert.deepEqual(args.slice(-4), ["--max-turns", "3", "--", "--fixture-text"]);
  });

  it("classifies a Cursor quota signature through the adapter process", async () => {
    const dir = makeTempDir("poly-cursor-quota-");
    const fake = path.join(dir, "cursor-quota");
    fs.writeFileSync(fake, `#!/usr/bin/env node
console.error("ActionRequiredError: Increase limits for faster responses You're out of usage");
process.exit(1);
`, { mode: 0o755 });
    const result = await new CursorAdapter().runTurn({
      cwd: dir,
      prompt: "read",
      mode: "readonly",
      timeoutMs: 3000,
      hookMetricsDir: dir,
      override: { command: fake },
      onEvent: () => {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.errorKind, "quota_exhausted");
  });

  it("reports CodeBuddy ACP health only when the binary is installed and protocol is acp", async () => {
    const dir = makeTempDir("poly-cb-health-");
    const fake = path.join(dir, "codebuddy");
    fs.writeFileSync(fake, "#!/usr/bin/env node\nconsole.log('codebuddy test');\n", { mode: 0o755 });
    const adapter = new CodeBuddyAdapter();
    const acp = await adapter.checkHealth({ protocol: "acp", command: fake });
    assert.equal(acp.installed, 1);
    assert.equal(acp.supports_acp, 1);
    assert.equal(acp.active_protocol, "acp");
    const headless = await adapter.checkHealth({ command: fake });
    assert.equal(headless.supports_acp, 0);
    assert.equal(headless.active_protocol, "headless_cli");
    const missingCommand = path.join(dir, "missing-codebuddy");
    const missing = await adapter.checkHealth({ protocol: "acp", command: missingCommand });
    assert.notEqual(missing.binary_path, missingCommand);
    if (!missing.installed) {
      assert.equal(missing.supports_acp, 0);
      assert.equal(missing.active_protocol, "headless_cli");
    } else {
      assert.equal(missing.supports_acp, 1);
      assert.equal(missing.active_protocol, "acp");
    }
  });

  it("reads a nested AGY init session id and keeps permission denial after a non-JSON line", async () => {
    const adapter = new AgyAdapter() as unknown as {
      handleStdoutLine: (l: string, t: ReturnType<typeof createTurnTracker>, emit: (e: unknown) => void) => void;
    };
    const tracker = createTurnTracker();
    adapter.handleStdoutLine(
      JSON.stringify({ event: "init", init: { sessionId: "nested-agy-1", cwd: "/tmp/repo" } }),
      tracker,
      () => {},
    );
    assert.equal(tracker.sessionId, "nested-agy-1");

    const dir = makeTempDir("poly-agy-noise-");
    const fake = path.join(dir, "agy-noise");
    fs.writeFileSync(fake, `#!/usr/bin/env node
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
send({ event: "step_update", step_update: { step_type: "tool", tool_name: "read_file", state: "error", tool_info: { error: { message: "permission check failed for read_file: user denied permission" } } } });
process.stdout.write("not json and not an answer\\n");
process.exit(0);
`, { mode: 0o755 });
    const denied = await new AgyAdapter().runTurn({
      prompt: "look",
      cwd: dir,
      mode: "readonly",
      timeoutMs: 4000,
      hookMetricsDir: dir,
      override: { command: fake },
      onEvent: () => {},
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.errorKind, "permission_denied");
    assert.match(denied.errorMessage ?? "", /no follow-up answer/);
  });

  it("asks the approval bridge for mock directives and records allow or reject", async () => {
    const adapter = new MockAdapter();
    const seen: string[] = [];
    const bridge: AdapterTurnApprovalBridge = {
      async requestApproval(req) {
        seen.push(req.title);
        if (req.title === "Write") {
          return { approvalId: "m-2", decision: "reject_once" as const, selectedOptionId: "reject-once", reasonCode: "user_rejected" as const };
        }
        return { approvalId: "m-1", decision: "allow_once" as const, selectedOptionId: "allow-once", reasonCode: "user_approved" as const };
      },
      markDelivery(id: string, status: string) {
        seen.push(`${id}:${status}`);
      },
    };
    const rejected = await adapter.runTurn({
      cwd: "/tmp",
      prompt: '[MOCK:{"approvals":[{"title":"Read","toolName":"Read"},{"title":"Write","toolName":"Write"}],"text":"after"}]',
      mode: "write",
      timeoutMs: 1000,
      hookMetricsDir: "/tmp",
      approvalBridge: bridge,
      onEvent: () => {},
    });
    assert.deepEqual(seen, ["Read", "m-1:sent", "Write", "m-2:sent"]);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.errorKind, "permission_denied");
    assert.match(rejected.outputText, /approved:Read/);
    assert.match(rejected.outputText, /rejected:Write/);

    const allowed = await adapter.runTurn({
      cwd: "/tmp",
      prompt: '[MOCK:{"approvals":[{"title":"Read"}],"text":"done-read"}]',
      mode: "write",
      timeoutMs: 1000,
      hookMetricsDir: "/tmp",
      approvalBridge: bridge,
      onEvent: () => {},
    });
    assert.equal(allowed.ok, true);
    assert.match(allowed.outputText, /approved:Read/);
    assert.match(allowed.outputText, /done-read/);
  });

  it("reads credits only from CodeBuddy terminal snapshots while retaining token usage updates", async () => {
    assert.deepEqual(
      extractCodeBuddyTurnCredits({
        type: "result",
        _meta: {
          "codebuddy.ai/turnUsage": {
            version: 1,
            scope: "turn",
            kind: "snapshot",
            total: { credits: 0, creditStatus: "known" },
          },
        },
      }),
      { credits: 0, scope: "turn", status: "known" },
    );
    assert.deepEqual(
      extractCodeBuddyTurnCredits({
        type: "result",
        _meta: {
          "codebuddy.ai/turnUsage": {
            version: 1,
            scope: "turn",
            kind: "snapshot",
            total: { credits: 1.5, creditStatus: "partial" },
          },
        },
      }),
      { credits: 1.5, scope: "turn", status: "partial" },
    );
    assert.equal(
      extractCodeBuddyTurnCredits({
        type: "result",
        _meta: {
          "codebuddy.ai/turnUsage": {
            version: 1,
            scope: "turn",
            kind: "snapshot",
            total: { credits: 0, creditStatus: "unknown" },
          },
        },
      }),
      null,
    );
    assert.equal(
      extractCodeBuddyTurnCredits({
        type: "result",
        _meta: {
          "codebuddy.ai/turnUsage": {
            version: 2,
            scope: "turn",
            kind: "snapshot",
            total: { credits: 2, creditStatus: "known" },
          },
        },
      }),
      null,
    );

    const dir = makeTempDir("poly-cb-credits-");
    const fakeKnown = path.join(dir, "fake-cb-known.mjs");
    fs.writeFileSync(
      fakeKnown,
      `#!/usr/bin/env node
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "cb-c1", model: "hy4-preview" }));
console.log(JSON.stringify({
  type: "system",
  subtype: "usage_update",
  usage: { input_tokens: 100, output_tokens: 20 },
  _meta: { "codebuddy.ai/turnUsage": { version: 1, scope: "turn", kind: "snapshot", total: { credits: 2.5, creditStatus: "known" } } }
}));
console.log(JSON.stringify({
  type: "result",
  is_error: false,
  session_id: "cb-c1",
  result: "ok",
  _meta: { "codebuddy.ai/turnUsage": { version: 1, scope: "turn", kind: "snapshot", total: { credits: 2.5, creditStatus: "known" } } }
}));
`,
      { mode: 0o755 },
    );
    const knownRes = await new CodeBuddyAdapter().runTurn({
      cwd: dir,
      prompt: "credits",
      mode: "readonly",
      timeoutMs: 5000,
      hookMetricsDir: dir,
      override: { command: fakeKnown },
      onEvent: () => {},
    });
    assert.equal(knownRes.ok, true);
    assert.equal(knownRes.usage.accuracy, "exact");
    assert.equal(knownRes.usage.input_tokens, 100);
    assert.equal(knownRes.usage.output_tokens, 20);
    assert.equal(knownRes.usage.provider_credits, 2.5);
    assert.equal(knownRes.usage.provider_credits_scope, "turn");
    assert.equal(knownRes.usage.provider_credits_status, "known");

    // Resume replay without turnUsage and system usage_update only must leave credits empty.
    const fakeReplay = path.join(dir, "fake-cb-replay.mjs");
    fs.writeFileSync(
      fakeReplay,
      `#!/usr/bin/env node
console.log(JSON.stringify({
  type: "system",
  subtype: "usage_update",
  _meta: { "codebuddy.ai/turnUsage": { version: 1, scope: "turn", kind: "snapshot", total: { credits: 9.9, creditStatus: "known" } } }
}));
console.log(JSON.stringify({
  type: "result",
  is_error: false,
  session_id: "cb-c1",
  result: "replayed"
}));
`,
      { mode: 0o755 },
    );
    const replayRes = await new CodeBuddyAdapter().runTurn({
      cwd: dir,
      prompt: "replay",
      mode: "readonly",
      sessionId: "cb-c1",
      timeoutMs: 5000,
      hookMetricsDir: dir,
      override: { command: fakeReplay },
      onEvent: () => {},
    });
    assert.equal(replayRes.ok, true);
    assert.equal(replayRes.usage.provider_credits ?? null, null);
    assert.equal(replayRes.usage.provider_credits_scope ?? null, null);
    assert.equal(replayRes.usage.provider_credits_status ?? null, null);
  });

  it("extracts Qoder result.total_credits strictly as a session snapshot and ignores assistant usage credits", async () => {
    assert.deepEqual(
      extractQoderResultCredits({ type: "result", total_credits: 0 }),
      { credits: 0, scope: "session", status: "known" },
    );
    assert.equal(
      extractQoderResultCredits({ type: "assistant", message: { usage: { credits: 5 } } }),
      null,
    );
    assert.equal(
      extractQoderResultCredits({ type: "result", total_credits: -1 }),
      null,
    );

    const dir = makeTempDir("poly-qoder-credits-");
    const fakeQoder = path.join(dir, "fake-qoder.mjs");
    fs.writeFileSync(
      fakeQoder,
      `#!/usr/bin/env node
console.log(JSON.stringify({ type: "assistant", message: { usage: { credits: 99 } }, text: "working" }));
console.log(JSON.stringify({ type: "result", session_id: "qd-1", result: "done", total_credits: 4.25 }));
`,
      { mode: 0o755 },
    );
    const resWithCredits = await new QoderAdapter().runTurn({
      cwd: dir,
      prompt: "hello",
      mode: "readonly",
      timeoutMs: 5000,
      hookMetricsDir: dir,
      override: { command: fakeQoder },
      onEvent: () => {},
    });
    assert.equal(resWithCredits.ok, true);
    assert.equal(resWithCredits.finalReply, "done");
    assert.equal(resWithCredits.usage.provider_credits, 4.25);
    assert.equal(resWithCredits.usage.provider_credits_scope, "session");
    assert.equal(resWithCredits.usage.provider_credits_status, "known");

    const fakeQoderNoCredits = path.join(dir, "fake-qoder-none.mjs");
    fs.writeFileSync(
      fakeQoderNoCredits,
      `#!/usr/bin/env node
console.log(JSON.stringify({ type: "assistant", message: { usage: { credits: 99 } }, text: "only assistant" }));
console.log(JSON.stringify({ type: "result", session_id: "qd-2", result: "done" }));
`,
      { mode: 0o755 },
    );
    const resNoCredits = await new QoderAdapter().runTurn({
      cwd: dir,
      prompt: "hello",
      mode: "readonly",
      timeoutMs: 5000,
      hookMetricsDir: dir,
      override: { command: fakeQoderNoCredits },
      onEvent: () => {},
    });
    assert.equal(resNoCredits.ok, true);
    assert.equal(resNoCredits.finalReply, "done");
    assert.equal(resNoCredits.usage.provider_credits ?? null, null);
    assert.equal(resNoCredits.usage.provider_credits_scope ?? null, null);
  });
});
