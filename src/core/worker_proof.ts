import type { NormalizedEvent } from "./adapters/base.js";
import type { WorkerInputs, WorkerRequiredOperation } from "./worker_inputs.js";

export type RequiredWorkerOperation = WorkerRequiredOperation;

interface PendingOperation {
  operations: Set<RequiredWorkerOperation>;
  title: string;
  aggregateShell?: boolean;
  gitCommitCommand: boolean;
  gitAddTarget: string | null;
}

export interface WorkerOperationProofTracker {
  required: Set<RequiredWorkerOperation>;
  satisfied: Set<RequiredWorkerOperation>;
  pending: Map<string, PendingOperation>;
  pendingByTitle: Map<string, string[]>;
  serial: number;
  operationScope?: WorkerInputs["operation_scope"];
  gitCommitCommandsSucceeded: number;
  gitAddCommandSucceeded: boolean;
  gitAddTargetsSucceeded: Set<string>;
  gitWritePermissionDenied: boolean;
  gitWriteCommandFailed: boolean;
  gitWriteFailureExitCode: number | null;
}

const MAX_PENDING = 64;

const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const shellCommand = (event: Pick<NormalizedEvent, "title" | "content">) =>
  event.title?.toLowerCase() === "command_execution" ? event.content.trim() : "";

interface ShellSegment { words: string[] }

/** Fail closed: only simple top-level shell commands are eligible for proof. */
function shellSegments(command: string): ShellSegment[] | null {
  if (!command || command.length > 2000 || command.includes(String.fromCharCode(96)) || command.includes("$(")) return null;
  const segments: ShellSegment[] = [];
  let words: string[] = [];
  let token = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  const finishToken = () => {
    if (started) words.push(token);
    token = "";
    started = false;
  };
  const finishSegment = () => {
    finishToken();
    if (words.length) segments.push({ words });
    words = [];
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) { quote = null; started = true; continue; }
      if (ch === "\\" && quote === '"' && i + 1 < command.length) { token += command[++i]!; started = true; continue; }
      token += ch;
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; started = true; continue; }
    if (ch === "\\" && i + 1 < command.length) { token += command[++i]!; started = true; continue; }
    if (ch === ">" || ch === "<" || ch === "(" || ch === ")") return null;
    if (ch === "|" || ch === ";" || ch === "&" || ch === "\n") {
      finishSegment();
      if ((ch === "|" || ch === "&") && command[i + 1] === ch) i += 1;
      continue;
    }
    if (/\s/.test(ch)) { finishToken(); continue; }
    token += ch;
    started = true;
  }
  if (quote) return null;
  finishSegment();
  return segments;
}

const GIT_READ_VERBS = new Set([
  "status", "log", "show", "diff", "rev-parse", "branch", "tag", "cat-file",
  "ls-tree", "grep", "blame", "merge-base", "rev-list", "name-rev", "for-each-ref",
]);
const GIT_COMMIT_VERBS = new Set([
  "log", "show", "diff", "rev-parse", "cat-file", "ls-tree", "grep", "blame",
  "merge-base", "rev-list", "name-rev",
]);

function gitVerb(words: string[]): { index: number; verb: string } | null {
  if ((words[0]?.split("/").at(-1) ?? "") !== "git") return null;
  let i = 1;
  while (i < words.length) {
    const word = words[i]!;
    // These flags can redirect the command outside the assigned checkout or
    // change its command interpretation; do not treat them as local evidence.
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(word)) return null;
    if (word.startsWith("-")) { if (!["--no-pager","--no-replace-objects","--literal-pathspecs"].includes(word)) return null; i += 1; continue; }
    return GIT_READ_VERBS.has(word) ? { index: i, verb: word } : null;
  }
  return null;
}

function gitRevisionArgs(words: string[], verbIndex: number): string[] {
  const args: string[] = [];
  const takesValue = new Set([
    "-n", "-U", "-S", "-G", "--format", "--pretty", "--max-count", "--since",
    "--after", "--until", "--before", "--author", "--committer", "--grep",
    "--diff-filter", "--find-object", "--output", "--abbrev", "--word-diff",
  ]);
  for (let i = verbIndex + 1; i < words.length; i += 1) {
    const arg = words[i]!;
    if (arg === "--") break;
    if (takesValue.has(arg)) { i += 1; continue; }
    if (arg.startsWith("-")) continue;
    args.push(arg);
  }
  return args;
}

