import { runGit } from "./worktree.js";

const FULL_COMMIT_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

export const INLINE_PATCH_LIMIT = 24 * 1024;
export const TRIGGER_LIMIT = 28 * 1024;
export const REVIEW_MANIFEST_PREFIX = "宿主核验记录：";
export const singleReviewUsesInlinePatch = (backend: string) => backend === "agy" || backend === "grok";
export const developmentReviewPolicy = {
  source: "fixed_commit_diff", patch_limit_bytes: INLINE_PATCH_LIMIT, trigger_limit_bytes: TRIGGER_LIMIT,
  integration_basis: "base_to_candidate", commands_allowed: false,
} as const;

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
  const git = async (args: string[]) => (await runGit(repo, ["--no-replace-objects", ...args])).stdout;
  const targetType = (await git(["cat-file", "-t", targetOid])).trim();
  if (targetType !== "commit") throw new Error("Formal review target is not a commit object.");

  // A shallow boundary can hide a real parent from rev-list; inspect the stored
  // commit header so a missing parent cannot be presented as an empty-tree review.
  const rawHeader = (await git(["cat-file", "commit", targetOid])).split("\n\n", 1)[0]!;
  const parents = rawHeader.split("\n").filter(line => line.startsWith("parent ")).map(line => line.slice(7));
  if (parents.some(parent => !FULL_COMMIT_OID.test(parent))) throw new Error("Invalid commit parent.");

  let baseOid: string | null;
  let baseLabel: string;
  if (requestedBaseOid) {
    const baseType = (await git(["cat-file", "-t", requestedBaseOid])).trim();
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
  } else if (parents.length) {
    baseOid = parents[0]!.toLowerCase();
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
