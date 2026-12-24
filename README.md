# Poly Swarm

**在 Codex、Antigravity、WorkBuddy 和 Gemini App 中协调本机 CLI 及宿主可用的原生 Agent：统一观测任务与用量，并按完整 Git SHA 审校交付。**

[![License: MIT](https://img.shields.io/badge/License-MIT-orange.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22%20(recommended%2026)-46a768.svg)](package.json)
[![Platform](https://img.shields.io/badge/Platform-macOS%20(primary)-5ba4c9.svg)](docs/technical-reference.md)
[![MCP Apps](https://img.shields.io/badge/MCP-Apps%20%2B%20ACP-c86432.svg)](docs/technical-reference.md)

[English](README.en.md) · [快速上手](#快速上手) · [支持的 CLI](#cli-适配器与只读门禁矩阵) · [v0.6 团队流程](#v06-团队流程) · [参与贡献](CONTRIBUTING.md)

**[▶ 52 秒看懂 Poly Swarm](https://github.com/user-attachments/assets/b0553f79-4af7-4512-8650-00249abb5c34)** · 在 Gemini 里派单，让 Codex 写出光环效果，再由 Antigravity 检查代码。

https://github.com/user-attachments/assets/b0553f79-4af7-4512-8650-00249abb5c34

---

## 一次研发任务怎么完成

1. **预览分工**：在聊天里说明目标和验收条件。`poly_workflow_route` 先预览作者、审校员和各自权限，预览不启动成员。
2. **隔离实现**：作者在独立 `git worktree` 修改代码、运行检查并提交。进展、返修意见和差异可以在聊天旁的工作台查看。
3. **独立审校**：另一厂商的只读审校员核对累计差异和完整提交 SHA。证据不足时记录阻塞；审校期间发现共享工作区变动或快照无法验证时，正式裁决不能用于放行。
4. **核对后合入**：在工作台查看验收清单、审校结论和提交对象，确认后才合入。提交变化后须重新审校。

![Codex 插件内的 Poly Swarm 团队回执：合入状态、验收清单、提交证据和两位成员](docs/media/codex-team-recap.png)

*由当前插件界面渲染的团队回执。任务、成员和提交均为示例数据。*

---

同一个团队可在**全局 HR → 团队架构 → 交付工作流**设置各类任务的岗位与验收要求。「流程 → 本次交付」显示选择依据和交付结果。调研与业务决策走只读流程；文章和短视频可配置及预览。见[交付工作流说明](docs/deliverable-workflows.md)。

研发需求需要多人协作时，在「流程 → 本次交付」打开 **配置多人执行与审核**。填写各项交付、改动范围和依赖，点名不能替换的员工，点击 **自动补齐分工**。建议可以编辑，不会开工。预览会解释谁先执行、谁要等待、用什么 Agent、能否提交和审核。确认分工后再启动。**本次待处理** 会列出需要审批、补证、返修或验收的事项。合入仍需用户核对并确认已验收的候选 SHA。简单改动仍走单执行流程。见 [多人分工和 MCP 示例](docs/staff-scheduling.md#多人分工从建议到验收)。

## 核心能力

| 能力维度 | Poly Swarm 怎么做 |
| :--- | :--- |
| **原聊天内嵌工作台** | 通过 MCP Apps（Antigravity）或本机插件/看板（Codex、WorkBuddy、独立浏览器）把团队状态、群聊、轨迹和差异聚合在一起，同时使用 `projected: true` 瘦快照保护主对话上下文。 |
| **原生与外部 Agent 协作** | 宿主执行原生子 Agent；Poly Swarm 可在绑定波次记录其执行及可用用量，CLI / ACP 成员仍使用原外部执行路径。未知用量单独显示，避免重复累计父子记录。 |
| **Git worktree 隔离与 SHA 合入门禁** | 服务端校验干净的作者工作树、有效的独立只读审校轮次、厂商独立性，以及裁决是否绑定当前 40/64 位完整 SHA。 |
| **本机 CLI 与账号配置** | 各 CLI 使用各自的登录态、权限和额度。支持 `economy`、`rigorous`、`auto`、多 Antigravity 账号，以及自定义 ACP 后端（`custom:<slug>`）。 |
| **跨宿主名册与本地诊断** | `--share-talent` 共享员工与账号配置；任务记录按宿主分别保存。可用 `scripts/task-timing-report.mjs` 只读检查耗时和返修。 |

![Poly Swarm 工作台的示例：成员席位、验收清单与历史回看](docs/media/workbench.png)

*同一示例在工作台中显示成员席位、验收清单和交付证据。*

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
| **Gemini App（macOS）** | `pnpm run install-gemini-plugin` | 启动独立本地服务并输出 MCP 桥接参数；再到 Gemini App 的本地 MCP 连接器中登记命令。使用 `poly_swarm_open` 或 `poly_swarm_hub` 时，由本机在浏览器打开工作台。 |
| **独立本地浏览器看板** | `pnpm run build` | 运行 `node dist/server.mjs --data-dir ~/.poly-swarm/data --http-port 8799`，打开 `http://127.0.0.1:8799`（仅监听 `127.0.0.1`）。 |

Gemini App 安装器不会改写 Gemini 的配置文件，也不会自动注册连接器。运行后按终端提示把 `~/.poly-swarm/gemini-app/mcp.json` 中的 command 和 args 填入 Gemini App 的本地 MCP 连接器。若连接器仍使用旧的版本目录，请同步更新命令。总控回执标明构建号及是否收到宿主会话元数据；这不证明宿主能创建子任务。授权 token 只随本机浏览器打开请求传递，不出现在聊天回执中。

### 一条零成本预览指令（先试再派）

```text
用 Poly Swarm 只预览当前仓库的自动分配：如果要修一个小问题，
能否配齐独立作者和跨厂商只读审校员？说明下一步，不要启动成员。
```

更多说明：
- 自动调度规则：[docs/staff-scheduling.md](docs/staff-scheduling.md)
- 点击原生成员 → **会话**，按轮回看已记录的任务、追加指令和可见回复，切到 **执行流程** 看工具与用量。未采集的历史只显示摘要。[各宿主采集范围与开关](docs/native-agents.md)
- 完整技术参考：[docs/technical-reference.md](docs/technical-reference.md)
- 耗时与返修统计：[docs/task-timing-diagnostics.md](docs/task-timing-diagnostics.md)

---

## CLI 适配器与只读门禁矩阵

> `supportsStrictReadonly` 标明适配器是否可承担只读角色，各 CLI 的工具策略和 OS 沙箱边界有差异。这也不保证材料不离开本机；启用的 CLI 仍按各厂商规则处理请求。

| Backend ID | 协议 | 严格只读 (`supportsStrictReadonly`) | 会话续接 |
| :--- | :--- | :---: | :--- |
| `codex` | `headless_cli`（`stdin` 传 Prompt） | **支持**（`-s read-only`） | `exec resume` |
| `agy` | `headless_cli`（`stream-json`） | **支持**（`--mode plan`） | `--conversation` |
| `cursor` | `headless_cli`（`stream-json`） | **支持**（`--mode ask --sandbox enabled`） | `--resume` |
| `grok` | `headless_cli`（`streaming-json`） | **支持**（`--permission-mode dontAsk --sandbox read-only` + 工具限制） | `-r` |
| `codebuddy` | `headless_cli` / ACP | **支持**（`dontAsk` + 写工具限制 / ACP 审批桥） | `-r` |
| `qoder` | `headless_cli`（`stream-json`） | **支持**（`--permission-mode dont_ask` + 工具禁用） | `-r` |
| `trae` | `headless_cli`（`stdin` 传 Prompt） | **支持**（`-s read-only`） | `exec resume` |
| `claude-code` | `headless_cli`（`stream-json`） | **不支持**（禁止任审校/只读） | `--resume` |
| `opencode` | `headless_cli`（`run --format json`） | **不支持**（禁止任审校/只读） | `-s` |
| `custom:<slug>` | `acp`（`acp_stdio`） | **按显式声明**（默认 `false`） | ACP 会话恢复 |

**AGY 只读派单**：必须读取的文件请在对应工位的 `required_files` 中声明，使用工作区相对路径。派发时检查，启动和续接时按实际工作区再核对；文件缺失、不可读或路径经过符号链接时不启动 AGY。普通简报只会尽力排除可识别的仓外路径（包括指向仓外的软链接），不代表获得读取权限。跨仓请提供已授权的摘要或 `sources` 摘录。读工具被拒且无最终答复时，不自动续跑；核对材料后由协调员明确点名重新派单。

---

## v0.6 团队流程

打开「人才园区 → 团队架构」，为联合定案、执行和正式审校拖入首选与替补工牌。启用流程后，会按任务档位优先选用这些席位；关闭后沿用原调度。跨宿主共享配置需要 `--share-talent`。正式写任务仍需要已绑定有效公司的作者和跨厂商严格只读审校员。

群聊中可以排队发送新指令，也可以立即中止正在执行的成员并改派。黑板可预览工作区内的图片；交付区显示提交 SHA、审校阻断及提交漂移。

[团队调度说明](docs/staff-scheduling.md) · [交付工作流说明](docs/deliverable-workflows.md)

---

## 开发、测试与贡献

```bash
pnpm run typecheck
pnpm run build
pnpm test
```

所有本地测试均通过 `MockAdapter`、临时 Git 仓库与隔离本地目录完成，不触发任何外部付费推理。分支模型、PR 验收清单与脱敏要求请见 [CONTRIBUTING.md](CONTRIBUTING.md)；反馈 Bug、新 CLI 适配或建议请前往 [Issues](https://github.com/983033995/poly-swarm/issues)。

[MIT License](LICENSE) 适用于项目原创代码；第三方产品标识归各自权利人所有，来源见 [标识说明](src/ui/assets/agent-logos/README.md)。