function searchArgv(words: string[], verbIndex: number, gitGrep: boolean): { pattern: string | null; operands: string[]; fixed: boolean } {
  const args = words.slice(verbIndex + 1);
  const operands: string[] = [];
  const valueOptions = new Set([
    "-g", "--glob", "-t", "--type", "-T", "--type-not", "-m", "--max-count",
    "-M", "--max-columns", "-C", "-A", "-B", "--context", "--after-context", "--before-context",
  ]);
  let fixed = false;
  let pattern: string | null = null;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (afterDoubleDash) { operands.push(arg); continue; }
    if (arg === "--") { afterDoubleDash = true; continue; }
    if (arg === "-F" || arg === "--fixed-strings" || arg.startsWith("--fixed-strings=")) {
      fixed = true;
      continue;
    }
    if (arg === "-e" || arg === "--regexp") {
      pattern = args[++i] ?? null;
      continue;
    }
    if (valueOptions.has(arg)) { i += 1; continue; }
    if (arg.startsWith("-") && arg !== "-") continue;
    if (pattern === null) { pattern = arg; continue; }
    operands.push(arg);
  }
  // For git grep, a tree-ish follows the pattern and precedes optional
  // -- pathspecs. Keep it in operands so both commit and path can be checked.
  void gitGrep;
  return { pattern, operands, fixed };
}

function textSearchScopeMatches(words: string[], scope: WorkerInputs["operation_scope"]): boolean {
  const expected = scope?.text_search;
  if (!expected) return true;
  const parsedGit = gitVerb(words);
  const gitGrep = parsedGit?.verb === "grep";
  const verbIndex = gitGrep ? parsedGit!.index : 0;
  const parsed = searchArgv(words, verbIndex, gitGrep);
  return parsed.pattern === expected.literal && parsed.fixed &&
    (!expected.path || parsed.operands.includes(expected.path));
}

function operationsForTool(title: string, content: string, scope?: WorkerInputs["operation_scope"]): Set<RequiredWorkerOperation> {
  const name = normalize(title);
  const command = shellCommand({ title, content });
  const result = new Set<RequiredWorkerOperation>();

  if (["list_dir", "list_directory", "directory_list"].includes(name)) result.add("directory_list");
  if (["grep_search", "text_search"].includes(name)) {
    if (!scope?.text_search || (() => {
      try {
        const input = JSON.parse(content) as Record<string, unknown>;
        const literal = [input.query, input.pattern, input.search_term, input.literal].find((x) => typeof x === "string");
        const path = [input.path, input.directory, input.root].find((x) => typeof x === "string");
        return literal === scope.text_search.literal &&
          (!scope.text_search.path || path === scope.text_search.path) &&
          (input.fixed === true || input.literal === scope.text_search.literal);
      } catch { return false; }
    })()) result.add("text_search");
  }
  if (["file_change", "write_file", "edit_file", "apply_patch", "create_file", "delete_file"].includes(name)) result.add("workspace_write");

  // AGY wraps even compound commands in a single CommandLine invocation.
  // Its aggregate exit code proves shell execution only, never individual Git operations.
  if (name === "run_command") {
    try {
      const line = JSON.parse(content)?.CommandLine;
      if (typeof line === "string" && line.trim()) result.add("workspace_shell");
    } catch { /* Missing or truncated parameters are not proof. */ }
    return result;
  }
  let segments = shellSegments(command);
  if (!segments || segments.length !== 1) return result;
  let commandWords = segments[0]!.words;
  // Codex commonly reports one login-shell wrapper around an rtk command.
  const wrapper = commandWords[0]?.split("/").at(-1);
  if (wrapper && ["sh", "bash", "zsh"].includes(wrapper)) {
    if (commandWords.length !== 3 || !["-lc","-c"].includes(commandWords[1]!)) return result;
    segments = shellSegments(commandWords[2]!);
    if (!segments || segments.length !== 1) return result;
    commandWords = segments[0]!.words;
  }
  if (commandWords[0]?.split("/").at(-1) === "rtk") {
    commandWords = commandWords.slice(commandWords[1] === "proxy" ? 2 : 1);
  }
  let first = 0;
  while (/^[A-Za-z_][A-Za-z0-9_]*=.*/.test(commandWords[first] ?? "")) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE)=/i.test(commandWords[first]!)) return result;
    first += 1;
  }
  commandWords = commandWords.slice(first);
  {
    const words = commandWords;
    const executable = (commandWords[0] ?? "").split("/").at(-1) ?? "";
    const git = gitVerb(commandWords);

    result.add("workspace_shell");
    if (commandWords.some(arg=>["--help","--version","-V"].includes(arg))) return result;
    if (["ls", "find", "tree"].includes(executable) || git?.verb === "ls-tree") result.add("directory_list");
    if (["rg", "grep", "egrep", "fgrep"].includes(executable) || git?.verb === "grep") {
      if (textSearchScopeMatches(commandWords, scope)) result.add("text_search");
    }
    if (git) {
      const expectedCommit = scope?.git_read?.commit;
      const args = gitRevisionArgs(commandWords, git.index);
      const commitBoundVerb = GIT_COMMIT_VERBS.has(git.verb);
      if (!expectedCommit || (commitBoundVerb &&
          args.some((arg) => arg === expectedCommit || arg.startsWith(expectedCommit + ":")))) {
        result.add("git_read");
      }
    }
  }
  return result;
}

