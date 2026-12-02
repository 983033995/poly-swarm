# Poly Swarm

**在原有聊天里，把一次代码改动交给多款本机官方 CLI 协作：隔离写代码、跨厂商严格只读审校、绑定完整 Git SHA 再确认合入。**

[![License: MIT](https://img.shields.io/badge/License-MIT-orange.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22%20(recommended%2026)-46a768.svg)](package.json)
[![Platform](https://img.shields.io/badge/Platform-macOS%20(primary)-5ba4c9.svg)](docs/technical-reference.md)
[![MCP Apps](https://img.shields.io/badge/MCP-Apps%20%2B%20ACP-c86432.svg)](docs/technical-reference.md)

[English](README.en.md) · [快速上手](#快速上手) · [支持的 CLI](#cli-适配器与只读门禁矩阵) · [演进路线 (v0.6)](#演进路线v06) · [参与贡献](CONTRIBUTING.md)

![Poly Swarm 工作台：成员席位、状态和单轮执行记录](docs/media/workbench.png)

*实际工作台。画面使用项目验收案例的脱敏记录。*

---

## 为什么做它

1. **在任务层聚合官方 CLI，而非协议反代**：API 网关能统一请求，但会丢掉官方 App/CLI 自带的原生工具链、沙箱、缓存和合规风控边界。Poly Swarm 在任务层调度你本机已登录的官方 CLI，各家继续使用各自的登录态、模型清单、权限边界与套餐额度。
2. **让强模型统筹低成本/免费 CLI 干重活**：在一个主对话内由强脑负责方案、分解和把关，将实现、局部修复或只读调研派发给高性价比或免费额度 CLI。
3. **项目工作群协作与随时插话**：在主会话旁提供可回放的共享黑板与工作台，展示 `#seq` 引用、文件差异和耗时分布，负责人可随时作为第三方插话纠偏。
4. **避免单一模型自我欺骗**：作者在独立 `git worktree` 中提交干净 Commit；审校由支持严格只读的另一厂商后端独立复核完整累计差异，合入前由服务端重新校验审校来源、厂商独立性与完整 40/64 位 Git SHA。

---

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

## 演进路线（v0.6）

> 以下内容为 **下一阶段规划中（v0.6 Blueprint）**，当前 `HEAD` 已完整实现上述 v0.5 基线能力。

![Poly Swarm v0.6 团队流程架构图设计预览](docs/media/talent-orgflow-redesign.png)

下一轮升级（详案见 [docs/next-iteration-plan.md](docs/next-iteration-plan.md)）聚焦在不改动「项目档案」「总部设置」的前提下，将原「全局 HR 立体工牌馆 + 调度沙盘」合二为一为 **「可自主拖拽编排的人员流程架构图」**：
- **流程化自主排兵**：`① 联合定案（按需开关） → ② 研发执行 → ③ 独立审校 → 老板确认合入`，直接把底部「我的 3D 工牌池」拖入对应环节排主备顺序，彻底告别前置 HR 注册与 16 岗表单。
- **联合定案 · 宿主自感知自动去重**：基于跨端共享的 `talent.db`，默认由当前主会话自动占定案左槽，右槽自动跳过同厂商工牌并顺延匹配异厂商强脑，绝不重复起同厂商进程。
- **群聊协作与包体优化**：补充老板 `@` 插话执行期排队/中止改派控制、黑板图像渲染支持，以及 UI 包体减负（确保 `dist/dashboard.html` 低于 2 MiB 硬上限）。

---

## 开发、测试与贡献

```bash
pnpm run typecheck
pnpm run build
pnpm test
```

所有本地测试均通过 `MockAdapter`、临时 Git 仓库与隔离本地目录完成，不触发任何外部付费推理。分支模型、PR 验收清单与脱敏要求请见 [CONTRIBUTING.md](CONTRIBUTING.md)；反馈 Bug、新 CLI 适配或建议请前往 [Issues](https://github.com/983033995/poly-swarm/issues)。

[MIT License](LICENSE) 适用于项目原创代码；第三方产品标识归各自权利人所有，来源见 [标识说明](src/ui/assets/agent-logos/README.md)。
