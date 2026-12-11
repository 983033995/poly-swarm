import { runGit } from "./worktree.js";

const FULL_COMMIT_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

export interface FixedCommitReviewDiff {
  targetOid: string;
  baseOid: string | null;
  baseLabel: string;
  patch: string;
}

/** Build a review patch only from immutable commit objects and a verified base. */
export async function readFixedCommitReviewDiff(
  repo: string,
  targetOid: string,
  requestedBaseOid?: string | null,
): Promise<FixedCommitReviewDiff> {
  if (!FULL_COMMIT_OID.test(targetOid) || (requestedBaseOid != null && !FULL_COMMIT_OID.test(requestedBaseOid))) {
    throw new Error("Formal review requires full immutable commit IDs.");
  }
  const git = async (args: string[]) => (await runGit(repo, ["--no-replace-objects", ...args])).stdout.trimEnd();
  const targetType = await git(["cat-file", "-t", targetOid]);
  if (targetType !== "commit") throw new Error("Formal review target is not a commit object.");

  const parentLine = (await git(["rev-list", "--parents", "-n", "1", targetOid])).trim().split(/\s+/);
  if (!parentLine[0] || parentLine[0].toLowerCase() !== targetOid.toLowerCase() ||
      parentLine.slice(1).some((parent) => !FULL_COMMIT_OID.test(parent))) {
    throw new Error("Formal review target commit identity or parent list could not be verified.");
  }

  let baseOid: string | null;
  let baseLabel: string;
  if (requestedBaseOid) {
    const baseType = await git(["cat-file", "-t", requestedBaseOid]);
    if (baseType !== "commit") throw new Error("Formal review base is not a commit object.");
    try {
      await git(["merge-base", "--is-ancestor", requestedBaseOid, targetOid]);
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && (err.code === 1 || err.code === "1")) {
        throw new Error("Formal review base is not an ancestor of the target commit.");
      }
      throw err;
    }
    baseOid = requestedBaseOid.toLowerCase();
    baseLabel = baseOid;
  } else if (parentLine.length > 1) {
    baseOid = parentLine[1]!.toLowerCase();
    baseLabel = baseOid;
  } else {
    baseOid = null;
    baseLabel = "the empty tree (root commit)";
  }

  const diffArgs = [
    "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--ignore-submodules=none",
    "--submodule=short", "--binary",
  ];
  const patch = baseOid
    ? await git(["diff", ...diffArgs, baseOid, targetOid, "--"])
    : await git(["diff-tree", "--root", "--no-commit-id", "-r", ...diffArgs, targetOid, "--"]);
  return { targetOid: targetOid.toLowerCase(), baseOid, baseLabel, patch };
}
