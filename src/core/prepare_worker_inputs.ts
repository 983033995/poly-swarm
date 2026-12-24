import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { checkRequiredFiles, resolveLookups, type WorkerInputs } from "./worker_inputs.js";
const exec = promisify(execFile);

/** Used both when previewing and just before launch. Grants are validated without reading the granted files. */
export async function prepareWorkerInputs(repo: string, isolated: boolean, inputs?: WorkerInputs, workspaceLookupsHandled = false) {
  if (inputs?.workspace_lookups?.length) {
    if (isolated) throw new Error("Workspace symbol lookup is unavailable for an isolated checkout.");
    if (!workspaceLookupsHandled) throw new Error("Workspace symbol lookup must be resolved by the assigned-workspace dispatch path.");
  }
  checkRequiredFiles(repo, isolated, inputs?.required_files);
  for (const grant of inputs?.on_request ?? []) {
    if ("source" in grant) continue;
    const tree = grant.commit + ":" + (grant.directory === "." ? "" : grant.directory);
    const typeOf = async (value:string) => (await exec("git", ["--no-replace-objects","cat-file","-t",value], {
      cwd:repo, timeout:5000, maxBuffer:4096, env:{...process.env,GIT_NO_LAZY_FETCH:"1",GIT_TERMINAL_PROMPT:"0"},
    })).stdout.trim();
    try {
      if (await typeOf(grant.commit) === "commit" && await typeOf(tree) === "tree") continue;
    } catch { /* Give the same actionable preflight result for an absent commit or directory. */ }
    throw new Error("Material grant " + grant.id + " requires an existing commit and directory in the assigned repository.");
  }
  try { return await resolveLookups(repo, inputs?.lookups); }
  catch { throw new Error("Host Git evidence could not be prepared. Check the commit/directory and narrow the lookup; no worker was launched for this step."); }
}


/** Private instructions: the assignee must know which operation and target must be evidenced. */
export function requiredOperationPrompt(inputs?: WorkerInputs) {
  if (!inputs?.requires?.length) return "";
  const write = inputs.requires.includes("workspace_write")
    ? " workspace_write requires a successful native file-edit event. Shell or CLI success alone cannot prove a write." +
      " If the assignment only permits CLI changes or no native edit is needed, report [blocked] before making changes. Never create a dummy edit or repeat a write for proof."
    : "";
  const commit = inputs.requires.includes("git_commit")
    ? " In your assigned checkout use TWO standalone tool calls, in order: (1) git add -- <intended paths> (2) git commit -m <message>." +
      " Each call must contain ONLY that command. Never append git status or any other command with &&, ;, pipes or newlines. Run checks in separate calls." +
      " Leave the checkout clean. If either step is denied, keep the draft and report [blocked] with the failed step."
    : "";
  return "\nPersonal execution required in this turn: " + JSON.stringify({operations:inputs.requires, targets:inputs.operation_scope ?? {}}) +
    ". Use permitted tools on the specified targets." + write + commit + " For scoped Git or literal searches, perform independently observable read commands (e.g. a separate git show of the pinned commit or rg -F -e <literal> -- <path>). A host lookup, reading a known file, or reporting that you searched does not prove you ran the search. If evidence is unavailable, report [blocked].";
}
