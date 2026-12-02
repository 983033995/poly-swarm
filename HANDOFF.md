# Poly-Swarm 项目交接文档

> **基线声明**：本文档对齐 Poly-Swarm 当前仓库已提交 `HEAD` 基线（`v0.5.0`）；仅描述已合入基线的机制与实代码结构，不将工作树中尚未合入的特性写成已合入。快速上手见 [README](./README.md)，英文说明见 [README.en.md](./README.en.md)，运行细节见 [technical-reference.md](./docs/technical-reference.md)。

---

## 1. 项目定位与当前基线能力

- **核心定位**：面向异构本地编程 CLI（`agy`、`claude-code`、`cursor`、`grok`、`opencode`、`codex`、`qoder`、`codebuddy`、`trae`）及自定义 ACP Agent（`custom:<slug>`）的统一编排与证据链底座——提供共享黑板 `#seq` + `@mention` 门铃唤醒、`git worktree` 隔离写、跨厂商严格只读独立审校、提交绑定 SHA 合并门禁、429/配置故障容灾切换与统一 Trace/用量账本。
- **双宿主与独立看板运行形态**：
  - **Antigravity MCP App**：通过 `pnpm run install-plugin` 安装至 `~/.gemini/config/plugins/poly-swarm/`（同步 `plugin/*`、`README.md`、`dist/server.mjs`、`dist/hook.mjs`、`dist/dashboard.html`、`dist/inline-nodes.html`），在宿主内渲染主对话内联节点卡与侧栏/全局工作台。
  - **Codex 桌面端（macOS）独立服务**：通过 `pnpm run install-codex-plugin` 安装本机 marketplace（`~/.codex/poly-swarm/marketplace/`）并启动用户级 LaunchAgent `com.poly-swarm.codex`（监听 Unix socket 与本地 HTTP `127.0.0.1:18799`），聊天端通过 `--mcp-connect` 桥接，回执返回浏览器面板与工作台链接（`/codex?swarm_id=...`、`/?surface=global`），配合 `dist/codex-inline-nodes.html` 工作。
  - **独立 HTTP 本地看板**：支持通过 `node dist/server.mjs --data-dir <dir> --http-port <port>` 独立启动；仅监听 `127.0.0.1`，复用同一 `PolySwarmEngine`。
  - **安装与热更新边界**：重新构建或执行安装脚本仅更新磁盘产物；**不会**自动让已运行的常驻 LaunchAgent 或宿主进程加载新版代码，需重启对应服务或刷新宿主 MCP Server 后才生效。
- **运行时与核心依赖**：macOS / Node.js（>=22，推荐 26） / `pnpm` / Git / TypeScript / `esbuild` / `node:sqlite`。

---

## 2. 架构与源码地图（`HEAD` 基线）

### 核心目录与模块职责

