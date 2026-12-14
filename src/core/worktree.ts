import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { WorkspaceDiffResult, WorkspaceMode } from "../shared/types.js";

const execFileAsync = promisify(execFile);

const EMPTY_MERGE_LOCK_MAX_AGE_MS = 60_000;
const MERGE_LOCK_OWNER_FILE = /^owner-[a-f0-9-]{36}\.json$/;

function removeEmptyMergeLock(dir: string): void {
  try {
    fs.rmdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw err;
  }
}

function releaseMergeLock(dir: string, ownerFile: string): void {
  try {
    fs.unlinkSync(path.join(dir, ownerFile));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  // A competing process may already have published a new, non-empty lock.
  removeEmptyMergeLock(dir);
}

function canAcquireMergeLock(dir: string, hostname: string): boolean {
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory()) return false;
    const entries = fs.readdirSync(dir);
    if (entries.length === 0) {
      if (Date.now() - stat.mtimeMs < EMPTY_MERGE_LOCK_MAX_AGE_MS) return false;
      removeEmptyMergeLock(dir);
      return true;
    }
    const ownerFile = entries[0]!;
    if (entries.length !== 1 || !MERGE_LOCK_OWNER_FILE.test(ownerFile)) return false;
    const ownerPath = path.join(dir, ownerFile);
    if (!fs.lstatSync(ownerPath).isFile()) return false;
    const owner = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
    // Age alone cannot prove a live merge has stopped. PIDs are only meaningful
    // within this machine; do not evict an owner on a different machine.
    if (owner?.hostname !== hostname || !Number.isSafeInteger(owner?.pid) || owner.pid <= 0 ||
        !Number.isFinite(owner.createdAt)) return false;
    try {
      process.kill(owner.pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") {
        // The owner could have started Git between reading the directory and
        // observing its exit. Keep the marker and owner together for recovery.
        const latest = fs.readdirSync(dir);
        if (latest.length !== 1 || latest[0] !== ownerFile) return false;
        releaseMergeLock(dir, ownerFile);
        return true;
      }
      if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
    }
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    if (err instanceof SyntaxError) return false;
    throw err;
  }
}

function tryAcquireMergeLock(commonDir: string): { markGitMutation: () => void; release: () => void } | null {
  const dir = path.join(commonDir, "poly-swarm-merge.lock");
  const hostname = os.hostname();
  if (!canAcquireMergeLock(dir, hostname)) return null;

  const id = crypto.randomUUID();
  const staging = `${dir}.${id}`;
  const ownerFile = `owner-${id}.json`;
  fs.mkdirSync(staging, { mode: 0o700 });
  let published = false;
  try {
    fs.writeFileSync(path.join(staging, ownerFile), JSON.stringify({
      pid: process.pid, hostname, createdAt: Date.now(),
    }), { flag: "wx", mode: 0o600 });
    try {
      // Publish the populated directory atomically. A plain mkdir of `dir`
      // leaves an empty acquisition window that a late stale-lock reaper can
      // remove. Neither rename nor rmdir can displace a populated live lock.
      fs.renameSync(staging, dir);
      published = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOTEMPTY") return null;
      throw err;
    }
    // Git may outlive a crashed server. An extra marker makes automatic
    // recovery fail closed until an operator verifies that Git has stopped.
    const mutationMarker = path.join(dir, `${ownerFile}.in-progress`);
    let gitMutationStarted = false;
    return {
      markGitMutation: () => {
        if (gitMutationStarted) return;
        fs.writeFileSync(mutationMarker, "", { flag: "wx", mode: 0o600 });
        gitMutationStarted = true;
      },
      release: () => {
        if (gitMutationStarted) fs.unlinkSync(mutationMarker);
        releaseMergeLock(dir, ownerFile);
      },
    };
  } finally {
    if (!published) {
      fs.rmSync(path.join(staging, ownerFile), { force: true });
      removeEmptyMergeLock(staging);
    }
  }
}

export interface ExecGitResult {
  stdout: string;
  stderr: string;
}

export function scopedGitEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|QUARANTINE_PATH|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CONFIG_PARAMETERS)$/i.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, overrides);
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
  env.GIT_CONFIG_SYSTEM = process.platform === "win32" ? "NUL" : "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

export async function runGit(cwd: string, args: string[]): Promise<ExecGitResult> {
  const { stdout, stderr } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout, stderr };
}

export type SnapshotEntryState = "hashed" | "deleted" | "unreadable";

export interface FileSnapshotEntry {
  xy: string;
  sha256: string | null;
  state?: SnapshotEntryState;
  unreadableReason?: string;
  content?: Buffer;
}

export interface RollbackReport {
  reverted: string[];
  unreverted: string[];
  skippedReason?: "head_changed" | "shared_strict_readonly_audit" | null;
  observedChanges?: string[];
  unverifiablePaths?: string[];
  beforeHeadSha?: string | null;
  afterHeadSha?: string | null;
}

export class WorkspaceSnapshot extends Map<string, FileSnapshotEntry> {
  headSha: string | null = null;
  branch: string | null = null;
  isGitRepo = false;
  branchVerified = false;
  unreadablePaths: string[] = [];
}

export interface PreparedWorkspace {
  workspacePath: string;
  worktreeBranch: string | null;
}

export interface MergeResult {
  ok: boolean;
  merged_commit?: string;
  conflicts: string[];
  message: string;
  source_oid?: string;
  target_before_oid?: string;
  merge_oid?: string;
  parent1_oid?: string;
  parent2_oid?: string;
  already_ancestor?: boolean;
}

/**
 * Replayed merge inputs. Every receipt is a single no-ff merge commit; replaying
 * each `parent1..merge` range separately keeps other authors' concurrent
 * commits on the target branch out of this worker's diff.
 */
export interface MergeReceiptInput {
  merge_oid: string;
  parent1_oid: string;
  source_oid?: string;
}

export interface ReplayDiffResult extends WorkspaceDiffResult {
  mode?: "live" | "replayed" | "dual";
  merged_count?: number;
  merged_stat?: string;
  merged_files?: string[];
  merged_patch_preview?: string;
  merged_truncated?: boolean;
  merged_errors?: string[];
}

export interface WorktreeCloseInspection {
  workspace_path: string;
  inside_poly_swarm: boolean;
  is_git_repo: boolean;
  common_dir_matches_repo: boolean;
  branch: string | null;
  head_oid: string | null;
  dirty: boolean;
  dirty_files: string[];
  ahead_of_target: number;
  target_ref_resolved: boolean;
  ignored_files: string[];
  ignored_rebuildable: string[];
  unknown_ignored: string[];
  expected_branch_matches: boolean | null;
  problems: string[];
}

export interface SafeGcResult {
  status: "none" | "clean" | "pending_manual";
  reason?: string;
  unknownIgnored?: string[];
  dirtyFiles?: string[];
  unmergedCommits?: number;
}

export interface SafeGcParams {
  repoRoot: string;
  workspacePath: string;
  mode: WorkspaceMode;
  expectedBranch?: string | null;
  expectedHeadOid?: string | null;
  targetRef?: string | null;
  allowUnmergedDisposed?: boolean;
  /** Recheck the live checkout after all asynchronous preflight. */
  beforeDelete?: () => void | Promise<void>;
  /** Fence the separate ref transaction, including retries without a checkout. */
  beforeRefDelete?: () => void;
}

export interface ReopenWorktreeParams {
  repoRoot: string;
  swarmId: string;
  workerName: string;
  mode: WorkspaceMode;
  worktreeBranch?: string | null;
  baseBranch?: string | null;
}

/** Ignored paths that are safe to delete because they can be rebuilt locally. */
const REBUILDABLE_IGNORED_NAMES = new Set([
  "node_modules",
  "dist",
  "dist-tests",
  ".turbo",
  ".next",
  ".cache",
  "coverage",
  ".vite",
  ".parcel-cache",
]);

export function isRebuildableIgnoredPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return false;
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  const last = segments[segments.length - 1]!;
  if (REBUILDABLE_IGNORED_NAMES.has(last)) return true;
  if (/\.tsbuildinfo$/.test(last)) return true;
  return REBUILDABLE_IGNORED_NAMES.has(normalized);
}

/**
 * Return the outermost whitelisted build-artifact root that contains `relPath`
 * (e.g. `dist/.env.local` -> `dist`), or null when nothing in the path is on
 * the rebuildable whitelist.
 */
export function rebuildableRootOfPath(relPath: string): string | null {
  const parts = relPath.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean);
  if (parts.length === 0) return null;
  for (let i = 0; i < parts.length; i++) {
    if (REBUILDABLE_IGNORED_NAMES.has(parts[i]!)) return parts.slice(0, i + 1).join("/");
  }
  return /\.tsbuildinfo$/.test(parts[parts.length - 1]!) ? parts.join("/") : null;
}

/**
 * Never delete credentials that happen to live inside a "build" directory.
 */
const ALWAYS_SENSITIVE_ENTRY_RE =
  /(^|\.)env(\.|$)|id_(rsa|dsa|ecdsa|ed25519)|\.(key|pem|p12|pfx|crt|cer|csr|der|kdbx|keystore|jks)$/i;

const SECRET_OR_CREDENTIAL_WORD_RE = /secret|credential/i;

function isAlwaysSensitiveEntryName(name: string): boolean {
  const lower = name.toLowerCase();
  // Reject any basename that carries a ".env" segment: local.env, prod.env,
  // local.env-prod, dev.env.bak, .env.local, ...
  if (lower.includes(".env")) return true;
  return ALWAYS_SENSITIVE_ENTRY_RE.test(name);
}

const CREDENTIAL_FILE_NAMES = /^(\.npmrc|\.yarnrc(\.yml)?|\.netrc|\.pypirc|\.git-credentials)$/i;

/** Extensions that are unambiguously emitted build/cache output. */
const SAFE_BUILD_EXTENSIONS = new Set([
  "js",
  "mjs",
  "cjs",
  "jsx",
  "ts",
  "tsx",
  "css",
  "map",
  "json",
  "html",
  "htm",
  "xml",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "ico",
  "bmp",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "wasm",
  "webmanifest",
  "br",
  "gz",
  "zip",
  "node",
]);

/** Hidden bookkeeping that package managers legitimately keep in node_modules. */
const NODE_MODULES_ALLOWED_HIDDEN = new Set([
  ".pnpm",
  ".bin",
  ".cache",
  ".vite",
  ".turbo",
  ".package-lock.json",
  ".modules.yaml",
  ".yarn-integrity",
  ".pnpm-workspace-state-v1.json",
]);

