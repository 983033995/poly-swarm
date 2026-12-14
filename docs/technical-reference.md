# Poly Swarm technical reference

[简体中文](../README.md) · [English](../README.en.md)

Heterogeneous CLI multi-agent orchestrator and Antigravity MCP App. For v0.6 Team Flow, see the [README](../README.en.md#team-flow-in-v06).

## Supported CLI Backends

- `codex` (OpenAI Codex CLI — prompt delivered via `stdin`, strict readonly `sandbox_mode="read-only"` on new & resumed turns)
- `cursor` (`cursor-agent` — `--trust --workspace`, readonly `--mode ask`)
- `grok` (Grok Build CLI — readonly `--permission-mode dontAsk` and `--sandbox read-only`)
- `opencode` (OpenCode CLI — write/fanout usage; blocked from strict readonly `verifier`/`researcher` roles)
- `codebuddy` (CodeBuddy / WorkBuddy CLI — headless readonly `dontAsk` with disallowed write tools and strict MCP configuration; ACP uses the approval bridge)
- `agy` (Antigravity CLI — readonly `--mode plan`)
- `qoder` (`qodercli` — readonly `--permission-mode dont_ask` + disallowed write tools)
- `trae` (Trae CLI — strict readonly enforcement `supportsStrictReadonly=true`; eligible for `verifier`/`researcher`)
- `claude-code` is registered but not eligible for strict readonly seats. Custom `custom:<slug>` ACP backends require an explicitly configured capability; registration itself does not certify readonly enforcement.

## Key Capabilities

- **Dispatch, Workbench & Recap**: Manual dispatch and recap can render inline or link to the workbench. To open an exact task pass its `swarm_id`. The session workbench has **工作台 / 流程 / 群聊 / 人力**; the workbench links directly to delivery evidence, and the global hub holds account, employee and history settings.
- **Automatic Assignment**: [`poly_swarm_schedule`](staff-scheduling.md) supports a preview without starting workers and requires eligible employees with explicit company bindings. A completed CLI turn does not imply an accepted delivery.
- **Commit Capability Calibration**: Only after a user explicitly requests it, call the local `poly_swarm` tool with `action: "calibrate_commit_capability"`, an explicit `swarm_id` already bound to the host conversation, a registered `staff_id`, and `workspace_mode: "branch"` or `"share"`. Example:

  ```json
  {"action":"calibrate_commit_capability","swarm_id":"<bound-swarm-id>","staff_id":"<registered-seat-id>","workspace_mode":"branch"}
  ```

  Calibration invokes the selected real CLI/model for a new turn and, only after a verified first commit, a resumed turn; it may consume provider quota. The engine creates a synthetic seed and synthetic files under its managed workspace parent rather than cloning project contents. It records evidence only from the actual adapter tool events, successful command result, verified parent/child commit IDs, and clean isolated checkout. A final-answer claim or an untracked file is not a commit proof. The record is local, expires after 24 hours, and matches only the exact host, service/adapter build, CLI binary, seat configuration, repository scope, session lifecycle, and Git-write topology. No request-supplied context or JSON receipt can create a qualification.

  `branch` calibration places a synthetic repository under `.poly-swarm/clones` with its `.git` directory inside the assigned workspace; the production branch mode uses an isolated local clone. `share` uses a linked worktree whose Git metadata is outside the workspace; it is not granted an extra write mount, so calibration returns unsupported until an equivalent safe proof is available. A denied/inconclusive run is not retried automatically. Dispatches that explicitly require `git_commit` are blocked before any paid worker turn unless a fresh exact-context qualification exists.
  Qualifications expire after 24 hours at most. Restarting the service, changing the CLI or its effective configuration, or changing the checked repository or sandbox layout requires a new calibration. A new-session pass alone does not authorize resumed sessions.

  CodeBuddy `branch` authors use the headless CLI with `dontAsk`, strict MCP configuration and the native sandbox enabled for calibration, dispatch and follow-ups. Unsandboxed fallback and blanket shell auto-approval are disabled. Use native Write/Edit, then separate `git add -- <paths>` and `git commit -m <message>` calls. ACP and extra CLI arguments are not supported for this mode. Only matching top-level call IDs and structured results can prove execution. A sandbox denial takes precedence over a later success. The engine also verifies Git history and checkout cleanliness. A reviewer such as Grok receives the exact committed patch even when the author's isolated object is absent from the review checkout.

  AGY shell evidence alone cannot certify an isolated Git commit. Calibration returns `unsupported` before launching the writer, without switching accounts or skipping approvals. Use a qualified branch author for formal delivery, or keep a draft for later handoff.

- **Lean Model Payloads**: `poly_swarm_open`, `poly_swarm_dispatch`, and `poly_swarm_recap` return projected summaries (`projected: true`) to keep main coordinator context lean; UI views hydrate full snapshots via app-only `app_get_dashboard`.
- **Readonly History Browsing & Hard Isolation**: Inspecting past sessions enforces UI write-locks across board posting, follow-ups, worker actions, global settings, and chat handoff. `WorkflowRunner` runs all steps through the global concurrency pool with sibling abort on failure and restricts steps to readonly mode in `v0.5`.
- **Local HTTP Dashboard Security**: Optional `--http-port` mode binds strictly to `127.0.0.1` and enforces `Host` / `Origin` / `Sec-Fetch-Site` checks, mandatory `application/json` on all `POST` requests (including chunked), and strict backend enum validation.

## Optional evidence-aware routing

Set `"historyAwareRouting": true` in the local service's `backends.json` and restart to enable project-local historical routing for automatically chosen backends (including eligible fallback candidates). Default is off. Explicit CLI, employee and ordered identity preferences remain authoritative. After the existing health, cooldown, readonly and independence gates, compare exact requested backend/model/effort, capability and execution mode using terminal outcomes from the past 30 days (at most 30 observations per profile, latest per seat). Unknown and undersampled profiles retain their original priority slots; only profiles with at least five distinct seats are ranked. Candidate diagnostics explain the evidence. This is execution reliability, not a measure of accepted code or task quality; workflow-only turns and cancelled turns do not contribute.

## Commands

```bash
pnpm run typecheck
pnpm run build
pnpm test
pnpm run install-plugin
```

Optional standalone HTTP dashboard mode:

```bash
node dist/server.mjs --data-dir ~/.poly-swarm/data --http-port 8799
```

Optional backend override config: `~/.poly-swarm/backends.json`.

## 员工权限与岗位 Skill

内置 16 个岗位身份模版，均带四段式中文 `system_prompt`（角色定位 / 核心职责与方法 / 边界禁令 / 交付标准）：

- **只读类（8）**：`architect`（架构设计师）、`tech-lead`（技术负责人）、`product-analyst`（产品需求分析师）、`researcher`（代码调研员）、`verifier`（跨厂商审校官）、`sec-auditor`（安全与红队审计官）、`perf-reviewer`（性能与并发评审专家）、`qa-challenger`（QA 验收与反例挑战官）。项目级/会话级策略不可将其降级为可写角色。
- **隔离写类（6）**：`author`（全栈核心开发）、`backend-author`（后端与分布式工程师）、`frontend-author`（前端与交互工程师）、`refactor-specialist`（重构与代码整洁专家）、`test-engineer`（测试开发工程师 SDET）、`devops-sre`（构建与基础设施工程师），默认 `workspace_mode="share"` 独立工作树。
- **协同类（2）**：`enterprise-worker`（企业规范与文档专员）、`worker`（高并发扇出执行员），默认 `workspace_mode="inherit"`。

在 **人才园区 → 立体工牌馆**，用「默认执行权限」选择只读或可写模式；
「调度专长」只用于自动路由与后备选择。员工绑定的 CLI 仍按自己的配置、账号、
工作区与权限模式加载工具；Poly Swarm 不同步主会话的 MCP 或 Skill。

在 **岗位身份模板 → 编辑 → 岗位 Skill**，每行填写一个工作区相对路径，
例如 `.agents/skills/code-review/SKILL.md`。员工可以绑定同一权限角色下的模板；
未绑定时使用执行角色对应的模板。每轮任务会提示员工按需用自己的工具读取这些文件。
文件须存在于该员工的实际工作区；独立 Git 工作树也要包含对应文件。此配置不安装 Skill，
不禁用 CLI 原有工具，也不为 Skill 内的命令或 MCP 扩权。全局配置按服务存放，项目配置
可为同一模板覆盖列表。

## Employee execution history

New dispatches resolved to a Talent Park employee persist the stable `staff_id` on the worker seat. Renames and fallback CLI switches do not change the dispatch attribution. Old or ad hoc workers are left unattributed rather than guessed by name. Talent Park cards show attributed assignments and completed/failed turns. `poly_swarm(action="staff")` additionally exposes cancelled/running turns and average completed duration from the current service database. These are execution metrics, not task acceptance rates or model quality rankings; Antigravity and Codex keep separate task histories even when they share roster profiles. Employee attribution itself does not change routing decisions.

## Codex desktop workbench

On macOS with the Codex CLI and Node.js installed, run `pnpm run install-codex-plugin`.
This installs **Poly Swarm** from the **Poly Swarm Local** marketplace in Codex.
Start a new chat and use `@Poly Swarm`. The default prompts in the plugin open
either the global hub or the workbench for that chat.

- **Dispatch:** ask Poly Swarm in the chat to dispatch its CLI members. The chat
  records the task ID, members, backends, and a link to the right-side workbench.
- **Reopen:** click the card's **打开工作台** button to expand that task's
  workbench beside the chat. The receipt link opens the same task in the
  browser. You can also ask to open this chat's workbench. Opening a task does
  not rerun it.
- **Configure:** use `@Poly Swarm` → “打开 Poly Swarm 总控” to open the existing
  HR campus, provider settings, rules, preferences, and project history. The
  global hub is also at `http://127.0.0.1:18799/?surface=global`.

The installer starts `com.poly-swarm.codex` as a per-user macOS LaunchAgent.
It owns the workers, SQLite data, and loopback workbench. Codex connects over a
private Unix socket through the plugin's STDIO bridge. Closing a chat only
disconnects that bridge. The installer reuses `~/.codex/poly-swarm/data` and
`backends.json` and leaves a live service running when reinstalling; updated
server code loads on the service's next start. If you previously added a manual
`poly-swarm` MCP entry, remove that entry after confirming the plugin works, so
Codex doesn't expose two copies of the same tools.

If the Codex worker's model provider requires a variable such as
`CLIPROXY_API_KEY`, configure `backends.codex.envFiles.CLIPROXY_API_KEY` in
the LaunchAgent's `backends.json` with an absolute path to an owner-only
(mode `0600`) file containing the value on one line. The launcher reads the
file for each Codex worker turn and passes its value to that CLI process.
The LaunchAgent does not inherit variables from a Codex chat or terminal.

External CLI members are shown in the Poly Swarm workbench. The chat receipt
and link work without host support for an inline MCP App. Antigravity's MCP App
and installer remain separate.

On the same macOS user account, both installed plugins share the Talent Park's
employee profiles and Antigravity account companies in `~/.poly-swarm/talent.db`.
Reopen both plugin services after updating; on first start the shared store
imports the saved records from both hosts, leaving their original databases
intact. If the same ID has different saved settings, startup reports the
conflict rather than replacing a record. Tasks, chats, usage history, CLI
settings and credentials retain their existing storage.

In **人才园区 → 外包公司 → 添加账号公司**, select one or more accounts saved
by the macOS Antigravity Account Switch plugin. Each account becomes a
company with its own name, switch, defaults and Poly Swarm usage. In the
employee editor, choose that company under **所属外包公司**.
The company and employee editor query the model catalog using that company's
isolated sign-in. A failed lookup shows an error instead of another account's
models or the static catalog.
Use `poly_swarm(action="staff")` to dispatch by `staff_id`, or
`poly_swarm(action="companies")` to dispatch directly by `company_id`.
Migrated employees retain their selected account. Unbound employees retain
the legacy local sign-in. Changing an employee's company affects new
dispatches only; an existing task will not switch accounts.


## Reviewed merge gate

Editing a file, creating a Git commit, and merging a reviewed commit are separate operations. A draft can be useful even if the author's CLI cannot commit. Codex starts without persisting project trust on the user's behalf. Neither Codex nor Trae grants write access to a common Git directory merely because a linked checkout points to it. New managed `branch` clones copy Git objects instead of hard-linking the source repository's files; existing checkouts are not rewritten.

If the CLI cannot create the Git index lock, keep the author's working tree and inspect the draft in the delivery panel. A successful CLI exit does not cancel an explicit blocker in its final reply. The coordinator can take over the draft or assign a separately qualified author. Review starts only after there is a submitted commit; one-time tool approval in the dashboard cannot grant filesystem access denied by the operating system.

New and existing installations default to requiring independently reviewed code before any Poly Swarm merge (MCP, HTTP, workbench). The verifier must be assigned to the author's `review_of`, complete a strict-readonly turn, use a different backend/model vendor family from the author and recorded write turns, and return `[review_pass] commit: <full SHA>`. The author must commit changes before review. The runtime resolves and validates the SHA, checks the clean author worktree, and merges that exact object. A failed, stale, ambiguous or unattested review blocks merging, even if the caller supplies an expected SHA.

The gate confirms recorded review provenance and Git identity; it does not guarantee reviewer correctness or replace tests. Reviews must carry the full 40/64-character SHA. Vendor-family identification follows the configured/reported model heuristic; unknown models and automatic routing aliases cannot prove independence. The latest review and author state are checked again synchronously immediately before Git starts merging. A review withdrawn after Git starts is outside this gate's authorization boundary. For legacy manual workflows only, a human can explicitly set `"requireIndependentReviewForMerge": false` in the service's `backends.json` and restart. This restores the previous merge path; use the default for safety.

Formal Grok and AGY reviews receive the complete Git diff for the pinned revision (up to 24 KiB). If Poly Swarm cannot produce the complete diff, the review is blocked. Grok formal reviews turn off the CLI's built-in memory and web search and are instructed to use the supplied evidence. External MCP servers may still be visible in Grok; the CLI's `dontAsk` policy still governs access. Author-reported test results are not treated as independently verified evidence.

## Seat branches and cleanup

A worker’s `[done]` is a delivery, not permission to merge. Ordinary waves can reuse an author for several deliveries. Review and merge the approved SHA into the wave’s **actual target branch**, then call `finish` after the last delivery. Clean worktrees are collected by default. `skip_gc` defers cleanup; it does not authorize discarding changes.

`poly_development_plan` runs have a dedicated wave. Only after verification and explicit confirmation of the candidate does the engine persist `merged`, release the plan lock, and attempt to close that wave. It checks the wave generation, candidate, author tips, seat bindings and outstanding work again. It never cancels a concurrent task to collect a workspace. The receipt distinguishes merge success from cleanup:

- `clean`: the isolated workspaces were collected; the candidate ref and review history remain.
- `finish_required`: the wave is still open. Inspect outstanding work before explicitly finishing; do not repeat the merge.
- `pending_manual`: inspect `swarm.gc_pending_json`, resolve the reported blocker, then use the workbench’s **安全清理工作区** or `poly_swarm(action="gc", swarm_id=..., name=...)` for a single seat. GC is not a merge or a discard.

A linked checkout and its branch are separate Git resources. A retry without a checkout requires a previously recorded tip, a matching managed path, no conflicting registration, and proof of containment in the target (or an explicit discard of that tip). A changed tip or a lock leaves a pending receipt. No repository-wide worktree pruning is performed. An isolated clone transfers commits, not branch ownership: cleanup does not remove a same-named primary branch.