| 路径 | 核心符号 / 内容 | 职责 |
| :--- | :--- | :--- |
| `src/shared/types.ts` | `BackendId`, `WorkerRole`, `DashboardSnapshot`, `WorkflowDefinition` | 前后端共享类型契约（含 `staff_id`、`company_id`、`projected` 等） |
| `src/shared/role_skills.ts` | `MAX_ROLE_SKILLS`, `READONLY_BUILTIN_IDENTITY_IDS`, `isRoleSkillPath` | 只读内置身份清单与工作区相对 `SKILL.md` 路径校验 |
| `src/shared/avatars.ts` / `build_id.ts` | `STAFF_AVATAR_IDS`, `BUILD_ID` | 员工头像标识与构建版本标识 |
| `src/core/config.ts` | `DEFAULT_ROUTES`, `BUILTIN_REAL_BACKEND_IDS`, `loadPolySwarmConfig` | 能力路由默认链、自定义 ACP 校验、读写 `backends.json`（原子写入 `0600`） |
| `src/core/policy.ts` | `BUILTIN_IDENTITIES`, `resolveDispatchPolicy`, `resolveWorkerDispatch` | 四层加权策略（`builtin`/`global_ui`/`project`/`session`/`worker_explicit`）、16 个内置岗位、只读保护与厂商族推断 |
| `src/core/db.ts` | `PolySwarmDB`, `stripMarkdownCode`, `parseMessageSignals`, `inferMessageTag` | `node:sqlite` WAL + 幂等迁移、共享人才库 `talent.db`、交付与审校状态机 |
| `src/core/engine.ts` | `PolySwarmEngine`, `truncateUtf8Bytes`, `FinishBlockedError` | 核心调度、岗位 `skill_paths` 注入、跨厂商独立审校与 SHA 合并门禁、429 容灾 |
| `src/core/graph.ts` / `routing.ts` | `getDispatchGraph`, 历史证据加权路由 | 协同流向图谱与基于 30 天执行结果的可选历史路由（`historyAwareRouting`） |
| `src/core/approvals.ts` / `agy_accounts.ts` / `pricing.ts` / `terminal_takeover.ts` / `host_conversations.ts` | 审批、多账号目录、费率、接管与宿主会话元数据 | ACP 工具审批桥、AGY 隔离账号公司目录与费率/接管管理 |
| `src/core/worktree.ts` | `WorkspaceManager`, `RollbackReport`, `runGit` | `share`/`branch` 隔离工作树、`.git/info/exclude` 注入、干净分支合并与回滚 |
| `src/core/watchdog.ts` / `workflow.ts` | `StallWatchdog`, `WorkflowRunner` | 零 Token 停滞巡检（尊重 `suppress_wake`）与只读多阶段工作流 |
| `src/core/adapters/*.ts` | `AdapterRegistry`, `REAL_BACKEND_IDS`, `BaseCliAdapter`, `CustomAcpAdapter`, `MockAdapter` | 9 家内置 CLI 适配器 + `custom:<slug>` ACP 桥 + 测试用 `MockAdapter` |
| `src/server/mcp.ts` | `createPolySwarmMcpServer`, `APP_URI`, `INLINE_APP_URI` | 注册 2 个 UI 资源、10 个 Model 工具与 19 个 App-Only 工具 |
| `src/server/http.ts` | `startDashboardHttpServer` | `127.0.0.1` 看板 HTTP 服务：`Host` / `Origin` / `Sec-Fetch-Site`、JSON 校验、写操作 `action_token` |
| `src/server/index.ts` / `codex_socket.ts` / `hook.ts` / `mcp_budget.ts` / `team_actions.ts` | `parseCliFlags`, `bridgeCodexMcp`, `listenForCodexMcp` | CLI 入口（含 `--share-talent`、`--mcp-socket`、`--mcp-connect`）、Codex socket 桥与上下文预算裁剪 |
| `src/ui/*` | `dashboard.ts`, `inline.ts`, `app.ts`, `views_global.ts`, `views_session.ts`, `flow_timeline.ts`, `graph_view.ts`, `markdown.ts`, `mention_picker.ts`, `trace_model.ts` | 中文工作台、全球总控/人才园区/策略视图与内联节点卡，含 `historyBrowsingMode` 只读护栏 |
| `scripts/*` | `build.mjs`, `install-plugin.mjs`, `install-codex-plugin.mjs` | `esbuild` 打包后端、Hook、3 个单文件 HTML、21 个测试入口及双宿主安装脚本 |
| `plugin/*` & `plugin-codex/*` | `plugin.json`, `mcp_config.json`, `hooks.json`, `skills/poly-swarm/SKILL.md` | Antigravity 与 Codex 插件清单、Hook 包装及协调者使用规范 |

---

## 3. MCP 工具与 UI 资源清单（`HEAD`：`10` Model + `19` App-Only + `2` UI 资源）

> 以下统计严格对应当前 `HEAD` 的 [src/server/mcp.ts](./src/server/mcp.ts)。2 个 UI 资源由 [scripts/build.mjs](./scripts/build.mjs) 编译出的 3 个零外链单文件 HTML 承载（`dist/dashboard.html`、`dist/inline-nodes.html`、`dist/codex-inline-nodes.html`），不计入工具数。

- **UI 资源（2 个 `registerAppResource`）**：
  - `ui://poly-swarm/dashboard.html`：侧栏与全局工作台视图。
  - `ui://poly-swarm/inline-nodes.html`：主对话内联节点卡（Codex 模式自动投递内置工作台容器的 `codex-inline-nodes.html`）。
- **模型可用工具（10 个 Model-visible 工具）**：
  1. **工作台与总控入口（2）**：`poly_swarm_open`（绑定当前任务工作台，返回 `projected: true` 瘦快照）、`poly_swarm_hub`（打开全局人才园区与历史总控）。
  2. **派发与收口回执（2）**：`poly_swarm_dispatch`（建群/派发并渲染内联节点卡）、`poly_swarm_recap`（生成持久团队成员胶囊，支持 `finish=true` 收口）。
  3. **生命周期与名册控制（1）**：`poly_swarm`（`backends` / `staff` / `companies` / `create` / `add` / `status` / `switch` / `merge` / `kill` / `channel` / `plan` / `graph` / `policy` / `finish` / `gc` / `retire` / `supersede` / `discard` / `teams` / `attach` / `reopen` / `new_wave`）。
  4. **共享黑板协作（3）**：`poly_board_post`、`poly_board_read`、`poly_board_wait`。
  5. **按需明细与只读工作流（2）**：`poly_worker_inspect`（按需拉取 turns / events / diff，裁剪 `takeover` 与审批预览）、`poly_workflow`（多阶段只读 DAG 工作流）。