const NODE_MODULES_PACKAGE_DOTFILE_RE =
  /^(\.npmignore|\.gitignore|\.gitkeep|\.eslintignore|\.prettierignore|\.editorconfig|\.nycrc|\.jshintrc|\.DS_Store|\.(eslintrc|prettierrc|babelrc)(\.[a-z0-9]+)?)$/i;

const NODE_MODULES_CODE_ASSET_RE = /\.(?:[cm]?[jt]s|d\.[cm]?ts|jsx|tsx|map)$/i;

/**
 * Whether an ignored file may be deleted as rebuildable output. This is a
 * strict allowlist: `dist/notes.txt`, `.npmrc`, `.env*`, keys and anything
 * outside a reviewed build-artifact tree are rejected.
 */
export function isSafeRebuildableFilePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return false;
  const root = rebuildableRootOfPath(normalized);
  if (!root) return false;
  const segments = normalized.split("/").filter(Boolean);
  const base = segments[segments.length - 1]!;
  if (isAlwaysSensitiveEntryName(base) || CREDENTIAL_FILE_NAMES.test(base)) return false;

  const rootSegments = root.split("/").filter(Boolean).length;
  const rootName = segments[rootSegments - 1]!;
  if (rootName === "node_modules") {
    for (let i = rootSegments; i < segments.length; i++) {
      const segment = segments[i]!;
      if (segment.startsWith(".")) {
        const allowed =
          NODE_MODULES_ALLOWED_HIDDEN.has(segment) ||
          (i > rootSegments && NODE_MODULES_PACKAGE_DOTFILE_RE.test(segment));
        if (!allowed) return false;
      }
    }
    if (SECRET_OR_CREDENTIAL_WORD_RE.test(base)) {
      return segments.length > rootSegments + 1 && NODE_MODULES_CODE_ASSET_RE.test(base);
    }
    return true;
  }

  if (SECRET_OR_CREDENTIAL_WORD_RE.test(base)) return false;

  for (const segment of segments) {
    if (segment.startsWith(".") && !REBUILDABLE_IGNORED_NAMES.has(segment)) return false;
  }
  if (/\.tsbuildinfo$/i.test(base)) return true;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  return SAFE_BUILD_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

function isPathInside(parent: string, child: string): boolean {
  const resolvedParent = path.resolve(parent);
  const resolvedChild = path.resolve(child);
  return resolvedChild === resolvedParent || resolvedChild.startsWith(resolvedParent + path.sep);
}

/**
 * Verify that every directory between the workspace root and an ignored file
 * is a real directory inside the workspace, so a symlinked `dist/` (including
 * a TOCTOU swap after `git ls-files`) can never redirect a deletion.
 */
export function assertIgnoredFileOnDisk(
  workspacePath: string,
  realWorkspace: string,
  relPath: string,
): { ok: boolean; reason?: string } {
  const normalized = relPath.replace(/\\/g, "/");
  const absPath = path.resolve(workspacePath, normalized);
  if (!isPathInside(workspacePath, absPath) || absPath === path.resolve(workspacePath)) {
    return { ok: false, reason: `ignored path escapes the workspace: ${relPath}` };
  }
  // Validate the workspace root itself every time: a top-level ignored file
  // (parent ".") would otherwise skip the ancestor walk entirely.
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(workspacePath);
  } catch {
    return { ok: false, reason: `workspace root disappeared: ${workspacePath}` };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { ok: false, reason: `workspace root is not a real directory: ${workspacePath}` };
  }
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(workspacePath);
  } catch {
    return { ok: false, reason: `cannot resolve workspace root: ${workspacePath}` };
  }
  if (rootReal !== realWorkspace) {
    return { ok: false, reason: `workspace root drifted to: ${rootReal}` };
  }
  const dirRel = path.posix.dirname(normalized);
  const segments = dirRel === "." ? [] : dirRel.split("/").filter(Boolean);
  let walked = path.resolve(workspacePath);
  for (let i = 0; i < segments.length; i++) {
    walked = path.join(walked, segments[i]!);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(walked);
    } catch {
      return { ok: false, reason: `missing ancestor directory: ${walked}` };
    }
    if (stat.isSymbolicLink()) {
      return { ok: false, reason: `symbolic link ancestor: ${walked}` };
    }
    if (!stat.isDirectory()) {
      return { ok: false, reason: `non-directory ancestor: ${walked}` };
    }
    let real: string;
    try {
      real = fs.realpathSync(walked);
    } catch {
      return { ok: false, reason: `cannot resolve ancestor: ${walked}` };
    }
    const expected = path.resolve(realWorkspace, ...segments.slice(0, i + 1));
    if (real !== expected) {
      return { ok: false, reason: `ancestor escapes the workspace: ${walked}` };
    }
  }
  return { ok: true };
}

/** Truncate a diff preview on a UTF-8 boundary, measured in bytes. */
const MAX_PATCH_BYTES = 64 * 1024;
const TRUNCATION_MARKER = "\n\n... [diff truncated at 64 KiB] ...";

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  const buf = Buffer.from(text, "utf8");
  let end = Math.min(maxBytes, buf.length);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

/**
 * Truncate a preview so the *entire* output, including the truncation marker,
 * fits within `maxBytes` UTF-8 bytes.
 */
function limitPreview(text: string, maxBytes = MAX_PATCH_BYTES): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, "utf8");
  const budget = Math.max(0, maxBytes - markerBytes);
  return { text: truncateUtf8(text, budget).text + TRUNCATION_MARKER, truncated: true };
}

interface ParsedPorcelain {
  dirtyFiles: string[];
  ignored: string[];
}

function parsePorcelainStatus(stdout: string): ParsedPorcelain {
  const entries = stdout.split("\0");
  const dirty = new Set<string>();
  const ignored = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const relPath = entry.slice(3);
    if (xy === "!!") {
      ignored.add(relPath.replace(/\/+$/, ""));
      continue;
    }
    dirty.add(relPath);
    if (/[RC]/.test(xy) && entries[i + 1]) i += 1;
  }
  return { dirtyFiles: [...dirty], ignored: [...ignored] };
}

const MAX_SNAP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SNAP_TOTAL_BYTES = 16 * 1024 * 1024;

function dirtyPaths(status: string): string[] {
  const entries = status.split("\0");
  const files = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    files.add(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2)) && entries[i + 1]) files.add(entries[++i]!);
  }
  return [...files];
}

function isExpectedDeletedWorktreeStatus(xy: string): boolean {
  return xy[1] === "D" || xy === "D " || xy === "DU";
}

function readSnapshotFile(
  absPath: string,
  xy: string,
  remainingBudget: number,
): {
  state: SnapshotEntryState;
  sha256: string | null;
  unreadableReason?: string;
  content?: Buffer;
  bytesUsed: number;
} {
  try {
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink()) {
      return {
        state: "unreadable",
        sha256: null,
        unreadableReason: "symlink_unverified",
        bytesUsed: 0,
      };
    }
    if (!stat.isFile()) {
      return {
        state: "unreadable",
        sha256: null,
        unreadableReason: stat.isDirectory() ? "directory_entry" : "non_regular_file",
        bytesUsed: 0,
      };
    }
    const buf = fs.readFileSync(absPath);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    if (buf.length <= MAX_SNAP_FILE_BYTES && buf.length <= remainingBudget) {
      return { state: "hashed", sha256, content: buf, bytesUsed: buf.length };
    }
    return { state: "hashed", sha256, bytesUsed: 0 };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if ((code === "ENOENT" || code === "ENOTDIR") && isExpectedDeletedWorktreeStatus(xy)) {
      return { state: "deleted", sha256: null, bytesUsed: 0 };
    }
    return {
      state: "unreadable",
      sha256: null,
      unreadableReason: code || (err instanceof Error ? err.message : String(err)),
      bytesUsed: 0,
    };
  }
}

export class WorkspaceManager {
  async isGitRepo(dir: string): Promise<boolean> {
    if (!fs.existsSync(dir)) return false;
    try {
      const { stdout } = await runGit(dir, ["rev-parse", "--is-inside-work-tree"]);
      return stdout.trim() === "true";
    } catch {
      return false;
    }
  }

