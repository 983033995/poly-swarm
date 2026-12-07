import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const FULL_SHA = /^[a-f0-9]{40,64}$/i;
const RUN_ID = /^[A-Za-z0-9_-]{1,80}$/;

interface GitResult {
  stdout: string;
  stderr: string;
}

async function git(cwd: string, args: string[], allowExitCodes: number[] = []): Promise<GitResult & { code: number }> {
  try {
    const result = await execFileAsync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return { stdout: result.stdout, stderr: result.stderr, code: 0 };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { code?: number | string; stdout?: string; stderr?: string };
    const code = typeof failure.code === "number" ? failure.code : -1;
    if (allowExitCodes.includes(code)) {
      return { stdout: failure.stdout ?? "", stderr: failure.stderr ?? "", code };
    }
    throw new Error((failure.stderr || failure.message || "Git command failed").trim());
  }
}

function fullSha(value: string, label: string): string {
  const normalized = value.trim().toLowerCase();
  if (!FULL_SHA.test(normalized)) throw new Error(`${label} must be a full commit SHA.`);
  return normalized;
}

async function currentBranch(repo: string): Promise<string> {
  const result = await git(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"], [1]);
  const branch = result.stdout.trim();
  if (result.code !== 0 || !branch || branch.startsWith("-")) {
    throw new Error("Development workspaces must have a named Git branch.");
  }
  return branch;
}

async function commitSha(repo: string, revision: string): Promise<string> {
  let result: GitResult & { code: number };
  try {
    result = await git(repo, ["rev-parse", "--verify", `${revision}^{commit}`]);
  } catch (error) {
    throw new Error(`Could not resolve Git commit: ${error instanceof Error ? error.message : String(error)}`);
  }
  return fullSha(result.stdout, "Resolved revision");
}

async function assertAncestor(repo: string, base: string, head: string, label: string): Promise<void> {
  const result = await git(repo, ["merge-base", "--is-ancestor", base, head], [1]);
  if (result.code !== 0) throw new Error(`${label} is not descended from the reviewed base.`);
}

function validateScopes(paths: readonly string[]): string[] {
  if (!paths.length || paths.length > 40) throw new Error("A development task needs 1–40 declared write paths.");
  return paths.map((raw) => {
    if (typeof raw !== "string" || !raw || raw.includes("\0") || raw.includes("\\") ||
        raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.startsWith("-")) {
      throw new Error("Write scopes must be relative repository paths.");
    }
    const isDirectory = raw.endsWith("/");
    const body = isDirectory ? raw.slice(0, -1) : raw;
    const parts = body.split("/");
    if (!body || parts.some((part) => !part || part === "." || part === ".." || part === ".git")) {
      throw new Error("Write scopes cannot contain empty, dot, parent, or Git metadata path segments.");
    }
    return isDirectory ? `${body}/` : body;
  });
}

function pathAllowed(file: string, scopes: readonly string[]): boolean {
  return scopes.some((scope) => scope.endsWith("/")
    ? file.startsWith(scope)
    : file === scope);
}

function assertChangesInScope(changed: readonly string[], scopes: readonly string[]): void {
  const outside = changed.filter((file) => !pathAllowed(file, scopes));
  if (outside.length) throw new Error(`Git change exceeds the declared write scope: ${outside.slice(0, 8).join(", ")}`);
}

async function changedPaths(repo: string, from: string, to: string): Promise<string[]> {
  const result = await git(repo, ["diff", "--name-status", "-z", "--find-renames", from, to, "--"]);
  const fields = result.stdout.split("\0").filter((field, index, all) => !(field === "" && index === all.length - 1));
  const changed: string[] = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++]!;
    if (/^R\d+$/.test(status) || /^C\d+$/.test(status)) {
      const oldPath = fields[i++];
      const newPath = fields[i++];
      if (!oldPath || !newPath) throw new Error("Git returned an incomplete rename record.");
      changed.push(oldPath, newPath);
    } else {
      const file = fields[i++];
      if (!file) throw new Error("Git returned an incomplete file record.");
      changed.push(file);
    }
  }
  return [...new Set(changed)].sort();
}