/** Exact command identity, used as an input to (not a substitute for) HEAD verification. */
function isDirectGitCommitCommand(title: string, content: string): boolean {
  if (title.toLowerCase() !== "command_execution") return false;
  let parsed = shellSegments(content.trim());
  if (!parsed || parsed.length !== 1) return false;
  let words = parsed[0]!.words;
  const wrapper = words[0]?.split("/").at(-1);
  if (wrapper && ["sh", "bash", "zsh"].includes(wrapper)) {
    if (words.length !== 3 || !["-lc", "-c"].includes(words[1]!)) return false;
    parsed = shellSegments(words[2]!);
    if (!parsed || parsed.length !== 1) return false;
    words = parsed[0]!.words;
  }
  if (words[0]?.split("/").at(-1) === "rtk") words = words.slice(words[1] === "proxy" ? 2 : 1);
  let first = 0;
  while (/^[A-Za-z_][A-Za-z0-9_]*=.*/.test(words[first] ?? "")) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE)=/i.test(words[first]!)) return false;
    first += 1;
  }
  words = words.slice(first);
  return (words[0]?.split("/").at(-1) ?? "") === "git" && words[1] === "commit";
}

function gitAddTarget(title: string, content: string, expectedPath?: string): string | null {
  if (title.toLowerCase() !== "command_execution") return null;
  const parsed = shellSegments(content.trim());
  if (!parsed || parsed.length !== 1) return null;
  let words = parsed[0]!.words;
  const wrapper = words[0]?.split("/").at(-1);
  if (wrapper && ["sh", "bash", "zsh"].includes(wrapper)) {
    if (words.length !== 3 || !["-lc", "-c"].includes(words[1]!)) return null;
    const inner = shellSegments(words[2]!);
    if (!inner || inner.length !== 1) return null;
    words = inner[0]!.words;
  }
  if (words[0]?.split("/").at(-1) === "rtk") words = words.slice(words[1] === "proxy" ? 2 : 1);
  let first = 0;
  while (/^[A-Za-z_][A-Za-z0-9_]*=.*/.test(words[first] ?? "")) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE)=/i.test(words[first]!)) return null;
    first += 1;
  }
  words = words.slice(first);
  if ((words[0]?.split("/").at(-1) ?? "") !== "git" || words[1] !== "add") return null;
  const pathArgs = words.slice(2);
  if (expectedPath) {
    return pathArgs.length === 2 && pathArgs[0] === "--" && pathArgs[1] === expectedPath ? expectedPath : null;
  }
  return pathArgs.length ? pathArgs.at(-1)! : "*";
}

