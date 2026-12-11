import fs from "node:fs";
import path from "node:path";
import type { AdapterRunInput } from "../../src/core/adapters/base.js";
import type { PolySwarmEngine } from "../../src/core/engine.js";
import { runGit } from "../../src/core/worktree.js";
import type { WorkspaceMode } from "../../src/shared/types.js";

export interface CommitCalibrationResult {
  status: "qualified" | "rejected" | "inconclusive" | "unsupported";
  backend: string;
  workspace_mode: WorkspaceMode;
  session: { new: "passed" | "failed" | "not_run"; resumed: "passed" | "failed" | "not_run" };
  reason: string;
  valid_for_ms?: number;
}

interface CommitCalibrationApi {
  calibrateGitCommitCapability(input: {
    swarm_id: string;
    staff_id: string;
    workspace_mode: WorkspaceMode;
  }): Promise<CommitCalibrationResult>;
}

/** A real executable identity for fake adapters; never use a nonexistent `/bin/fake-cli`. */
export function makeTestCliBinary(directory: string): string {
  const target = path.join(directory, "poly-swarm-test-cli");
  fs.writeFileSync(target, `#!/bin/sh
echo 'Poly Swarm test CLI 1.0'
`, { mode: 0o700 });
  fs.chmodSync(target, 0o700);
  return target;
}

export interface CommitCalibrationExecutor {
  sessionId: string;
  readonly observedSessionIds: Array<string | null>;
  execute(input: AdapterRunInput): Promise<string>;
}

/** Perform real Git index and commit writes and emit the corresponding fake CLI tool trace. */
export async function runTestGitAddCommit(
  input: AdapterRunInput,
  relativePath: string,
  commitMessage: string,
  tracePrefix: string,
): Promise<string> {
  if (!relativePath || path.isAbsolute(relativePath) || relativePath.replace(/\\/g, "/").split("/").includes("..")) {
    throw new Error("Test Git commit path must stay relative to the isolated workspace.");
  }
  const addId = `${tracePrefix}-add`;
  const addCommand = `git add -- ${relativePath}`;
  input.onEvent({ kind: "tool_call", title: "command_execution", content: addCommand, meta: { callId: addId } });
  await runGit(input.cwd, ["add", "--", relativePath]);
  input.onEvent({ kind: "tool_result", title: "command_execution", content: "file staged", meta: { callId: addId, exitCode: 0 } });

  const commitId = `${tracePrefix}-commit`;
  const commitCommand = `git commit -m '${commitMessage.replace(/'/g, "")}'`;
  input.onEvent({ kind: "tool_call", title: "command_execution", content: commitCommand, meta: { callId: commitId } });
  const result = await runGit(input.cwd, ["commit", "-m", commitMessage]);
  input.onEvent({
    kind: "tool_result",
    title: "command_execution",
    content: result.stdout.trim() || "Git commit completed.",
    meta: { callId: commitId, exitCode: 0 },
  });
  return (await runGit(input.cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim();
}

/** Test adapter callback for the production calibration flow. It stages and commits only the random probe file. */
export function createCommitCalibrationExecutor(sessionId = "poly-swarm-test-calibration-session"): CommitCalibrationExecutor {
  let turn = 0;
  const observedSessionIds: Array<string | null> = [];
  return {
    sessionId,
    observedSessionIds,
    async execute(input) {
      turn += 1;
      const basename = input.prompt.match(/\bpoly-swarm-capability-[0-9a-f]{24}\.txt\b/)?.[0];
      if (!basename) throw new Error("Calibration prompt did not contain the generated capability probe name.");
      if (turn === 1 && input.sessionId) throw new Error("The calibration's initial turn unexpectedly resumed a session.");
      if (turn === 2 && input.sessionId !== sessionId) throw new Error("The calibration's second turn did not resume the initial test session.");
      if (turn > 2) throw new Error("The calibration fixture unexpectedly ran more than two turns.");
      observedSessionIds.push(input.sessionId ?? null);

      const status = (await runGit(input.cwd, ["--no-optional-locks", "status", "--porcelain=v1", "-uall"])).stdout
        .split(/\r?\n/).filter(Boolean);
      const staged = (await runGit(input.cwd, ["diff", "--cached", "--name-only", "--"])).stdout
        .split(/\r?\n/).filter(Boolean);
      if (status.length !== 1 || status[0] !== `?? ${basename}` || staged.length !== 0) {
        throw new Error("Calibration worktree must contain exactly one untracked, unstaged probe file.");
      }

      const suffix = turn === 1 ? "new" : "resumed";
      const head = await runTestGitAddCommit(input, basename, "Poly Swarm capability calibration", `calibration-${suffix}`);
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head)) throw new Error("Calibration commit did not create a full Git object ID.");
      return "[done] Synthetic Git capability calibration commit created.";
    },
  };
}

/** Runs the same internal calibration endpoint exposed to the tool UI, and rejects incomplete test evidence. */
export async function qualifyTestAuthorCommit(
  engine: PolySwarmEngine,
  input: { swarmId: string; staffId: string; workspaceMode: WorkspaceMode },
): Promise<CommitCalibrationResult> {
  const api = engine as unknown as CommitCalibrationApi;
  const result = await api.calibrateGitCommitCapability({
    swarm_id: input.swarmId,
    staff_id: input.staffId,
    workspace_mode: input.workspaceMode,
  });
  if (result.status !== "qualified" || result.session.new !== "passed" || result.session.resumed !== "passed") {
    throw new Error(`Expected a two-session real-Git calibration to qualify, received ${result.status}.`);
  }
  return result;
}
