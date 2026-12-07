# Poly Swarm

**在原有聊天里，把一次代码改动交给多款本机官方 CLI 协作：隔离写代码、跨厂商严格只读审校、绑定完整 Git SHA 再确认合入。**

[![License: MIT](https://img.shields.io/badge/License-MIT-orange.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22%20(recommended%2026)-46a768.svg)](package.json)
[![Platform](https://img.shields.io/badge/Platform-macOS%20(primary)-5ba4c9.svg)](docs/technical-reference.md)
[![MCP Apps](https://img.shields.io/badge/MCP-Apps%20%2B%20ACP-c86432.svg)](docs/technical-reference.md)

[English](README.en.md) · [快速上手](#快速上手) · [支持的 CLI](#cli-适配器与只读门禁矩阵) · [v0.6 团队流程](#v06-团队流程) · [参与贡献](CONTRIBUTING.md)

![Poly Swarm 工作台：成员席位、状态和单轮执行记录](docs/media/workbench.png)

*实际工作台。画面使用项目验收案例的脱敏记录。*

---

## 为什么做它

1. **在任务层聚合官方 CLI，而非协议反代**：API 网关能统一请求，但会丢掉官方 App/CLI 自带的原生工具链、沙箱、缓存和合规风控边界。Poly Swarm 在任务层调度你本机已登录的官方 CLI，各家继续使用各自的登录态、模型清单、权限边界与套餐额度。
2. **让强模型统筹低成本/免费 CLI 干重活**：在一个主对话内由强脑负责方案、分解和把关，将实现、局部修复或只读调研派发给高性价比或免费额度 CLI。
3. **项目工作群协作与随时插话**：在主会话旁提供可回放的共享黑板与工作台，展示 `#seq` 引用、文件差异和耗时分布，负责人可随时作为第三方插话纠偏。
4. **避免单一模型自我欺骗**：作者在独立 `git worktree` 中提交干净 Commit；审校由支持严格只读的另一厂商后端独立复核完整累计差异，合入前由服务端重新校验审校来源、厂商独立性与完整 40/64 位 Git SHA。

---

把新需求交给 Poly Swarm，聊天先判断要交代码改动还是调研结论，再用 `poly_workflow_route` 预览并在授权范围内执行。同一个团队可在**全局 HR → 团队架构 → 交付工作流**分别设置多套预置，包括启停、岗位和验收。 工作台首屏显示成员席位图；「流程 → 本次交付」显示选择依据和交付结果。研发沿用隔离工作树及独立审校，分析调研和业务决策走严格只读。文章和短视频仍可预览。见[通用工作流方案](docs/general-workflow-routing-proposal.md)。

研发需求需要多人协作时，在「流程 → 本次交付」打开 **多人研发分工**。调度者给每个子任务选择执行员工，填写改动范围和依赖，再按交付分配审核员。互不依赖的任务可并行；必需审核全过才进入内部集成。整体审核和验收记录都对应同一个候选 SHA 后，才允许确认合入。简单改动仍可沿用原单执行流程。聊天也可使用 `poly_development_plan`。

## 核心能力

| 能力维度 | Poly Swarm 怎么做 |
| :--- | :--- |
| **原聊天内嵌工作台** | 通过 MCP Apps（Antigravity）或本机插件/看板（Codex、WorkBuddy、独立浏览器）把团队状态、群聊、轨迹和差异聚合在一起，同时使用 `projected: true` 瘦快照保护主对话上下文。 |
| **Git worktree 隔离与 SHA 合入门禁** | 写作者默认运行在独立 `share` / `branch` 工作树中；合并前服务端硬校验：**已提交干净 HEAD + 严格只读独立审校轮次 + 跨厂商独立性 + `[review_pass] commit: <完整 SHA>`**。 |
| **按任务自动调度与多账号隔离** | 支持 `economy`（省用量）、`rigorous`（严谨）、`auto` 策略及 `preview: true` 零成本预演；支持多 Antigravity 隔离账号绑定与自定义 ACP 后端（`custom:<slug>`）。 |
| **跨宿主共享与诊断基线** | 通过 `--share-talent` 在 `~/.poly-swarm/talent.db` 共享员工名册与账号配置；附带双宿主只读耗时与返修诊断脚本（`scripts/task-timing-report.mjs`）。 |

> **真实协作案例**：在一次项目级发布验收中，最后一轮由 AGY、CodeBuddy、Codex、Cursor 和 Grok 协同执行，9 名成员共完成 17 轮：实现、独立复核、退回与交接证据全部留存在工作台。数字仅作协作规模参考，不代表通用基准。

---

## 快速上手

当前从源码运行，推荐 **macOS、Node.js >= 22（推荐 26）、`pnpm`、Git**，以及至少两家不同厂商的已登录本地 CLI（用于实现与跨厂商独立审校）。

```bash
git clone https://github.com/983033995/poly-swarm.git
cd poly-swarm
pnpm install --frozen-lockfile
```

| 接入宿主 / 运行模式 | 安装命令 | 使用方式 |
| :--- | :--- | :--- |
| **Antigravity (MCP App)** | `pnpm run install-plugin` | 重启 Antigravity 加载插件，在聊天中让 Poly Swarm 检查可用后端或打开工作台（主对话内嵌卡片 + 侧栏/全局总控）。 |
| **Codex 桌面端（macOS）** | `pnpm run install-codex-plugin` | 启动本机 LaunchAgent 并安装至 **Poly Swarm Local** 市场；新聊天使用 `@Poly Swarm` 派发成员或通过回执链接打开面板。 |
| **WorkBuddy（macOS）** | `pnpm run install-workbuddy-plugin` | 通过 `--share-talent` 共享同一套员工与账号名册，并监听独立本地端口接入看板。 |
| **独立本地浏览器看板** | `pnpm run build` | 运行 `node dist/server.mjs --data-dir ~/.poly-swarm/data --http-port 8799`，打开 `http://127.0.0.1:8799`（仅监听 `127.0.0.1`）。 |

### 一条零成本预览指令（先试再派）

```text
用 Poly Swarm 只预览当前仓库的自动分配：如果要修一个小问题，
能否配齐独立作者和跨厂商只读审校员？说明下一步，不要启动成员。
```

更多说明：
- 自动调度规则：[docs/staff-scheduling.md](docs/staff-scheduling.md)
- 完整技术参考：[docs/technical-reference.md](docs/technical-reference.md)
- 返修与耗时诊断：[docs/dispatch-review-diagnosis.md](docs/dispatch-review-diagnosis.md) · [docs/task-timing-diagnostics.md](docs/task-timing-diagnostics.md)

---

## CLI 适配器与只读门禁矩阵

> 各 CLI 仍受各自厂商登录态、条款与套餐额度约束；不支持严格只读的后端会在服务端被禁止担任 `verifier` / `researcher` 或只读 `poly_workflow` 步骤。

| Backend ID | 协议 | 严格只读 (`supportsStrictReadonly`) | 会话续接 |
| :--- | :--- | :---: | :--- |
| `codex` | `headless_cli`（`stdin` 传 Prompt） | **支持**（`-s read-only`） | `exec resume` |
| `agy` | `headless_cli`（`stream-json`） | **支持**（`--mode plan`） | `--conversation` |
| `cursor` | `headless_cli`（`stream-json`） | **支持**（`--mode ask --sandbox enabled`） | `--resume` |
| `grok` | `headless_cli`（`streaming-json`） | **支持**（`--permission-mode plan`） | `-r` |
| `codebuddy` | `headless_cli` / ACP | **支持**（`--permission-mode plan` / 审批桥） | `-r` |
| `qoder` | `headless_cli`（`stream-json`） | **支持**（`--permission-mode dont_ask` + 工具禁用） | `-r` |
| `trae` | `headless_cli`（`stdin` 传 Prompt） | **支持**（`-s read-only`） | `exec resume` |
| `claude-code` | `headless_cli`（`stream-json`） | **不支持**（禁止任审校/只读） | `--resume` |
| `opencode` | `headless_cli`（`run --format json`） | **不支持**（禁止任审校/只读） | `-s` |
| `custom:<slug>` | `acp`（`acp_stdio`） | **按显式声明**（默认 `false`） | ACP 会话恢复 |

---

## v0.6 团队流程

打开「人才园区 → 团队架构」，为联合定案、执行和正式审校拖入首选与替补工牌。启用流程后，会按任务档位优先选用这些席位；关闭后沿用原调度。跨宿主共享配置需要 `--share-talent`。正式写任务仍需要已绑定有效公司的作者和跨厂商严格只读审校员。

群聊中可以排队发送新指令，也可以立即中止正在执行的成员并改派。黑板可预览工作区内的图片；交付区显示提交 SHA、审校阻断及提交漂移。

[设计蓝图](docs/next-iteration-plan.md) · [双宿主真实交付验收口径](docs/review-iteration.md)。本地 Mock 测试不能证明真实交付耗时已改善。

---

## 开发、测试与贡献

```bash
pnpm run typecheck
pnpm run build
pnpm test
```

所有本地测试均通过 `MockAdapter`、临时 Git 仓库与隔离本地目录完成，不触发任何外部付费推理。分支模型、PR 验收清单与脱敏要求请见 [CONTRIBUTING.md](CONTRIBUTING.md)；反馈 Bug、新 CLI 适配或建议请前往 [Issues](https://github.com/983033995/poly-swarm/issues)。

[MIT License](LICENSE) 适用于项目原创代码；第三方产品标识归各自权利人所有，来源见 [标识说明](src/ui/assets/agent-logos/README.md)。