  async getRepoRoot(dir: string): Promise<string | null> {
    if (!fs.existsSync(dir)) return null;
    try {
      const { stdout } = await runGit(dir, ["rev-parse", "--show-toplevel"]);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  async getCurrentBranchResult(repoRoot: string): Promise<{ branch: string | null; verified: boolean }> {
    try {
      const { stdout } = await runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
      const branch = stdout.trim();
      return { branch: branch && branch !== "HEAD" ? branch : null, verified: true };
    } catch {
      return { branch: null, verified: false };
    }
  }

  async getCurrentBranch(repoRoot: string): Promise<string | null> {
    const result = await this.getCurrentBranchResult(repoRoot);
    return result.branch;
  }

  private async resolveOid(dir: string, ref: string): Promise<string | null> {
    const res = await runGit(dir, ["rev-parse", "--verify", `${ref}^{commit}`]).catch(() => null);
    return res?.stdout.trim().toLowerCase() || null;
  }

  private async isAncestor(dir: string, ancestor: string, descendant: string): Promise<boolean> {
    if (!ancestor || !descendant) return false;
    return runGit(dir, ["merge-base", "--is-ancestor", ancestor, descendant]).then(
      () => true,
      () => false,
    );
  }

  private async getGitCommonDir(dir: string): Promise<string> {
    const realDir = fs.realpathSync(dir);
    const { stdout } = await runGit(realDir, ["rev-parse", "--git-common-dir"]);
    const commonDir = stdout.trim();
    if (!commonDir) throw new Error(`Cannot resolve Git common dir for '${dir}'.`);
    return fs.realpathSync(path.resolve(realDir, commonDir));
  }

  private async sharesGitCommonDir(repoRoot: string, workspacePath: string): Promise<boolean> {
    try {
      // A linked checkout has a .git pointer file, not the shared Git directory.
      const [repoCommon, workspaceCommon, workspaceRoot] = await Promise.all([
        this.getGitCommonDir(repoRoot),
        this.getGitCommonDir(workspacePath),
        this.getRepoRoot(workspacePath),
      ]);
      // Git can discover the parent repo from a plain subdirectory. A seat must itself be a checkout.
      return workspaceRoot !== null && fs.realpathSync(workspaceRoot) === fs.realpathSync(workspacePath) &&
        workspaceCommon === repoCommon;
    } catch {
      return false;
    }
  }

  private async ensurePolySwarmExcluded(repoRoot: string): Promise<void> {
    try {
      const commonDir = await this.getGitCommonDir(repoRoot);
      const excludeFile = path.join(commonDir, "info", "exclude");
      fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
      const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, "utf8") : "";
      const rules = [".poly-swarm/worktrees/", ".poly-swarm/clones/"];
      const managed = new Set([".poly-swarm", ".poly-swarm/", ...rules]);
      const eol = existing.includes("\r\n") ? "\r\n" : "\n";
      const lines = existing.replace(/\r?\n$/, "").split(/\r?\n/)
        .filter((line) => !managed.has(line.trim().replace(/^\//, "")));
      const updated = [...(existing ? lines : []), ...rules, ""].join(eol);
      if (updated !== existing) fs.writeFileSync(excludeFile, updated, "utf8");
    } catch (err) {
      console.error("[poly-swarm] failed to update .git/info/exclude:", err);
    }
  }

  async prepareWorkspace(
    repoRoot: string,
    swarmId: string,
    workerName: string,
    mode: WorkspaceMode,
  ): Promise<PreparedWorkspace> {
    if (mode === "inherit") {
      return { workspacePath: repoRoot, worktreeBranch: null };
    }

    const isGit = await this.isGitRepo(repoRoot);
    if (!isGit) {
      throw new Error(
        `Cannot create isolated workspace (${mode}) because '${repoRoot}' is not a git repository.`,
      );
    }

    try {
      await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
    } catch (err) {
      const errText =
        err && typeof err === "object"
          ? `${(err as { message?: string }).message ?? ""} ${(err as { stderr?: string }).stderr ?? ""}`
          : String(err);
      if (/unknown revision|needed a single revision|not a valid object name/i.test(errText)) {
        throw new Error(
          `Cannot create isolated workspace (${mode}) because repository '${repoRoot}' has no commits yet. Create an initial commit first or use workspace_mode='inherit'.`,
        );
      }
      throw new Error(
        `Failed to inspect HEAD for '${repoRoot}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const swarmShort = swarmId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16);
    if (!swarmShort || !workerName || workerName === "." || workerName === ".." || path.basename(workerName) !== workerName) {
      throw new Error("Refusing to prepare workspace: invalid swarm or worker path component");
    }
    await this.ensurePolySwarmExcluded(repoRoot);
    const targetPath = path.join(repoRoot, ".poly-swarm", mode === "share" ? "worktrees" : "clones", swarmShort, workerName);
    const branchName = `poly-swarm/${swarmShort}/${workerName}`;
    const assertBoundary = (mustExist: boolean): void => {
      const result = this.validatePolySwarmBoundary(repoRoot, targetPath, {
        mustExist, action: "Refusing to prepare workspace",
      });
      if (!result.ok) throw new Error(result.reason);
    };
    assertBoundary(false);

    if (fs.existsSync(targetPath)) {
      const valid = await this.isGitRepo(targetPath);
      assertBoundary(true);
      if (valid) return { workspacePath: targetPath, worktreeBranch: branchName };
      fs.rmSync(targetPath, { recursive: true, force: true });
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    if (mode === "share") {
      let branchExists = false;
      try {
        await runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`]);
        branchExists = true;
      } catch {
        branchExists = false;
      }

      if (branchExists) {
        await runGit(repoRoot, ["worktree", "add", targetPath, branchName]);
      } else {
        await runGit(repoRoot, ["worktree", "add", "-b", branchName, targetPath, "HEAD"]);
      }
      return { workspacePath: targetPath, worktreeBranch: branchName };
    }

    // Local object-store copies also include dangling objects from other seats.
    // Fetch just the checked-out history and give this clone its own object files.
    await runGit(repoRoot, ["clone", "--no-local", "--single-branch", "--no-tags", repoRoot, targetPath]);
    await runGit(targetPath, ["checkout", "-b", branchName]);
    return { workspacePath: targetPath, worktreeBranch: branchName };
  }

  readSnapshotEntry(
    absPath: string,
    xy: string,
    remainingBudget: number,
  ): {
    state: SnapshotEntryState;
    sha256: string | null;
    unreadableReason?: string;
    content?: Buffer;
    bytesUsed: number;
  } {
    return readSnapshotFile(absPath, xy, remainingBudget);
  }

  async snapshotStatus(dir: string): Promise<WorkspaceSnapshot> {
    const snap = new WorkspaceSnapshot();
    if (!(await this.isGitRepo(dir))) {
      return snap;
    }
    snap.isGitRepo = true;
    const [headRes, branchRes, statusRes] = await Promise.all([
      runGit(dir, ["rev-parse", "HEAD"]).catch(() => null),
      this.getCurrentBranchResult(dir),
      runGit(dir, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall"]),
    ]);
    snap.headSha = headRes?.stdout.trim() || null;
    snap.branch = branchRes.branch;
    snap.branchVerified = branchRes.verified;
    const { stdout } = statusRes;
    if (!stdout) return snap;

    const entries = stdout.split("\0").filter((item) => item.length > 0);
    let totalBytes = 0;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const relPath = entry.slice(3);
      // Rename/copy entries have an extra NUL-terminated source path next
      if (xy.startsWith("R") || xy.startsWith("C")) {
        i += 1;
      }
      const absPath = path.join(dir, relPath);
      const info = this.readSnapshotEntry(absPath, xy, Math.max(0, MAX_SNAP_TOTAL_BYTES - totalBytes));
      totalBytes += info.bytesUsed;
      snap.set(relPath, {
        xy,
        sha256: info.sha256,
        state: info.state,
        ...(info.unreadableReason ? { unreadableReason: info.unreadableReason } : {}),
        ...(info.content ? { content: info.content } : {}),
      });
      if (info.state === "unreadable" && !snap.unreadablePaths.includes(relPath)) {
        snap.unreadablePaths.push(relPath);
      }
    }
    return snap;
  }

  async detectAndRollbackUnauthorizedWrites(
    dir: string,
    before: WorkspaceSnapshot,
    options?: { dryRun?: boolean },
  ): Promise<RollbackReport> {
    if (!(await this.isGitRepo(dir))) {
      if (before.isGitRepo) {
        throw new Error("Workspace is no longer a readable Git repository during readonly audit.");
      }
      return { reverted: [], unreverted: [] };
    }
    const after = await this.snapshotStatus(dir);
    if (!after.isGitRepo) {
      throw new Error("Workspace is no longer a readable Git repository during readonly audit.");
    }
    if ((before.headSha && !after.headSha) || (before.branchVerified && !after.branchVerified)) {
      throw new Error("Unable to verify Git HEAD or branch during readonly audit.");
    }
    const changed: string[] = [];
    const unverifiable = new Set<string>([...before.unreadablePaths, ...after.unreadablePaths]);
    const entryState = (info: FileSnapshotEntry): SnapshotEntryState =>
      info.state ?? (info.sha256 === null ? "unreadable" : "hashed");
    const isUnverifiable = (info: FileSnapshotEntry | undefined): boolean =>
      info !== undefined && entryState(info) === "unreadable";

    for (const [relPath, afterInfo] of after.entries()) {
      const beforeInfo = before.get(relPath);
      if (isUnverifiable(beforeInfo) || isUnverifiable(afterInfo)) {
        unverifiable.add(relPath);
        continue;
      }
      if (!beforeInfo) {
        changed.push(relPath);
      } else if (
        beforeInfo.xy !== afterInfo.xy ||
        entryState(beforeInfo) !== entryState(afterInfo) ||
        beforeInfo.sha256 !== afterInfo.sha256
      ) {
        changed.push(relPath);
      }
    }
    for (const [relPath, beforeInfo] of before.entries()) {
      if (!after.has(relPath)) {
        if (isUnverifiable(beforeInfo)) {
          unverifiable.add(relPath);
        }
        if (!changed.includes(relPath)) {
          changed.push(relPath);
        }
      }
    }

    if (before.headSha !== after.headSha || before.branch !== after.branch) {
      return {
        reverted: [],
        unreverted: [],
        skippedReason: "head_changed",
        observedChanges: changed,
        ...(unverifiable.size > 0 ? { unverifiablePaths: [...unverifiable] } : {}),
        beforeHeadSha: before.headSha,
        afterHeadSha: after.headSha,
      };
    }

    if (changed.length === 0 && unverifiable.size === 0) return { reverted: [], unreverted: [] };

    if (options?.dryRun) {
      return {
        reverted: [],
        unreverted: [],
        skippedReason: "shared_strict_readonly_audit",
        observedChanges: changed,
        ...(unverifiable.size > 0 ? { unverifiablePaths: [...unverifiable] } : {}),
        beforeHeadSha: before.headSha,
        afterHeadSha: after.headSha,
      };
    }

    if (changed.length === 0) {
      return {
        reverted: [],
        unreverted: [],
        unverifiablePaths: [...unverifiable],
        beforeHeadSha: before.headSha,
        afterHeadSha: after.headSha,
      };
    }

    const reverted: string[] = [];
    const unreverted: string[] = [];
    const rootWithSep = path.resolve(dir) + path.sep;

    for (const relPath of changed) {
      const beforeInfo = before.get(relPath);
      const afterInfo = after.get(relPath);
      const absPath = path.resolve(dir, relPath);
      if (!absPath.startsWith(rootWithSep)) {
        unreverted.push(relPath);
        continue;
      }
      if (!beforeInfo) {
        if (afterInfo?.xy === "??") {
          try {
            fs.rmSync(absPath, { recursive: true, force: true });
            reverted.push(relPath);
          } catch {
            unreverted.push(relPath);
          }
        } else {
          let restored = false;
          try {
            await runGit(dir, ["restore", "--staged", "--worktree", "--", relPath]);
            restored = true;
          } catch {
            try {
              await runGit(dir, ["checkout", "--", relPath]);
              restored = true;
            } catch {
              restored = false;
            }
          }
          if (restored) {
            reverted.push(relPath);
          } else {
            unreverted.push(relPath);
          }
        }
      } else if (beforeInfo.content) {
        try {
          fs.mkdirSync(path.dirname(absPath), { recursive: true });
          fs.writeFileSync(absPath, beforeInfo.content);
          reverted.push(relPath);
        } catch {
          unreverted.push(relPath);
        }
      } else {
        // Pre-dirty file exceeded snapshot limits (2 MiB/file or 16 MiB total); content unavailable
        unreverted.push(relPath);
      }
    }

    return {
      reverted,
      unreverted,
      ...(unverifiable.size > 0 ? { unverifiablePaths: [...unverifiable] } : {}),
    };
  }

  async getWorkspaceStatus(dir: string): Promise<{
    branch: string | null;
    branch_verified: boolean;
    head_sha: string | null;
    head_oid: string | null;
    dirty: boolean;
    dirty_files: string[];
  } | null> {
    if (!(await this.isGitRepo(dir))) return null;
    const [branchResult, head, fullHead, status] = await Promise.all([
      this.getCurrentBranchResult(dir),
      runGit(dir, ["rev-parse", "--short", "HEAD"]).catch(() => null),
      runGit(dir, ["rev-parse", "--verify", "HEAD^{commit}"]).catch(() => null),
      runGit(dir, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall"]),
    ]);
    const rawFull = fullHead?.stdout.trim() || null;
    return {
      branch: branchResult.branch,
      branch_verified: branchResult.verified,
      head_sha: head?.stdout.trim() || null,
      head_oid: rawFull && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(rawFull) ? rawFull.toLowerCase() : null,
      dirty: status.stdout.length > 0,
      dirty_files: dirtyPaths(status.stdout),
    };
  }

  async collectDiff(dir: string, baseBranch?: string | null): Promise<WorkspaceDiffResult> {
    const status = await this.getWorkspaceStatus(dir);
    const target_branch = baseBranch ?? null;
    if (!status) {
      return {
        branch: null, head_sha: null, dirty: false, dirty_files: [], target_branch,
        stat: "", files: [], patch_preview: "", truncated: false,
      };
    }

    const { branch } = status;
    const filesSet = new Set(status.dirty_files);
    const statsParts: string[] = [];
    const patchParts: string[] = [];

    // 1. Committed changes relative to baseBranch if on a worker branch
    if (baseBranch && branch && branch !== baseBranch) {
      try {
        const { stdout: names } = await runGit(dir, [
          "diff",
          "--name-only",
          `${baseBranch}...HEAD`,
        ]);
        for (const f of names.split(/\r?\n/).filter(Boolean)) filesSet.add(f);

        const { stdout: stat } = await runGit(dir, ["diff", "--stat", `${baseBranch}...HEAD`]);
        if (stat.trim()) statsParts.push(`# Committed (${baseBranch}...HEAD)\n${stat.trim()}`);

        const { stdout: patch } = await runGit(dir, ["diff", `${baseBranch}...HEAD`]);
        if (patch.trim()) patchParts.push(patch);
      } catch (err) {
        // A missing base branch is normal in isolated clones; surface anything
        // else instead of silently returning an empty diff.
        statsParts.push(
          `# diff unavailable (${baseBranch}...HEAD): ${
            err instanceof Error ? err.message.split("\n")[0] : String(err)
          }`,
        );
      }
    }

    // 2. Uncommitted working tree changes (including untracked)
    try {
      const { stdout: wtStat } = await runGit(dir, ["diff", "--stat", "HEAD"]);
      if (wtStat.trim()) statsParts.push(`# Uncommitted\n${wtStat.trim()}`);

      const { stdout: wtPatch } = await runGit(dir, ["diff", "HEAD"]);
      if (wtPatch.trim()) patchParts.push(wtPatch);
    } catch (err) {
      statsParts.push(
        `# uncommitted diff unavailable: ${
          err instanceof Error ? err.message.split("\n")[0] : String(err)
        }`,
      );
    }

    const rawPatch = patchParts.join("\n");
    const limited = limitPreview(rawPatch);

    return {
      ...status,
      target_branch,
      stat: statsParts.join("\n\n"),
      files: [...filesSet],
      patch_preview: limited.text,
      truncated: limited.truncated,
    };
  }

  /**
   * Diff of everything committed after `sinceRef` plus the current dirty tree.
   * Used for retained seats so a stale local base branch never re-shows work
   * that has already been merged.
   */
  private async collectLiveDeltaSince(
    dir: string,
    sinceRef: string,
  ): Promise<{
    files: string[];
    stat: string;
    patch_preview: string;
    truncated: boolean;
    dirty_files: string[];
  }> {
    const status = await this.getWorkspaceStatus(dir);
    const dirtyFiles = status?.dirty_files ?? [];
    const files = new Set<string>(dirtyFiles);
    const statParts: string[] = [];
    const patchParts: string[] = [];

    try {
      const { stdout: names } = await runGit(dir, ["diff", "--name-only", `${sinceRef}..HEAD`]);
      for (const file of names.split(/\r?\n/).filter(Boolean)) files.add(file);
      const { stdout: stat } = await runGit(dir, ["diff", "--stat", `${sinceRef}..HEAD`]);
      if (stat.trim()) statParts.push(`# Unmerged since ${sinceRef.slice(0, 12)}\n${stat.trim()}`);
      const { stdout: patch } = await runGit(dir, ["diff", `${sinceRef}..HEAD`]);
      if (patch.trim()) patchParts.push(patch);
    } catch (err) {
      console.error("[poly-swarm] failed to diff retained seat against last merge:", err);
    }

    try {
      const { stdout: wtStat } = await runGit(dir, ["diff", "--stat", "HEAD"]);
      if (wtStat.trim()) statParts.push(`# Uncommitted\n${wtStat.trim()}`);
      const { stdout: wtPatch } = await runGit(dir, ["diff", "HEAD"]);
      if (wtPatch.trim()) patchParts.push(wtPatch);
    } catch {
      // HEAD may not exist on an unborn checkout.
    }

    const limited = limitPreview(patchParts.join("\n"));
    return {
      files: [...files],
      stat: statParts.join("\n\n"),
      patch_preview: limited.text,
      truncated: limited.truncated,
      dirty_files: dirtyFiles,
    };
  }

  /**
   * Working-tree-only delta: tracked edits plus untracked file names. Used when
   * the committed HEAD is already contained in the primary repo's target.
   */
  private async collectWorkingTreeDelta(dir: string): Promise<{
    files: string[];
    stat: string;
    patch_preview: string;
    truncated: boolean;
    dirty_files: string[];
  }> {
    const status = await this.getWorkspaceStatus(dir);
    const dirtyFiles = status?.dirty_files ?? [];
    const statParts: string[] = [];
    const patchParts: string[] = [];
    try {
      const { stdout: wtStat } = await runGit(dir, ["diff", "--stat", "HEAD"]);
      if (wtStat.trim()) statParts.push(`# Uncommitted\n${wtStat.trim()}`);
      const { stdout: wtPatch } = await runGit(dir, ["diff", "HEAD"]);
      if (wtPatch.trim()) patchParts.push(wtPatch);
    } catch (err) {
      statParts.push(
        `# uncommitted diff unavailable: ${
          err instanceof Error ? err.message.split("\n")[0] : String(err)
        }`,
      );
    }
    const limited = limitPreview(patchParts.join("\n"));
    return {
      files: dirtyFiles,
      stat: statParts.join("\n\n"),
      patch_preview: limited.text,
      truncated: limited.truncated,
      dirty_files: dirtyFiles,
    };
  }

  /**
   * Replay the exact diff introduced by each persisted no-ff merge receipt.
   * Receipts are replayed one by one so that commits another author landed on
   * the target branch between merges never leak into this worker's diff.
   */
  private async replayMergedChanges(
    repoRoot: string,
    receipts: MergeReceiptInput[],
  ): Promise<{
    files: string[];
    stat: string;
    patch_preview: string;
    truncated: boolean;
    errors: string[];
  }> {
    const files: string[] = [];
    const seen = new Set<string>();
    const statParts: string[] = [];
    const patchParts: string[] = [];
    const errors: string[] = [];

    for (const receipt of receipts) {
      const label = receipt.merge_oid.slice(0, 12);
      try {
        const { stdout: names } = await runGit(repoRoot, [
          "diff",
          "--name-only",
          receipt.parent1_oid,
          receipt.merge_oid,
        ]);
        for (const file of names.split(/\r?\n/).filter(Boolean)) {
          if (seen.has(file)) continue;
          seen.add(file);
          files.push(file);
        }

        const { stdout: stat } = await runGit(repoRoot, [
          "diff",
          "--stat",
          receipt.parent1_oid,
          receipt.merge_oid,
        ]);
        if (stat.trim()) statParts.push(`# Merge ${label}\n${stat.trim()}`);

        const { stdout: patch } = await runGit(repoRoot, [
          "diff",
          receipt.parent1_oid,
          receipt.merge_oid,
        ]);
        if (patch) patchParts.push(patch);
      } catch (err) {
        const message = `replay of merge ${label} failed: ${
          err instanceof Error ? err.message : String(err)
        }`;
        errors.push(message);
        console.error(`[poly-swarm] ${message}`);
      }
    }

    const limited = limitPreview(patchParts.join("\n"));
    return {
      files,
      stat: statParts.join("\n\n"),
      patch_preview: limited.text,
      truncated: limited.truncated,
      errors,
    };
  }

  /**
   * Dual-segment diff: the live (still-unmerged) delta of the retained seat,
   * plus a lossless replay of everything already merged from that seat.
   */
  async collectReplayAndLiveDiff(params: {
    repoRoot: string;
    workspacePath: string;
    baseBranch?: string | null;
    receipts?: MergeReceiptInput[];
  }): Promise<ReplayDiffResult> {
    const receipts = params.receipts ?? [];
    const replay = await this.replayMergedChanges(params.repoRoot, receipts);
    const replayedFields = {
      merged_count: receipts.length,
      merged_files: replay.files,
      merged_stat: replay.stat,
      merged_patch_preview: replay.patch_preview,
      merged_truncated: replay.truncated,
      ...(replay.errors.length > 0 ? { merged_errors: replay.errors } : {}),
    };

    const exists = fs.existsSync(params.workspacePath);
    const isRepo = exists && (await this.isGitRepo(params.workspacePath));
    if (isRepo) {
      const status = await this.getWorkspaceStatus(params.workspacePath);
      const headOid = await this.resolveOid(params.workspacePath, "HEAD");
      const dirty = status?.dirty === true;
      const dirtyFiles = status?.dirty_files ?? [];
      const baseFields = {
        branch: status?.branch ?? null,
        head_sha: status?.head_sha ?? null,
        dirty,
        dirty_files: dirtyFiles,
        target_branch: params.baseBranch ?? null,
      };

      if (receipts.length > 0 && headOid) {
        // Prove merged state from the repository root, not the seat's own
        // (possibly stale) local base branch, e.g. an isolated clone.
        const lastSource = [...receipts]
          .reverse()
          .map((r) => r.source_oid?.toLowerCase())
          .find((oid): oid is string => Boolean(oid));
        const targetOid = await this.resolveOid(params.repoRoot, params.baseBranch ?? "HEAD");
        const containedInRepo =
          targetOid !== null && (await this.isAncestor(params.repoRoot, headOid, targetOid));
        const matchesReceiptSource = receipts.some(
          (r) => r.source_oid?.toLowerCase() === headOid,
        );

        if (containedInRepo || matchesReceiptSource) {
          if (!dirty) {
            return {
              ...baseFields,
              stat: replay.stat,
              files: replay.files,
              patch_preview: replay.patch_preview,
              truncated: replay.truncated,
              mode: "replayed",
              ...replayedFields,
            };
          }
          // HEAD is already merged; only the working tree is pending. Never
          // re-add committed history to the pending segment.
          const workingTree = await this.collectWorkingTreeDelta(params.workspacePath);
          return {
            ...baseFields,
            stat: workingTree.stat,
            files: workingTree.files,
            patch_preview: workingTree.patch_preview,
            truncated: workingTree.truncated,
            mode: "dual",
            ...replayedFields,
          };
        }

        if (lastSource && (await this.isAncestor(params.workspacePath, lastSource, headOid))) {
          const delta = await this.collectLiveDeltaSince(params.workspacePath, lastSource);
          return {
            ...baseFields,
            stat: delta.stat,
            files: delta.files,
            patch_preview: delta.patch_preview,
            truncated: delta.truncated,
            mode: "dual",
            ...replayedFields,
          };
        }
      }

      const live = await this.collectDiff(params.workspacePath, params.baseBranch ?? null);
      if (live.dirty === true || live.files.length > 0) {
        return receipts.length > 0
          ? { ...live, mode: "dual", ...replayedFields }
          : { ...live, mode: "live" };
      }
      if (receipts.length > 0) {
        return {
          ...live,
          stat: replay.stat,
          files: replay.files,
          patch_preview: replay.patch_preview,
          truncated: replay.truncated,
          mode: "replayed",
          ...replayedFields,
        };
      }
      return { ...live, mode: "live" };
    }

    return {
      branch: null,
      head_sha: null,
      dirty: false,
      dirty_files: [],
      target_branch: params.baseBranch ?? null,
      stat: replay.stat,
      files: replay.files,
      patch_preview: replay.patch_preview,
      truncated: replay.truncated,
      mode: "replayed",
      ...replayedFields,
    };
  }

  /**
   * Read-only pre-close inspection. Never mutates the worktree.
   */
  async inspectWorktreeForClose(params: {
    repoRoot: string;
    workspacePath: string;
    expectedBranch?: string | null;
    targetRef?: string | null;
  }): Promise<WorktreeCloseInspection> {
    const repoRoot = path.resolve(params.repoRoot);
    const workspacePath = path.resolve(params.workspacePath);
    const allowedParent = path.resolve(repoRoot, ".poly-swarm");
    const insidePolySwarm =
      workspacePath !== allowedParent && isPathInside(allowedParent, workspacePath);
    const problems: string[] = [];
    const blank: WorktreeCloseInspection = {
      workspace_path: workspacePath,
      inside_poly_swarm: insidePolySwarm,
      is_git_repo: false,
      common_dir_matches_repo: false,
      branch: null,
      head_oid: null,
      dirty: false,
      dirty_files: [],
      ahead_of_target: 0,
      target_ref_resolved: params.targetRef == null,
      ignored_files: [],
      ignored_rebuildable: [],
      unknown_ignored: [],
      expected_branch_matches: params.expectedBranch ? false : null,
      problems,
    };

    if (!insidePolySwarm) {
      problems.push(`workspace path is outside ${allowedParent}`);
      return blank;
    }
    if (!fs.existsSync(workspacePath)) {
      problems.push("workspace path does not exist");
      return blank;
    }

    const isRepo = await this.isGitRepo(workspacePath);
    blank.is_git_repo = isRepo;
    if (!isRepo) {
      problems.push("workspace is not a Git repository");
      return blank;
    }

    const commonDirMatchesRepo = await this.sharesGitCommonDir(repoRoot, workspacePath);

    const branch = await this.getCurrentBranch(workspacePath);
    const head = await runGit(workspacePath, ["rev-parse", "--verify", "HEAD^{commit}"]).catch(
      () => null,
    );
    const { stdout: statusOut } = await runGit(workspacePath, [
      "status",
      "--porcelain=v1",
      "--ignored=matching",
      "-z",
      "-uall",
    ]);
    const parsed = parsePorcelainStatus(statusOut);

    // `--ignored=matching` collapses a whole ignored directory into one entry,
    // which can hide secrets nested inside it (e.g. dist/.env.local). Enumerate
    // every ignored file as well before deciding what is safe to delete.
    let completeIgnored: string[] = [];
    try {
      const { stdout: ignoredOut } = await runGit(workspacePath, [
        "ls-files",
        "-o",
        "-i",
        "--exclude-standard",
        "-z",
      ]);
      completeIgnored = ignoredOut
        .split("\0")
        .filter(Boolean)
        .map((p) => p.replace(/\/+$/, ""));
    } catch (err) {
      problems.push(
        `cannot enumerate ignored files: ${err instanceof Error ? err.message : String(err)}`,
      );
      completeIgnored = [...parsed.ignored];
    }

    const ignoredFiles = [...new Set(completeIgnored)];
    const ignoredRebuildable = ignoredFiles.filter((relPath) => isSafeRebuildableFilePath(relPath));
    const unknownIgnored = ignoredFiles.filter((relPath) => !isSafeRebuildableFilePath(relPath));

    let aheadOfTarget = 0;
    let targetRefResolved = params.targetRef == null;
    if (params.targetRef) {
      try {
        const [revList, targetOid] = await Promise.all([
          runGit(workspacePath, ["rev-list", "--count", `${params.targetRef}..HEAD`]),
          runGit(workspacePath, ["rev-parse", "--verify", `${params.targetRef}^{commit}`]),
        ]);
        const parsedCount = Number.parseInt(revList.stdout.trim(), 10);
        if (!Number.isFinite(parsedCount)) throw new Error("rev-list returned a non-numeric count");
        if (!targetOid.stdout.trim()) throw new Error("target ref has no commit");
        aheadOfTarget = parsedCount;
        targetRefResolved = true;
      } catch (err) {
        // A clone may not have fetched the target ref; the primary repository
        // is authoritative for whether the seat is merged.
        const repoOid = await this.resolveOid(repoRoot, params.targetRef);
        targetRefResolved = repoOid !== null;
        if (repoOid === null) {
          problems.push(
            `cannot resolve target ref '${params.targetRef}' in workspace or repository root: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }

    const expectedBranchMatches =
      params.expectedBranch != null ? branch === params.expectedBranch : null;
    if (expectedBranchMatches === false) {
      problems.push(
        `checked-out branch '${branch ?? "(detached)"}' does not match expected '${params.expectedBranch}'`,
      );
    }

    return {
      workspace_path: workspacePath,
      inside_poly_swarm: insidePolySwarm,
      is_git_repo: true,
      common_dir_matches_repo: commonDirMatchesRepo,
      branch,
      head_oid: head?.stdout.trim().toLowerCase() || null,
      dirty: parsed.dirtyFiles.length > 0,
      dirty_files: parsed.dirtyFiles,
      ahead_of_target: aheadOfTarget,
      target_ref_resolved: targetRefResolved,
      ignored_files: ignoredFiles,
      ignored_rebuildable: ignoredRebuildable,
      unknown_ignored: unknownIgnored,
      expected_branch_matches: expectedBranchMatches,
      problems,
    };
  }

  /**
   * Safest possible GC: only remove a seat when the working tree is clean,
   * every user-authored commit is merged (or explicitly disposed), and all
   * ignored leftovers are rebuildable. Never forced, never follows symlinks.
   */
  private validatePolySwarmBoundary(
    repoRoot: string,
    workspacePath: string,
    opts: { mustExist: boolean; action: string },
  ):
    | { ok: true; realParent: string; realWorkspace: string | null }
    | { ok: false; reason: string } {
    const logicalParent = path.resolve(repoRoot, ".poly-swarm");
    const target = path.resolve(workspacePath);
    if (!isPathInside(logicalParent, target) || target === logicalParent) {
      return { ok: false, reason: `${opts.action}: workspace path is outside ${logicalParent}` };
    }
    const relParts = path.relative(logicalParent, target).split(path.sep).filter(Boolean);
    const chain = [logicalParent];
    for (const part of relParts) chain.push(path.join(chain[chain.length - 1]!, part));

    // `.poly-swarm` itself and every existing component must be a real
    // directory, never a symlink that could redirect deletion.
    for (const component of chain) {
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(component);
      } catch {
        if (component === logicalParent && opts.mustExist) {
          return { ok: false, reason: `${opts.action}: '${logicalParent}' does not exist` };
        }
        break;
      }
      if (stat.isSymbolicLink()) {
        return {
          ok: false,
          reason: `${opts.action}: refusing to use symbolic link '${component}'`,
        };
      }
    }

    if (!fs.existsSync(logicalParent)) {
      if (opts.mustExist) {
        return { ok: false, reason: `${opts.action}: '${logicalParent}' does not exist` };
      }
      return { ok: true, realParent: path.join(fs.realpathSync(repoRoot), ".poly-swarm"), realWorkspace: null };
    }

    let realParent: string;
    try {
      realParent = fs.realpathSync(logicalParent);
    } catch (err) {
      return {
        ok: false,
        reason: `${opts.action}: cannot resolve '${logicalParent}': ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
    const expectedParent = path.join(fs.realpathSync(repoRoot), ".poly-swarm");
    if (realParent !== expectedParent) {
      return {
        ok: false,
        reason: `${opts.action}: '${logicalParent}' resolves to '${realParent}', outside the repository`,
      };
    }
    if (!fs.existsSync(target)) {
      if (opts.mustExist) {
        return { ok: false, reason: `${opts.action}: '${target}' does not exist` };
      }
      return { ok: true, realParent, realWorkspace: null };
    }
    let realWorkspace: string;
    try {
      realWorkspace = fs.realpathSync(target);
    } catch (err) {
      return {
        ok: false,
        reason: `${opts.action}: cannot resolve '${target}': ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
    if (realWorkspace === realParent || !isPathInside(realParent, realWorkspace)) {
      return {
        ok: false,
        reason: `${opts.action}: resolved workspace '${realWorkspace}' escapes '${realParent}'`,
      };
    }
    return { ok: true, realParent, realWorkspace };
  }

  /** Resolve the object source for one registered clone, never an author-reported path. */
  verifiedManagedClone(repoRoot: string, swarmId: string, workerName: string, workspacePath: string): string {
    const swarmShort = swarmId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16);
    const expected = path.resolve(repoRoot, ".poly-swarm", "clones", swarmShort, workerName);
    if (!swarmShort || !workerName || workerName === "." || workerName === ".." ||
        path.basename(workerName) !== workerName || expected !== path.resolve(workspacePath)) {
      throw new Error("Clone does not match the registered author seat.");
    }
    const boundary = this.validatePolySwarmBoundary(repoRoot, expected, { mustExist: true, action: "Refusing to use author clone" });
    if (!boundary.ok || !boundary.realWorkspace) throw new Error("Author clone is missing or redirected.");
    const clone = boundary.realWorkspace;
    const gitDir = path.join(clone, ".git");
    if (![gitDir, path.join(gitDir, "objects")].every(dir =>
      fs.lstatSync(dir).isDirectory() && fs.realpathSync(dir) === dir) ||
      fs.existsSync(path.join(gitDir, "commondir")) || fs.existsSync(path.join(gitDir, "objects", "info", "alternates"))) {
      throw new Error("Author clone does not have its own Git object store.");
    }
    return clone;
  }

  // Removing a linked checkout and deleting its ref are separate Git operations.
  // The second one can fail (e.g. a lock file); retry only the original, pinned tip.
  private collectSeatRef(params: SafeGcParams, repo: string, workspace: string): SafeGcResult {
    params.beforeRefDelete?.();
    const gate = this.validatePolySwarmBoundary(repo, workspace, { mustExist: false, action: "Refusing to GC seat ref" });
    if (!gate.ok || gate.realWorkspace || fs.existsSync(workspace)) {
      return { status: "pending_manual", reason: gate.ok ? "Workspace reappeared during GC" : gate.reason };
    }
    const git = (args: string[], input?: string) => execFileSync("git", args, {
      cwd: repo, env: scopedGitEnv(), encoding: "utf8", stdio: "pipe", input,
    });
    const root = fs.realpathSync(repo);
    if (fs.realpathSync(git(["rev-parse", "--show-toplevel"]).trim()) !== root) {
      return { status: "pending_manual", reason: "GC repository is not the checkout root" };
    }
    const ref = `refs/heads/${params.expectedBranch}`;
    git(["check-ref-format", ref]);
    const read = () => git(["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", ref])
      .split("\n").map(row => row.split("\0")).find(([name]) => name === ref);
    const current = read();
    const expected = params.expectedHeadOid?.toLowerCase();
    if (current && (!expected || current[1] !== expected || current[2])) {
      return { status: "pending_manual", reason: "Seat ref is symbolic, unpinned or differs from the approved HEAD" };
    }
    const registered = () => {
      const registrations = git(["worktree", "list", "--porcelain", "-z"]).split("\0");
      return registrations.includes(`branch ${ref}`) ||
        registrations.includes(`worktree ${path.join(root, path.relative(repo, workspace))}`);
    };
    if (registered()) {
      return { status: "pending_manual", reason: "Seat branch or path still has a registered worktree" };
    }
    if (!current || !expected) return { status: "clean" };
    const base = params.targetRef;
    const target = !base || base === "HEAD" ? git(["symbolic-ref", "HEAD"]).trim()
      : base.startsWith("refs/heads/") ? base : `refs/heads/${base}`;
    git(["check-ref-format", target]);
    if (target === ref) return { status: "pending_manual", reason: "Seat branch is the integration target" };
    const targetOid = git(["rev-parse", "--verify", `${target}^{commit}`]).trim();
    if (!params.allowUnmergedDisposed) git(["merge-base", "--is-ancestor", expected, targetOid]);
    git(["update-ref", "--no-deref", "--stdin", "-z"], `verify ${target}\0${targetOid}\0delete ${ref}\0${expected}\0`);
    // A new linked HEAD can be registered even while update-ref holds the branch
    // lock. Restore only into an absent ref; never overwrite a concurrent tip.
    let restore = true;
    try {
      restore = registered();
    } finally {
      if (restore) git(["update-ref", "--no-deref", "--stdin", "-z"], `create ${ref}\0${expected}\0`);
    }
    if (restore) return { status: "pending_manual", reason: "Worktree registered during GC; seat ref restored" };
    if (read()) return { status: "pending_manual", reason: "Seat ref still present after GC" };
    return { status: "clean" };
  }

  async safeGcWorktree(params: SafeGcParams): Promise<SafeGcResult> {
    if (params.mode === "inherit") return { status: "none" };

    const repoRoot = path.resolve(params.repoRoot);
    const workspacePath = path.resolve(params.workspacePath);

    const boundary = this.validatePolySwarmBoundary(repoRoot, workspacePath, {
      mustExist: false,
      action: "Refusing to GC workspace",
    });
    if (!boundary.ok) {
      return { status: "pending_manual", reason: boundary.reason };
    }

    try {
      const kind = params.mode === "share" ? "worktrees" : "clones";
      const parts = path.relative(path.join(repoRoot, ".poly-swarm", kind), workspacePath).split(path.sep);
      const [group, worker] = parts;
      const branch = `poly-swarm/${group}/${worker}`;
      if (parts.length !== 2 || !group || !/^[a-zA-Z0-9_-]{1,16}$/.test(group) || !worker ||
          (params.expectedBranch && params.expectedBranch !== branch)) {
        return { status: "pending_manual", reason: "Cannot establish managed worktree branch ownership" };
      }
      if (!fs.existsSync(workspacePath)) {
        if (params.mode === "share" && !params.expectedBranch) return { status: "pending_manual", reason: "Missing seat branch binding" };
        return params.mode === "share" ? this.collectSeatRef(params, repoRoot, workspacePath) : { status: "clean" };
      }
      if (params.mode === "branch") this.verifiedManagedClone(repoRoot, group, worker, workspacePath);
      const realWorkspace = boundary.realWorkspace!;
      const inspection = await this.inspectWorktreeForClose({
        repoRoot,
        workspacePath,
        expectedBranch: branch,
        targetRef: params.targetRef ?? null,
      });

      if (!inspection.is_git_repo) {
        return {
          status: "pending_manual",
          reason: "Workspace is not a usable Git repository",
        };
      }
      if (params.mode === "share" && !inspection.common_dir_matches_repo) {
        return {
          status: "pending_manual",
          reason: "Worktree does not belong to the repository root (git common-dir mismatch)",
        };
      }
      if (inspection.branch !== branch) {
        return {
          status: "pending_manual",
          reason: `Branch '${inspection.branch ?? "(detached)"}' drifted from expected '${branch}'`,
        };
      }
      if (params.expectedHeadOid) {
        const expected = params.expectedHeadOid.toLowerCase();
        if (!inspection.head_oid || inspection.head_oid !== expected) {
          return {
            status: "pending_manual",
            reason: `Branch HEAD '${inspection.head_oid ?? "(unknown)"}' drifted from expected '${expected}'`,
          };
        }
      }
      if (inspection.dirty_files.length > 0) {
        return {
          status: "pending_manual",
          reason: "Workspace has uncommitted tracked or untracked changes",
          dirtyFiles: inspection.dirty_files,
        };
      }
      // The primary repository is authoritative: a clone's stale or missing
      // local base branch must never veto a workspace the repo already contains.
      const targetRef = params.targetRef ?? "HEAD";
      const targetOid = await this.resolveOid(repoRoot, targetRef);
      if (!targetOid) {
        return {
          status: "pending_manual",
          reason: `Cannot resolve target ref '${targetRef}' in repository root`,
        };
      }
      const headOid = inspection.head_oid;
      if (!params.allowUnmergedDisposed) {
        if (!headOid) {
          return { status: "pending_manual", reason: "Cannot resolve workspace HEAD" };
        }
        const objectPresent = await runGit(repoRoot, ["cat-file", "-e", `${headOid}^{commit}`]).then(
          () => true,
          () => false,
        );
        if (!objectPresent) {
          return {
            status: "pending_manual",
            reason: `Workspace HEAD ${headOid.slice(0, 12)} is not present in the repository root; cannot prove it was merged`,
            unmergedCommits: 1,
          };
        }
        const mergedIntoRoot = await this.isAncestor(repoRoot, headOid, targetOid);
        if (!mergedIntoRoot) {
          return {
            status: "pending_manual",
            reason: `Workspace HEAD ${headOid.slice(0, 12)} is not contained in repository target '${targetRef}'`,
            unmergedCommits: 1,
          };
        }
      }

      // A locked worktree cannot be removed safely; never delete its contents
      // before learning that Git will refuse the removal.
      let worktreeGitDir: string | null = null;
      if (params.mode === "share") {
        const gitDirRes = await runGit(workspacePath, ["rev-parse", "--absolute-git-dir"]).catch(
          () => null,
        );
        const gitDir = gitDirRes?.stdout.trim();
        if (!gitDir) {
          return { status: "pending_manual", reason: "Cannot resolve worktree Git directory" };
        }
        worktreeGitDir = gitDir;
        if (fs.existsSync(path.join(gitDir, "locked"))) {
          return {
            status: "pending_manual",
            reason: "Worktree is locked; unlock it before closing or cleaning it up",
          };
        }
      }
      const lockFilePath = worktreeGitDir ? path.join(worktreeGitDir, "locked") : null;
      const isWorktreeLocked = () => lockFilePath !== null && fs.existsSync(lockFilePath);
      const lockedResult = (): SafeGcResult => ({
        status: "pending_manual",
        reason: "Worktree became locked; refusing to delete any files",
      });

      // An isolated clone owns its own .git: refuse to delete stashes or
      // branches whose commits the primary repository does not contain.
      if (params.mode === "branch") {
        const { stdout: refsOut } = await runGit(workspacePath, [
          "for-each-ref",
          "--format=%(refname)",
          "refs/stash",
          "refs/heads",
        ]);
        const refs = refsOut.split(/\r?\n/).filter(Boolean);
        if (refs.includes("refs/stash")) {
          return {
            status: "pending_manual",
            reason: "Isolated clone has stashed changes; refusing to delete its .git",
          };
        }
        const verifiedBranch = params.expectedBranch ?? inspection.branch;
        for (const ref of refs.filter((r) => r.startsWith("refs/heads/"))) {
          if (verifiedBranch && ref === `refs/heads/${verifiedBranch}`) continue;
          const oid = await this.resolveOid(workspacePath, ref);
          const contained =
            oid !== null &&
            (await runGit(repoRoot, ["cat-file", "-e", `${oid}^{commit}`]).then(
              () => true,
              () => false,
            )) &&
            (await this.isAncestor(repoRoot, oid, targetOid));
          if (!contained) {
            return {
              status: "pending_manual",
              reason: `Isolated clone has an unmerged local branch '${ref}'; refusing to delete its .git`,
            };
          }
        }
      }

      // `ls-files` enumerates every ignored file individually, even inside a
      // wholly ignored directory. Delete only those exact untracked files so
      // tracked content in `dist/` (or anywhere else) is never removed.
      const { stdout: trackedOut } = await runGit(workspacePath, ["ls-files", "-z"]);
      const tracked = new Set(trackedOut.split("\0").filter(Boolean));
      const unsafeIgnored: string[] = [];
      const safeIgnoredFiles: string[] = [];

      let realRepoNodeModules: string | null = null;
      try {
        realRepoNodeModules = fs.realpathSync(path.join(repoRoot, "node_modules"));
      } catch {
        realRepoNodeModules = null;
      }

      for (const relPath of inspection.ignored_files) {
        const absPath = path.resolve(workspacePath, relPath);
        if (
          !isPathInside(workspacePath, absPath) ||
          tracked.has(relPath) ||
          !isSafeRebuildableFilePath(relPath)
        ) {
          unsafeIgnored.push(relPath);
          continue;
        }
        const ancestorCheck = assertIgnoredFileOnDisk(workspacePath, realWorkspace, relPath);
        if (!ancestorCheck.ok) {
          unsafeIgnored.push(relPath);
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(absPath);
        } catch {
          continue;
        }
        if (stat.isSymbolicLink()) {
          try {
            const real = fs.realpathSync(absPath);
            const isSharedRepoNodeModules =
              relPath.replace(/\\/g, "/") === "node_modules" &&
              realRepoNodeModules !== null &&
              real === realRepoNodeModules;
            if (!isPathInside(realWorkspace, real) && !isSharedRepoNodeModules) {
              unsafeIgnored.push(relPath);
              continue;
            }
          } catch {
            unsafeIgnored.push(relPath);
            continue;
          }
          safeIgnoredFiles.push(relPath);
          continue;
        }
        if (!stat.isFile()) {
          unsafeIgnored.push(relPath);
          continue;
        }
        safeIgnoredFiles.push(relPath);
      }

      const unknownIgnored = [...new Set([...inspection.unknown_ignored, ...unsafeIgnored])];
      if (unknownIgnored.length > 0) {
        return {
          status: "pending_manual",
          reason: "Workspace contains ignored files that are not provably rebuildable",
          unknownIgnored,
        };
      }

      // Every asynchronous Git query is finished. Re-validate the boundary and
      // lock state, then run the pre-delete hook before touching anything.
      const boundaryAgain = this.validatePolySwarmBoundary(repoRoot, workspacePath, {
        mustExist: true,
        action: "Refusing to GC workspace",
      });
      if (!boundaryAgain.ok) {
        return { status: "pending_manual", reason: boundaryAgain.reason };
      }
      if (isWorktreeLocked()) return lockedResult();
      await params.beforeDelete?.();

      // Final synchronous gate after the last await: path identity must still
      // match before any deletion, including removal of a seat with no ignored
      // files (where the per-file loop below would be empty).
      const finalBoundary = this.validatePolySwarmBoundary(repoRoot, workspacePath, {
        mustExist: true,
        action: "Refusing to GC workspace",
      });
      if (!finalBoundary.ok) {
        return { status: "pending_manual", reason: finalBoundary.reason };
      }
      if (!finalBoundary.realWorkspace || finalBoundary.realWorkspace !== realWorkspace) {
        return {
          status: "pending_manual",
          reason: `Workspace identity changed during GC: ${finalBoundary.realWorkspace}`,
        };
      }
      if (isWorktreeLocked()) return lockedResult();

      // Delete only the reviewed ignored files, then prune directories that
      // became empty (tracked files keep their directories alive).
      const touchedDirs = new Set<string>();
      for (const relPath of safeIgnoredFiles) {
        if (isWorktreeLocked()) return lockedResult();
        // Re-validate immediately before each unlink to narrow the TOCTOU
        // window where the workspace or a parent directory is swapped.
        const recheck = assertIgnoredFileOnDisk(workspacePath, realWorkspace, relPath);
        if (!recheck.ok) {
          return {
            status: "pending_manual",
            reason: `Refusing to delete '${relPath}': ${recheck.reason}`,
            unknownIgnored: [relPath],
          };
        }
        const absPath = path.resolve(workspacePath, relPath);
        try {
          fs.unlinkSync(absPath);
        } catch (err) {
          return {
            status: "pending_manual",
            reason: `Failed to remove '${relPath}': ${
              err instanceof Error ? err.message : String(err)
            }`,
            unknownIgnored: [relPath],
          };
        }
        let dir = path.dirname(absPath);
        while (dir !== workspacePath && isPathInside(workspacePath, dir)) {
          touchedDirs.add(dir);
          dir = path.dirname(dir);
        }
      }
      const emptyCandidates = [...touchedDirs].sort((a, b) => b.length - a.length);
      for (const dir of emptyCandidates) {
        try {
          if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
        } catch {
          // A non-empty or already-removed directory is fine.
        }
      }

      if (params.mode === "share") {
        await runGit(repoRoot, ["worktree", "remove", workspacePath]);
        return this.collectSeatRef({ ...params, expectedBranch: branch, expectedHeadOid: params.expectedHeadOid ?? headOid }, repoRoot, workspacePath);
      }
      // An isolated clone owns its own refs, not a same-named ref in the primary checkout.
      fs.rmSync(workspacePath, { recursive: true, force: true });
      return { status: "clean" };
    } catch (err) {
      return {
        status: "pending_manual",
        reason: `GC failed safely: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * Recreate a recycled seat for a reopened swarm. Reuses an existing clean
   * checkout; otherwise recreates the branch/worktree from the base branch.
   */
  async ensureWorktreeExistsForReopen(params: ReopenWorktreeParams): Promise<PreparedWorkspace> {
    if (params.mode === "inherit") {
      return { workspacePath: params.repoRoot, worktreeBranch: null };
    }
    const repoRoot = path.resolve(params.repoRoot);
    if (!(await this.isGitRepo(repoRoot))) {
      throw new Error(`Cannot recreate workspace: '${repoRoot}' is not a git repository.`);
    }

    const swarmShort = params.swarmId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16);
    const branchName =
      params.worktreeBranch && params.worktreeBranch.trim()
        ? params.worktreeBranch
        : `poly-swarm/${swarmShort}/${params.workerName}`;
    const baseRef = params.baseBranch && params.baseBranch.trim() ? params.baseBranch : "HEAD";
    const targetPath =
      params.mode === "share"
        ? path.join(repoRoot, ".poly-swarm", "worktrees", swarmShort, params.workerName)
        : path.join(repoRoot, ".poly-swarm", "clones", swarmShort, params.workerName);
    const resolvedTarget = path.resolve(targetPath);

    const boundary = this.validatePolySwarmBoundary(repoRoot, resolvedTarget, {
      mustExist: false,
      action: "Refusing to recreate workspace",
    });
    if (!boundary.ok) throw new Error(boundary.reason);

    if (fs.existsSync(resolvedTarget)) {
      if (!(await this.isGitRepo(resolvedTarget))) {
        throw new Error(
          `Refusing to reuse '${resolvedTarget}': the existing directory is not a Git repository.`,
        );
      }
      if (params.mode === "share" && !(await this.sharesGitCommonDir(repoRoot, resolvedTarget))) {
        throw new Error(
          `Refusing to reuse '${resolvedTarget}': it belongs to a different repository.`,
        );
      }
      const current = await this.getCurrentBranch(resolvedTarget);
      if (current !== branchName) {
        throw new Error(
          `Refusing to reuse '${resolvedTarget}': checked-out branch '${current ?? "(detached)"}' is not '${branchName}'.`,
        );
      }
      const status = await this.getWorkspaceStatus(resolvedTarget);
      if (!status) {
        throw new Error(`Refusing to reuse '${resolvedTarget}': workspace status is unreadable.`);
      }
      if (status.dirty) {
        throw new Error(
          `Refusing to reuse '${resolvedTarget}': workspace has uncommitted changes (${status.dirty_files
            .slice(0, 5)
            .join(", ")}).`,
        );
      }
      return { workspacePath: resolvedTarget, worktreeBranch: branchName };
    }

    await this.ensurePolySwarmExcluded(repoRoot);
    if (params.mode === "share") {
      fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
      const branchExists = await runGit(repoRoot, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${branchName}`,
      ]).then(
        () => true,
        () => false,
      );
      if (branchExists) {
        await runGit(repoRoot, ["worktree", "add", resolvedTarget, branchName]);
      } else {
        await runGit(repoRoot, ["worktree", "add", "-b", branchName, resolvedTarget, baseRef]);
      }
      return { workspacePath: resolvedTarget, worktreeBranch: branchName };
    }

    // mode === "branch": isolated local clone
    fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
    await runGit(repoRoot, ["clone", "--local", repoRoot, resolvedTarget]);
    const localBranchExists = await runGit(resolvedTarget, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branchName}`,
    ]).then(
      () => true,
      () => false,
    );
    if (localBranchExists) {
      await runGit(resolvedTarget, ["checkout", branchName]);
    } else {
      const remoteBase = params.baseBranch ? `origin/${params.baseBranch}` : "HEAD";
      await runGit(resolvedTarget, ["checkout", "-b", branchName, remoteBase]).catch(async () => {
        await runGit(resolvedTarget, ["checkout", "-b", branchName, "HEAD"]);
      });
    }
    return { workspacePath: resolvedTarget, worktreeBranch: branchName };
  }

  async commitAllIfDirty(dir: string, message: string): Promise<boolean> {
    if (!(await this.isGitRepo(dir))) return false;
    const { stdout } = await runGit(dir, ["--no-optional-locks", "status", "--porcelain"]);
    if (!stdout.trim()) return false;
    await runGit(dir, ["add", "-A"]);
    await runGit(dir, ["commit", "-m", message]);
    return true;
  }

  async snapshotDirtyForHandoff(dir: string, label: string): Promise<boolean> {
    if (!(await this.isGitRepo(dir)) || !(await this.getCurrentBranch(dir))) {
      throw new Error(`Cannot snapshot handoff: '${dir}' has no checked-out Git branch.`);
    }
    return this.commitAllIfDirty(dir, `poly-swarm: wip handoff snapshot (${label})`);
  }

  async mergeWorkerBranch(
    repoRoot: string,
    branchName: string,
    workerWorkspace?: string,
    opts?: { targetBranch?: string | null; expectedSha?: string | null; beforeMerge?: () => void },
  ): Promise<MergeResult> {
    const commonDir = await this.getGitCommonDir(repoRoot);
    const lock = tryAcquireMergeLock(commonDir);
    if (!lock) {
      return {
        ok: false, conflicts: [],
        message: "Repository merge lock is held; a merge may be in progress. For an interrupted merge, verify Git has stopped before clearing the lock.",
      };
    }
    try {
      return await this.mergeWorkerBranchLocked(repoRoot, commonDir, lock.markGitMutation, branchName, workerWorkspace, opts);
    } finally {
      try {
        lock.release();
      } catch (err) {
        // Preserve an already completed merge receipt even if lock cleanup fails.
        console.error("[poly-swarm] failed to release repository merge lock:", err);
      }
    }
  }

  private async mergeWorkerBranchLocked(
    repoRoot: string,
    commonDir: string,
    markGitMutation: () => void,
    branchName: string,
    workerWorkspace?: string,
    opts?: { targetBranch?: string | null; expectedSha?: string | null; beforeMerge?: () => void },
  ): Promise<MergeResult> {
    const reject = (message: string): MergeResult => ({ ok: false, conflicts: [], message });
    const checkTargetBranch = async (): Promise<MergeResult | null> => {
      if (opts?.targetBranch == null) return null;
      const current = await this.getCurrentBranch(repoRoot);
      return current === opts.targetBranch ? null : reject(
        `Current repo branch '${current ?? "(detached)"}' does not match target branch '${opts.targetBranch}'`,
      );
    };
    const wrongTarget = await checkTargetBranch();
    if (wrongTarget) return wrongTarget;

    const workspaceExists = workerWorkspace && fs.existsSync(workerWorkspace);
    const expectedSha = opts?.expectedSha;
    const branchRef = `refs/heads/${branchName}`;
    let mergeRef = branchRef;
    if (expectedSha != null) {
      if (workspaceExists) {
        const status = await this.getWorkspaceStatus(workerWorkspace);
        if (!status || status.branch !== branchName) {
          return reject(`Worker workspace is not checked out on branch '${branchName}'.`);
        }
        if (status.dirty) {
          return reject("Worker workspace has uncommitted changes. Commit and request a new review before merging.");
        }
      }
      const source = workspaceExists ? workerWorkspace : repoRoot;
      const { stdout } = await runGit(source, ["rev-parse", "--verify", `${branchRef}^{commit}`]);
      const head = stdout.trim();
      const expected = expectedSha.toLowerCase();
      if (!/^[a-f0-9]{7,64}$/.test(expected) || !head.startsWith(expected)) {
        return reject(`Branch HEAD '${head}' does not match expected SHA '${expectedSha}'`);
      }
      if (expected !== head) {
        const matches = await runGit(source, ["rev-parse", `--disambiguate=${expected}`]);
        if (matches.stdout.trim() !== head) {
          return reject(`Expected SHA '${expectedSha}' is ambiguous; use the full commit SHA.`);
        }
      }
      if (workspaceExists && !(await runGit(repoRoot, ["cat-file", "-e", `${head}^{commit}`]).then(
        () => true,
        () => false,
      ))) {
        markGitMutation();
        await runGit(repoRoot, ["fetch", "--no-tags", workerWorkspace, head]);
      }
      // Merge the exact checked object even if the source ref subsequently moves.
      mergeRef = head;
    } else {
      if (workspaceExists) {
        markGitMutation();
        await this.commitAllIfDirty(workerWorkspace, `poly-swarm: commit changes on ${branchName}`);
        // A clone owns its branch. Fetch only the pinned commit, never a second
        // local branch that might already belong to another checkout.
        if (await this.getGitCommonDir(workerWorkspace) !== commonDir) {
          const source = await this.resolveOid(workerWorkspace, branchRef);
          if (!source) return reject(`Cannot resolve clone branch '${branchName}'.`);
          await runGit(repoRoot, ["fetch", "--no-tags", workerWorkspace, source]);
          mergeRef = source;
        }
      }
    }

    const targetChanged = await checkTargetBranch();
    if (targetChanged) return targetChanged;

    let sourceOid: string;
    let targetBeforeOid: string;
    try {
      sourceOid = (await runGit(repoRoot, ["rev-parse", "--verify", `${mergeRef}^{commit}`]))
        .stdout.trim()
        .toLowerCase();
      targetBeforeOid = (await runGit(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"]))
        .stdout.trim()
        .toLowerCase();
    } catch (err) {
      return reject(
        `Cannot resolve merge source '${mergeRef}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const alreadyAncestor = await runGit(repoRoot, [
      "merge-base",
      "--is-ancestor",
      sourceOid,
      targetBeforeOid,
    ]).then(
      () => true,
      () => false,
    );
    if (alreadyAncestor) {
      const short = targetBeforeOid.slice(0, 7);
      return {
        ok: true,
        already_ancestor: true,
        source_oid: sourceOid,
        target_before_oid: targetBeforeOid,
        merged_commit: short,
        conflicts: [],
        message: `Branch ${branchName} is already contained in the target at ${short}`,
      };
    }

    markGitMutation();
    // Synchronous final authorization: no awaits between this check and spawning Git.
    opts?.beforeMerge?.();
    try {
      await runGit(repoRoot, [
        "merge",
        "--no-ff",
        sourceOid,
        "-m",
        `poly-swarm: merge ${branchName}`,
      ]);
      // Read the created commit and all of its parents in one atomic command;
      // separate HEAD / HEAD^1 / HEAD^2 queries can straddle a concurrent move.
      const revList = await runGit(repoRoot, ["rev-list", "--parents", "-n", "1", "HEAD"]).catch(
        () => null,
      );
      const fields = revList?.stdout.trim().split(/\s+/).filter(Boolean) ?? [];
      const headOid = fields[0]?.toLowerCase() ?? null;
      const parents = fields.slice(1).map((oid) => oid.toLowerCase());
      if (!headOid) {
        return reject("Merge completed but HEAD cannot be resolved.");
      }

      const containedNow = await this.isAncestor(repoRoot, sourceOid, headOid);
      if (headOid === targetBeforeOid) {
        if (containedNow) {
          return {
            ok: true,
            already_ancestor: true,
            source_oid: sourceOid,
            target_before_oid: targetBeforeOid,
            merged_commit: headOid.slice(0, 7),
            conflicts: [],
            message: `Branch ${branchName} is already contained in the target at ${headOid.slice(0, 7)}`,
          };
        }
        return reject(`Merge of '${branchName}' did not advance the target branch.`);
      }
      if (parents.length !== 2) {
        // A concurrent fast-forward can land the source without a merge commit.
        if (containedNow) {
          return {
            ok: true,
            already_ancestor: true,
            source_oid: sourceOid,
            target_before_oid: targetBeforeOid,
            merged_commit: headOid.slice(0, 7),
            conflicts: [],
            message: `Branch ${branchName} became contained in the target during merge (${headOid.slice(0, 7)}); no merge commit created`,
          };
        }
        return reject(
          `Merge of '${branchName}' produced no merge commit (HEAD ${headOid.slice(0, 12)} has ${parents.length} parent(s)).`,
        );
      }
      const [parent1, parent2] = parents as [string, string];
      if (parent1 !== targetBeforeOid || parent2 !== sourceOid) {
        // If the target fast-forwarded to a commit that merely contains the
        // source, report already_ancestor; otherwise never record a receipt.
        if (containedNow && parent2 !== sourceOid) {
          return {
            ok: true,
            already_ancestor: true,
            source_oid: sourceOid,
            target_before_oid: targetBeforeOid,
            merged_commit: headOid.slice(0, 7),
            conflicts: [],
            message: `Branch ${branchName} was already contained in the target during merge`,
          };
        }
        return reject(
          `Merge of '${branchName}' produced unexpected parents (expected ${targetBeforeOid.slice(0, 12)} + ${sourceOid.slice(0, 12)}, got ${parent1.slice(0, 12)} + ${parent2.slice(0, 12)}).`,
        );
      }
      const mergedCommit = headOid.slice(0, 7);
      return {
        ok: true,
        merged_commit: mergedCommit,
        source_oid: sourceOid,
        target_before_oid: targetBeforeOid,
        merge_oid: headOid,
        parent1_oid: parent1,
        parent2_oid: parent2,
        conflicts: [],
        message: `Merged ${branchName} at ${mergedCommit}`,
      };
    } catch (err) {
      let conflicts: string[] = [];
      try {
        const { stdout } = await runGit(repoRoot, [
          "diff",
          "--name-only",
          "--diff-filter=U",
        ]);
        conflicts = stdout.split(/\r?\n/).filter(Boolean);
      } catch {
        // ignore
      }
      try {
        await runGit(repoRoot, ["merge", "--abort"]);
      } catch {
        // ignore
      }
      return {
        ok: false,
        conflicts,
        message: `Merge failed for ${branchName}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async cleanupWorkspace(
    repoRoot: string,
    workspacePath: string,
    mode: WorkspaceMode,
    worktreeBranch?: string | null,
  ): Promise<void> {
    const result = await this.safeGcWorktree({ repoRoot, workspacePath, mode, expectedBranch: worktreeBranch });
    if (result.status === "pending_manual") throw new Error(result.reason ?? "Manual cleanup required");
  }
}