- **App-Only 工具（19 个，`visibility: ["app"]`，零主会话上下文消耗）**：
  - **快照与流式水合（4）**：`app_get_dashboard`、`app_focus_worker`、`app_get_worker_detail`、`app_get_turn_events`。
  - **黑板、审批与操作（5）**：`app_board_post`、`app_respond_approval`、`app_worker_action`、`app_team_action`、`app_preferences`。
  - **候选评估、模型与策略（6）**：`app_evaluate_candidates`、`app_list_backend_models`、`app_update_backend_config`、`app_get_dispatch_graph`、`app_get_dispatch_policy`、`app_update_dispatch_policy`。
  - **账号公司、自定义 Agent 与人才名册（4）**：`app_agy_companies`、`app_companies`、`app_custom_agents`、`app_staff_roster`。

---

## 4. CLI 适配器能力矩阵（9 内置 + 自定义 ACP + Mock）

> 本表描述代码内置适配器的调用协议与只读门禁能力，**不再写死本机安装状态或 CLI 版本号**；当前机器真实可用状态与冷却信息以 `backends.json`、`poly_swarm(action="backends")` 或工作台探测为准。

| Backend ID | 协议 / 传参方式 | 严格只读 (`supportsStrictReadonly`) | 会话续接 | 用量统计精度 |
| :--- | :--- | :--- | :--- | :--- |
| `agy` | `headless_cli`（`-p --output-format stream-json`） | **是**（`--mode plan`） | `--conversation <id>` | `exact` 或回退 `estimated` |
| `claude-code` | `headless_cli`（`-p --output-format stream-json --verbose`） | **否**（拦截出任 `verifier`/`researcher` 及只读工作流） | `--resume <id>` | `exact` |
| `cursor` | `headless_cli`（`-p --output-format stream-json --stream-partial-output`） | **是**（`--mode ask --sandbox enabled --trust --workspace`） | `--resume <id>` | `hook` 或回退 `estimated` |
| `grok` | `headless_cli`（`-p --output-format streaming-json --cwd --no-subagents`） | **是**（`--permission-mode plan`） | `-r <id>` | `exact` 或 `estimated` |
| `opencode` | `headless_cli`（`run --format json --thinking`） | **否**（拦截出任 `verifier`/`researcher` 及只读工作流） | `-s <id>` | `exact` |
| `codex` | `headless_cli`（`exec --json -C`，Prompt 经 `stdin` `-` 传入） | **是**（`-s read-only`；续接 `-c sandbox_mode="read-only"`） | `exec resume <id> ... -` | `exact` |
| `qoder` | `headless_cli`（`-p -w <cwd> -o stream-json`） | **是**（`--permission-mode dont_ask --disallowed-tools Write,Edit,MultiEdit,NotebookEdit`） | `-r <id>` | `estimated` |
| `codebuddy` | `headless_cli`（`-p --output-format stream-json --verbose`） | **是**（`--permission-mode plan`） | `-r <id>` | `exact` 或 `estimated` |
| `trae` | `headless_cli`（`exec --json -C`，Prompt 经 `stdin` `-` 传入） | **是**（`-s read-only`；续接 `-c sandbox_mode="read-only"`） | `exec resume <id> ... -` | `exact` |
| `custom:<slug>` | `acp`（经 `customAgents` 注册 `acp_stdio`） | **按声明**：默认 `false`，仅显式配置 `supports_strict_readonly: true` 时允许只读/审校 | `acp` 会话恢复 | `exact` |
| `mock` | 进程内测试桩 | **是**（仅测试用途，不可作跨厂商审校证据） | 是 | `exact` |

- **安全边界提醒**：`claude-code`、`opencode` 当前**不可**承担严格只读角色；注册自定义 `custom:<slug>` ACP **不等于**已具备严格只读能力；项目级（L3）与会话级（L4）配置严禁定义 `customAgents` 或覆写 `command`/`args`/`extraArgs`/`env`/`protocol`。

---

## 5. 四层策略、内置岗位与 `skill_paths` 配置规范

### 四层加权与 16 个内置身份