export function createWorkerOperationProofTracker(
  required: readonly RequiredWorkerOperation[] = [],
  operationScope?: WorkerInputs["operation_scope"],
): WorkerOperationProofTracker {
  return {
    required: new Set(required),
    satisfied: new Set(),
    pending: new Map(),
    pendingByTitle: new Map(),
    serial: 0,
    operationScope,
    gitCommitCommandsSucceeded: 0,
    gitAddCommandSucceeded: false,
    gitAddTargetsSucceeded: new Set(),
    gitWritePermissionDenied: false,
    gitWriteCommandFailed: false,
    gitWriteFailureExitCode: null,
  };
}

function normalizedMeta(event: Pick<NormalizedEvent, "meta">): Record<string, unknown> {
  return event.meta ?? {};
}

function eventCallId(event: Pick<NormalizedEvent, "meta">): string | undefined {
  const meta = normalizedMeta(event);
  const value = meta.callId ?? meta.toolUseId ?? meta.toolCallId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function removePending(tracker: WorkerOperationProofTracker, key: string): PendingOperation | undefined {
  const pending = tracker.pending.get(key);
  if (!pending) return undefined;
  tracker.pending.delete(key);
  const byTitle = tracker.pendingByTitle.get(pending.title);
  if (byTitle) {
    const index = byTitle.indexOf(key);
    if (index >= 0) byTitle.splice(index, 1);
    if (byTitle.length === 0) tracker.pendingByTitle.delete(pending.title);
  }
  return pending;
}

function choosePendingKey(
  tracker: WorkerOperationProofTracker,
  title: string,
  callId?: string,
): string | undefined {
  if (callId) return tracker.pending.has(callId) ? callId : undefined;
  const keys = tracker.pendingByTitle.get(title);
  return keys?.length === 1 ? keys[0] : undefined;
}

function isSuccessfulToolResult(
  event: Pick<NormalizedEvent, "kind" | "title" | "content" | "meta">,
  pending: PendingOperation,
): boolean {
  const meta = normalizedMeta(event);
  if (meta.isError === true || meta.is_error === true || meta.sandboxDenied === true) return false;
  const exitCode = meta.exitCode ?? meta.exit_code;
  if (pending.title === "run_command") {
    if (normalize(event.title ?? "") !== pending.title || meta.status !== "completed") return false;
    const header = /^Command exited with code (-?\d+)\.(?:\r?\n|$)/.exec(event.content);
    return header?.[1] === "0" && (exitCode === undefined || exitCode === 0);
  }
  if (pending.aggregateShell) {
    return normalize(event.title ?? "") === pending.title && !!eventCallId(event) &&
      meta.status === "completed" && exitCode === 0;
  }
  if (pending.title === "command_execution") {
    if (typeof exitCode !== "number") return false;
    if (exitCode === 0) return true;
    return exitCode === 1 && pending.operations.has("text_search") &&
      !/(?:permission denied|no such file|not found|usage:|fatal:|error:)/i.test(event.content);
  }
  if (typeof exitCode === "number") return exitCode === 0;
  const status = typeof meta.status === "string" ? meta.status.toLowerCase() : "";
  return ["completed", "complete", "done", "success", "succeeded"].includes(status);
}

/** Store only tool-operation labels and call identifiers, never command output. */
export function trackWorkerOperationProof(
  tracker: WorkerOperationProofTracker,
  event: Pick<NormalizedEvent, "kind" | "title" | "content" | "meta">,
): void {
  if (tracker.required.size === 0 || !event.title || event.meta?.unverified === true) return;
  const title = normalize(event.title);
  const callId = eventCallId(event);

  if (event.kind === "tool_call") {
    const operations = operationsForTool(event.title, event.content, tracker.operationScope);
    // A correlated compound command proves shell execution only, never an
    // individual Git, file or search operation inside the command chain.
    const aggregateShell = !!callId && tracker.required.has("workspace_shell") &&
      (shellSegments(shellCommand(event))?.length ?? 0) > 1;
    if (aggregateShell) operations.add("workspace_shell");
    const gitCommitCommand = isDirectGitCommitCommand(event.title, event.content);
    const gitAddPath = gitAddTarget(event.title, event.content, tracker.operationScope?.git_commit?.path);
    if (operations.size === 0 && !gitCommitCommand && gitAddPath === null) return;
    tracker.serial += 1;
    const key = callId ?? "call:" + tracker.serial;
    tracker.pending.set(key, { operations, title, aggregateShell, gitCommitCommand, gitAddTarget: gitAddPath });
    const keys = tracker.pendingByTitle.get(title) ?? [];
    keys.push(key);
    tracker.pendingByTitle.set(title, keys);
    while (tracker.pending.size > MAX_PENDING) {
      const oldest = tracker.pending.keys().next().value as string | undefined;
      if (!oldest) break;
      removePending(tracker, oldest);
    }
    return;
  }

  if (event.kind === "error" || event.kind === "tool_result") {
    const key = choosePendingKey(tracker, title, callId);
    if (!key) return;
    const pending = removePending(tracker, key)!;
    if (event.kind === "tool_result") {
      const success = isSuccessfulToolResult(event, pending);
      if (success) {
        for (const operation of pending.operations) tracker.satisfied.add(operation);
        if (pending.gitCommitCommand) tracker.gitCommitCommandsSucceeded += 1;
        if (pending.gitAddTarget !== null) {
          tracker.gitAddCommandSucceeded = true;
          tracker.gitAddTargetsSucceeded.add(pending.gitAddTarget);
        }
      } else if (pending.gitCommitCommand || pending.gitAddTarget !== null) {
        tracker.gitWriteCommandFailed = true;
        const meta = normalizedMeta(event);
        const exitCode = meta.exitCode ?? meta.exit_code;
        tracker.gitWriteFailureExitCode = typeof exitCode === "number" ? exitCode : null;
        if (meta.sandboxDenied === true ||
            /(?:permission denied|operation not permitted|operation not allowed|access is denied|\bEACCES\b|\bEPERM\b)/i.test(event.content)) {
          tracker.gitWritePermissionDenied = true;
        }
      }
    } else if (pending.gitCommitCommand || pending.gitAddTarget !== null) {
      tracker.gitWriteCommandFailed = true;
      if (/(?:permission denied|operation not permitted|operation not allowed|access is denied|\bEACCES\b|\bEPERM\b)/i.test(event.content)) {
        tracker.gitWritePermissionDenied = true;
      }
    }
  }
}

export function missingRequiredWorkerEvidence(
  required: readonly RequiredWorkerOperation[] | undefined,
  events: readonly (Pick<NormalizedEvent, "kind" | "title" | "content"> & {
    meta?: Record<string, unknown> | null;
    meta_json?: string | null;
  })[],
  operationScope?: WorkerInputs["operation_scope"],
): RequiredWorkerOperation[] {
  if (!required?.length) return [];
  const tracker = createWorkerOperationProofTracker(required, operationScope);
  for (const event of events) {
    let meta = event.meta ?? undefined;
    if (!meta && event.meta_json) {
      try { meta = JSON.parse(event.meta_json) as Record<string, unknown>; } catch { meta = undefined; }
    }
    trackWorkerOperationProof(tracker, { ...event, meta });
  }
  return missingTrackedWorkerEvidence(tracker);
}

export function missingTrackedWorkerEvidence(
  tracker: WorkerOperationProofTracker,
): RequiredWorkerOperation[] {
  return [...tracker.required].filter((operation) => !tracker.satisfied.has(operation));
}

export function workerOperationProofSummary(tracker: WorkerOperationProofTracker): {
  required: RequiredWorkerOperation[];
  evidenced: RequiredWorkerOperation[];
  missing: RequiredWorkerOperation[];
} {
  return {
    required: [...tracker.required],
    evidenced: [...tracker.satisfied],
    missing: missingTrackedWorkerEvidence(tracker),
  };
}