async function assertClean(repo: string, label: string): Promise<void> {
  const result = await git(repo, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall"]);
  if (result.stdout) throw new Error(`${label} must be clean, including untracked files.`);
}

export async function resolveDevelopmentBase(repo: string): Promise<{ branch: string; sha: string }> {
  const root = (await git(repo, ["rev-parse", "--show-toplevel"])).stdout.trim();
  if (fs.realpathSync(repo) !== fs.realpathSync(root)) {
    throw new Error("Development base must be the repository root.");
  }
  return {
    branch: await currentBranch(root),
    sha: await commitSha(root, "HEAD"),
  };
}

export async function readDevelopmentSubmission(
  workspace: string,
  expectedBranch: string,
  expectedBase: string,
  declaredPaths: string[],
): Promise<{ sha: string; tree: string; changed: string[] }> {
  const branch = await currentBranch(workspace);
  if (branch !== expectedBranch) throw new Error(`Submission branch changed: expected '${expectedBranch}', got '${branch}'.`);
  await assertClean(workspace, "The execution workspace");
  const base = await commitSha(workspace, fullSha(expectedBase, "Reviewed base"));
  const head = await commitSha(workspace, "HEAD");
  await assertAncestor(workspace, base, head, "Submission");
  const changed = await changedPaths(workspace, base, head);
  if (!changed.length) throw new Error("Development submission must include at least one changed path.");
  assertChangesInScope(changed, validateScopes(declaredPaths));
  const tree = fullSha((await git(workspace, ["rev-parse", "--verify", `${head}^{tree}`])).stdout, "Submission tree");
  return { sha: head, tree, changed };
}

export async function prepareDevelopmentAuthor(
  workspace: string,
  expectedBranch: string,
  initialSha: string,
  candidateSha: string,
): Promise<void> {
  const branch = await currentBranch(workspace);
  if (branch !== expectedBranch) throw new Error(`Execution workspace branch changed: expected '${expectedBranch}'.`);
  await assertClean(workspace, "The execution workspace");
  const initial = await commitSha(workspace, fullSha(initialSha, "Expected initial SHA"));
  const candidate = await commitSha(workspace, fullSha(candidateSha, "Dependency candidate SHA"));
  const head = await commitSha(workspace, "HEAD");
  await assertAncestor(workspace, initial, candidate, "Dependency candidate");
  // A crash can happen after the fast-forward succeeds but before the caller
  // records the dependency handoff. Accept that exact postcondition on retry.
  if (head === candidate) return;
  if (head !== initial) throw new Error("Execution workspace no longer has its expected initial SHA.");

  // The assigned worktree is exclusively owned by this task. Git's ff-only
  // operation refuses divergence and preserves the isolated branch semantics.
  await git(workspace, ["merge", "--ff-only", candidate]);
  const after = await commitSha(workspace, "HEAD");
  if (after !== candidate) throw new Error("Execution worktree did not advance to the exact dependency candidate.");
}

export function developmentCandidateRef(runId: string): string {
  if (!RUN_ID.test(runId)) throw new Error("Invalid development run ID.");
  return `refs/poly-swarm/development-runs/${runId}/candidate`;
}

async function readDevelopmentCandidateRef(repo: string, ref: string): Promise<string | null> {
  const refs = await git(repo, ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/poly-swarm/development-runs"]);
  return refs.stdout.split(/\r?\n/).flatMap((line) => {
    const [name, sha] = line.split("\0");
    return name === ref && sha ? [fullSha(sha, "Existing candidate ref")] : [];
  })[0] ?? null;
}

export async function integrateDevelopmentCommit(
  repo: string,
  candidateSha: string,
  sourceSha: string,
  reviewedBaseSha: string,
  declaredPaths: string[],
  runId: string,
): Promise<{ sha: string; ref: string; changed: string[] }> {
  const base = await commitSha(repo, fullSha(reviewedBaseSha, "Reviewed base"));
  const candidate = await commitSha(repo, fullSha(candidateSha, "Integration candidate"));
  const source = await commitSha(repo, fullSha(sourceSha, "Execution submission"));
  const scopes = validateScopes(declaredPaths);
  await assertAncestor(repo, base, candidate, "Integration candidate");
  await assertAncestor(repo, base, source, "Execution submission");
  assertChangesInScope(await changedPaths(repo, base, source), scopes);

  const ref = developmentCandidateRef(runId);
  const actualRef = await readDevelopmentCandidateRef(repo, ref);
  let integrated: string;
  let integratedPaths: string[];
  const sourceContainsCandidate = await git(repo, ["merge-base", "--is-ancestor", candidate, source], [1]);
  if (actualRef && actualRef !== candidate) {
    // Recover only the two exact post-CAS states. The fast-forward case is
    // uniquely identified by the submitted source itself. A parallel merge
    // must have the exact ordered parents and the tree Git recomputes now.
    if (sourceContainsCandidate.code === 0 && actualRef === source) {
      integratedPaths = await changedPaths(repo, candidate, source);
      assertChangesInScope(integratedPaths, scopes);
      if (await readDevelopmentCandidateRef(repo, ref) !== actualRef) {
        throw new Error("The run-owned integration ref moved during recovery; reload the current candidate before integrating.");
      }
      return { sha: source, ref, changed: integratedPaths };
    }
    if (sourceContainsCandidate.code !== 0) {
      const priorMerge = await git(repo, ["merge-tree", "--write-tree", candidate, source], [1]);
      if (priorMerge.code === 0) {
        const expectedTree = fullSha(priorMerge.stdout.split(/\r?\n/, 1)[0]?.trim() ?? "", "Integration tree");
        const parentRecord = (await git(repo, ["rev-list", "--parents", "-n", "1", actualRef])).stdout.trim().split(/\s+/);
        const parents = parentRecord.slice(1).map((sha) => fullSha(sha, "Integration parent"));
        const actualTree = fullSha((await git(repo, ["rev-parse", "--verify", `${actualRef}^{tree}`])).stdout, "Integrated tree");
        if (parentRecord[0] === actualRef && parents.length === 2 &&
            parents[0] === candidate && parents[1] === source && actualTree === expectedTree) {
          integratedPaths = await changedPaths(repo, candidate, expectedTree);
          assertChangesInScope(integratedPaths, scopes);
          if (await readDevelopmentCandidateRef(repo, ref) !== actualRef) {
            throw new Error("The run-owned integration ref moved during recovery; reload the current candidate before integrating.");
          }
          return { sha: actualRef, ref, changed: integratedPaths };
        }
      }
    }
    throw new Error("The run-owned integration ref moved; reload the current candidate before integrating.");
  }

  if (sourceContainsCandidate.code === 0) {
    // A dependency author began from this exact integration candidate. Its
    // reviewed submission is already the correct fast-forward integration.
    integrated = source;
    integratedPaths = await changedPaths(repo, candidate, integrated);
    assertChangesInScope(integratedPaths, scopes);
  } else {
    const merge = await git(repo, ["merge-tree", "--write-tree", candidate, source], [1]);
    if (merge.code !== 0) throw new Error("Integration conflict: resolve it in a fresh reviewed task; no ref was updated.");
    const tree = merge.stdout.split(/\r?\n/, 1)[0]?.trim();
    const treeSha = fullSha(tree ?? "", "Integration tree");
    integratedPaths = await changedPaths(repo, candidate, treeSha);
    assertChangesInScope(integratedPaths, scopes);
    const commit = await git(repo, ["commit-tree", treeSha, "-p", candidate, "-p", source, "-m",
      `poly-swarm: integrate ${runId} ${source.slice(0, 12)}`]);
    integrated = fullSha(commit.stdout, "Integrated candidate");
  }

  // A run-owned namespaced ref makes the object durable without touching main
  // or any developer branch. update-ref's old-OID check is an atomic CAS.
  if (actualRef) {
    await git(repo, ["update-ref", ref, integrated, actualRef]);
  } else {
    await git(repo, ["update-ref", ref, integrated, "0".repeat(integrated.length)]);
  }
  return { sha: integrated, ref, changed: integratedPaths };
}

export async function confirmDevelopmentCandidate(
  repo: string,
  targetBranch: string,
  expectedTargetSha: string,
  candidateSha: string,
  runId: string,
  confirmation?: { resume: boolean; beforeMerge: () => void },
): Promise<{ sha: string; targetRef: string; integrationRef: string }> {
  if (!/^refs\/heads\/[A-Za-z0-9._/-]+$/.test(`refs/heads/${targetBranch}`) ||
      targetBranch.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Invalid target branch.");
  }
  const expected = await commitSha(repo, fullSha(expectedTargetSha, "Expected target SHA"));
  const candidate = await commitSha(repo, fullSha(candidateSha, "Confirmed candidate SHA"));
  const integrationRef = developmentCandidateRef(runId);
  const registered = await readDevelopmentCandidateRef(repo, integrationRef);
  if (registered !== candidate) throw new Error("The run-owned integration candidate changed; confirm the latest reviewed SHA.");
  await assertAncestor(repo, expected, candidate, "Confirmed candidate");
  const firstParentHistory = (await git(repo, ["rev-list", "--first-parent", candidate])).stdout.split(/\r?\n/);
  if (!firstParentHistory.includes(expected)) {
    throw new Error("Candidate's integration lineage does not include the exact reviewed target SHA.");
  }

  const branch = await currentBranch(repo);
  if (branch !== targetBranch) {
    throw new Error(`Target branch '${targetBranch}' must be checked out for a guarded fast-forward (current: '${branch}').`);
  }
  await assertClean(repo, "The target worktree");
  const targetRef = `refs/heads/${targetBranch}`;
  const current = await commitSha(repo, targetRef);
  if (current === candidate && confirmation?.resume && await commitSha(repo, "HEAD") === candidate &&
      await readDevelopmentCandidateRef(repo, integrationRef) === candidate) {
    return { sha: candidate, targetRef, integrationRef };
  }
  if (current !== expected || await commitSha(repo, "HEAD") !== expected ||
      await readDevelopmentCandidateRef(repo, integrationRef) !== candidate) {
    throw new Error("Target branch or candidate moved after preview; create and review a new integration candidate.");
  }
  confirmation?.beforeMerge();
  // Let Git update the checked-out target worktree and ref together. Fast-forward
  // refuses divergence; the postcondition refuses a concurrent target move,
  // even when another commit happens to contain the reviewed candidate.
  await git(repo, ["merge", "--ff-only", "--no-edit", candidate]);
  const after = await commitSha(repo, "HEAD");
  if (after !== candidate || await currentBranch(repo) !== targetBranch ||
      await commitSha(repo, targetRef) !== candidate || await readDevelopmentCandidateRef(repo, integrationRef) !== candidate) {
    throw new Error("Target or integration ref changed during the confirmed merge; check the target and rebuild integration.");
  }
  return { sha: candidate, targetRef, integrationRef };
}