- **策略层叠权重**：`builtin (100) → global_ui (200) → project (300) → session (400) → worker_explicit (500)`。项目级配置文件读取 `<repoRoot>/.poly-swarm/config.json`（兼容读取旧路径 `.poly-swarm.json`）。
- **16 个内置身份**（默认均不预设 `skill_paths`，均保持 `【角色定位】【核心职责与方法】【边界禁令】【交付标准】` 四段式结构）：
  - **只读类（8 个，L3/L4 不可降级为可写角色）**：`architect`、`tech-lead`、`product-analyst`、`researcher`（以上 `researcher`）；`verifier`、`sec-auditor`、`perf-reviewer`、`qa-challenger`（以上 `verifier`，默认 `require_cross_vendor: true`）。
  - **隔离写类（6 个，默认 `workspace_mode: "share"`）**：`author`、`backend-author`、`frontend-author`、`refactor-specialist`、`test-engineer`、`devops-sre`。
  - **协同类（2 个，默认 `workspace_mode: "inherit"`）**：`enterprise-worker`、`worker`。
- **关键岗位契约与运行边界**：
  - `architect`、`verifier`、`qa-challenger`、`sec-auditor`、`enterprise-worker` 五个岗位已强化证据边界与回包合同：缺失关键输入或必需证据时以 `[blocked]` 开头列出缺项与解除条件，禁止猜测放行；正式提交审校在证据充分时第一行写 `[review_pass] commit: <完整 SHA>` 或 `[review_fail] commit: <完整 SHA>` 且全文仅标一个被审 commit 对象；`sec-auditor` 采用「信任边界 → 源码校验/授权定位 → 反证与可达性定级」防御性静态三步；`enterprise-worker` 纯漂移核对仅输出实质差异与位置证据（完整覆盖且无差异时才报告未发现漂移）。
  - **运行时提示边界**：岗位文案仅作为规则约束，**不改变** `role` 与适配器底层权限；身份提示词在首轮或切换交接时注入，不能假定历史会话已隔离或旧续接轮次已读到新版模板。

### `.poly-swarm/config.json` 岗位 `skill_paths` 推荐配置示例（示意）

> 以下为项目级 `.poly-swarm/config.json` 的**示意配置**。`skill_paths` 必须是**相对成员实际分配工作区**的 `SKILL.md` 路径（禁止绝对路径、`..`、`file://` 或换行，最多 12 条）；若成员运行在 `share`/`branch` 隔离工作树中，目标工作树内也须存在对应文件。该配置仅在每轮提示员工按需读取，**不**自动安装 Skill，也**不**赋予或扩大 CLI 工具与文件权限。

```json
{
  "identities": {
    "architect": {
      "skill_paths": [
        ".agents/skills/spec-driven-development/SKILL.md",
        ".agents/skills/planning-and-task-breakdown/SKILL.md"
      ]
    },
    "author": {
      "skill_paths": [
        ".agents/skills/test-driven-development/SKILL.md",
        ".agents/skills/debugging-and-error-recovery/SKILL.md"
      ]
    },
    "verifier": {
      "skill_paths": [
        ".agents/skills/code-review-and-quality/SKILL.md"
      ]
    },
    "enterprise-worker": {
      "skill_paths": [
        ".agents/skills/egm-drift-report/SKILL.md"
      ]
    }
  }
}
```

---

## 6. 人才园区、账号公司与跨厂商 SHA 合并门禁

### 人才园区与 `--share-talent` 隔离模型

- **概念区分**：
  - `staff_id`：人才园区中的员工档案 ID（支持 `poly_swarm(action="staff")` 列表查看并在派发时按 `staff_id` 点名）。
  - `role`：执行角色与读写权限边界（`author` / `verifier` / `researcher` / `worker`）。
  - `capability`：调度专长，用于能力默认路由与后备候选排序。
  - `identity_id`：绑定同权限角色下的岗位身份模板及 `skill_paths`。
  - `company_id`：已注册的账号公司（支持 `poly_swarm(action="companies")` 查看并按 `company_id` 定向派发）；AGY 已保存登录可注册为独立公司并隔离查询目录，查询失败时直接报错而不以其他账号目录顶替。
- **双宿主共享边界（`--share-talent`）**：启用 `--share-talent` 的宿主进程通过 `~/.poly-swarm/talent.db` 共享员工档案与账号公司配置；任务历史、黑板群聊、用量账本、CLI 凭据与本地服务配置仍按宿主各自保留。
- **统计口径边界**：`staff` 与工牌展示的轮次计数及平均耗时仅反映当前服务数据库观测到的执行事件，**不等于**代码验收率或质量评分。

### 提交绑定的跨厂商 SHA 审校门禁（现有机制）

- **默认启用**：`requireIndependentReviewForMerge !== false`（仅人类在 `backends.json` 显式设为 `false` 并重启才回退旧手动合并路径）。
- **合并前强校验（覆盖 MCP / HTTP / 工作台入口）**：
  1. 存在对应作者的独立审校员（`review_of` 绑定或命中目标）且最新交付审校为 `[review_pass]`；
  2. 该审校记录来自真实完成的 `strict-readonly` 审校轮次（`mode === "readonly"`、`status === "completed"`、`error_kind === "none"`、非 `mock` 且适配器 `supportsStrictReadonly === true`）；
  3. 审校者使用的后端及可识别模型厂商族同时独立于作者及作者历史写轮次；
  4. 审校正文经 `reviewedCommit` 唯一解析出有效 SHA，且与作者干净隔离工作树当前 `HEAD`（完整 40/64 位 SHA）一致；
  5. 在 Git 开始合并前再次同步复核最新审校与作者状态未变化。
- **关键已知边界**：
  - `listLatestDeliverableReviews` 仅筛选 `review_pass` 与 `review_fail` 作为最新交付裁决；**`[blocked]` 不会自动撤销同一 SHA 的旧 `[review_pass]` 记录**。因此当审校员因证据不足或条件受限回报 `[blocked]` 时，协调者必须人工暂缓合并，待补齐条件并完成新审校后再合入。
  - 该门禁校验的是已记录的审校来源、厂商独立性与 Git 提交对象一致性，不能替代自动化测试或保证语义上无遗漏。

---

## 7. 关键工程约束与开发命令

1. **严禁 `console.log`**：MCP 运行在 `stdio` 上，服务端代码（`src/core/`、`src/server/`）日志统一使用 `console.error`。
2. **MCP SDK 版本锁定**：保持 `@modelcontextprotocol/server@^2.4.0`、`@modelcontextprotocol/core@^2.4.0`、`@modelcontextprotocol/ext-apps@^2.0.4`、`zod@^4.6.0`。
3. **Node `node:sqlite` 与打包约束**：`esbuild` 打包保持 `external: ["node:*"]` 并注入 `createRequire` banner；`DatabaseSync` 返回行须经 `{ ...row }` 规整；表结构变更须在 `init()` 中幂等迁移。
4. **单文件 HTML 与前端生命周期铁律**：`scripts/build.mjs` 将前端编译为零外链内联 HTML（IIFE）；`app.ts` 与 `inline.ts` 必须在 `await app.connect()` **之前**注册 `ontoolinput`、`ontoolresult`、`onhostcontextchanged`；所有动态内容写入 DOM 前必须转义；收到 `projected: true` 瘦快照后由工作台通过 `app_get_dashboard` 水合。
5. **独立 Git 边界**：仅在当前仓库目录内执行 `git` 操作；严禁触碰外层父仓库或手改 `~/.gemini/config/config.json`。
6. **测试红线**：`pnpm test` 必须 100% 使用 `MockAdapter`、临时目录或本地假脚本，严禁调用外部付费推理或探测认证接口。

### 常用开发、构建与测试命令

```bash
pnpm run typecheck           # TypeScript 严格类型检查（tsc --noEmit）
pnpm run build               # 产出 dist/server.mjs、dist/hook.mjs 与 3 个单文件 HTML
pnpm test                    # 编译并运行 tests/*.test.ts 全量 21 个测试套件
pnpm run install-plugin      # 构建并安装至 Antigravity 插件目录
pnpm run install-codex-plugin # 构建并安装至 Codex 本机 marketplace 与 LaunchAgent（macOS）
```

> 说明：早期记录的 “9 套件 / 44 项” 仅为 v0.5.0 第一批基线快照，当前仓库已扩展至 `tests/*.test.ts` 共 **21** 个测试入口文件；具体测试项计数以每次运行 `pnpm test` 的实际输出为准。

---

## 8. 下一阶段事项与明确 Non-Goals

1. **开发中 / 尚未合入基线项**：
   - 定时 / 定期排班能力（如工作树开发中特性 `poly_swarm_schedule`）尚未进入当前 `HEAD` 基线；合入后再更新 MCP 工具计数、预览/触发契约与审校联动说明。
2. **持续演进方向**：
   - 评估仍走命令行 `argv` 传参的 CLI 适配器向 `stdin` 或文件传参迁移的兼容性，并继续完善 Hook 用量隔离校验。
   - 在真实多端协作任务中持续验证 `historyAwareRouting` 统计准确性与容灾切换行为。
3. **明确 Non-Goals**：
   - 不在 UI 侧栏复刻第二套完整派发/建群控制台（写控制面统一经由 MCP 工具与严格校验接口）。
   - 不复刻宿主原生 DAG 编排器，不为本地 `127.0.0.1` HTTP 看板引入外部账号登录体系。
