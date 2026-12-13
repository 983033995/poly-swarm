# Poly Swarm 如何组队、调用 Agent 和验收交付

对照 T3 Code、Orca、Claude Code Agent Teams、Paperclip、Agent Orchestrator 和 Vibe Kanban。开源项目取 2026-12-12 的源码快照，文中链接固定到所读提交；Claude Code 采用官方文档。Poly Swarm 初次调研基线为 `62147c9`，第 5–6 节于 2026-12-13 按本地改动更新。本文比较的是设计和代码路径，不是安装实测、速度排行或费用基准。实验功能不等于所有发行版都已开放。

**建议保留原聊天作为负责人，先决定怎样分工，再决定调用哪个 Agent。** 简单改动沿用一名隔离作者和一名独立审校员；多个能分别验收的改动才用多人计划。若只是比较思路，先让两个只读席位给出不同方案，不默认让三名作者写三份代码。优先解决两个实际问题：派单前看不出谁会等谁；交付后才发现审核席拿不到完整证据。

## 1. 同一项需求，六种团队组织方式

假设要求「订单列表增加筛选，切页保留条件，旧接口调用不变」。以下是用同一个例子解释各产品机制，并非声称它们自动生成过这份分工。

| 产品 | 谁规划、如何协作 | 用在这个例子上 | 对 Poly Swarm 的取舍 |
| --- | --- | --- | --- |
| **T3 Code** | 父线程可委派独立子线程，也能看见供应商原生子代理。可重复的多阶段工作另有 Labs 工作流。 | 主线程保留用户目标，把旧接口兼容性核对交给另一个模型；需要改代码时明确选独立工作区。 | 把「能查看」和「可单独派单、可被审计」分开。子代理出现在时间线上，不意味着它是第二位独立审核人。见 [委派][t-child]、[工作流][t-flow]。 |
| **Orca** | 长期 Bot 有职责和运行位置；临时协作可只发消息、移交工作区，或在实验性编排中建立 Run、任务和受监督的派发尝试。 | 接口与页面分别派工；新契约未定就挂一个决策问题，只阻塞依赖它的任务。 | 把「等前置」「等同一人」「等决定」区分开。仅通知，别唤醒全部人。见 [Bots][o-bots]、[编排][o-run]。 |
| **Claude Code Agent Teams** | 组长拆任务，具备任务工具的独立会话可领未分配、无阻塞任务，成员直接沟通。可要求先交方案再实施。 | 两名研究员分别查兼容和交互，再交换最可能漏掉的反例。 | 允许同级澄清；只有相互独立的只读工作适合试行自领。点名写席、正式审校不进自由抢单池。该功能为实验性，见 [官方说明][claude]。 |
| **Paperclip** | 以目标和工单分配责任；接单先认领。经接受的计划修订与拆出的子单有单独记录。每次唤醒的结果和工单状态分开。 | 先核对「保留条件」的验收口径，再把该版计划对应到接口、页面和联调三个交付。 | 复用现有方案版本和预览指纹；区分「方案已认可」「任务已建立」「交付已验证」。见 [委派][p-delegate]、[计划记录][p-plan]、[唤醒协议][p-wake]。 |
| **Agent Orchestrator / Orchestrator.inc** | 项目协调者拆给各自工作树的 worker；按任务选择工具、账号、模型和交互方式。内部审查指向 PR 的具体 head。 | 接口和页面各有工作树，按 PR 更新重审，并把需要人处理的状态提到前面。 | 学习按对象重审与集中待办。内部审核、平台批准、合入授权保持区分。见 [项目说明][a-main]、[派工][a-spawn]、[审核][a-review]。 |
| **Vibe Kanban** | 工作区里可切换多个会话和执行配置；会话分别保有历史，但看到同一批文件。 | 同一工作区先让一个模型解释筛选，再换一个模型继续实现。 | 同一份代码上的多段对话不等于多个隔离写席。可借鉴配置预设，不能把新开会话当成独立副本。见 [会话][v-session]、[配置][v-profile]。 |

## 2. T3 Code：先辨认谁在执行，再谈切模型

**两类子代理。** 供应商自己创建的子代理，由供应商控制，T3 的查看界面只读；这不是对文件系统只读的保证。T3 自己委派的子线程则可交互、有独立的消息和审批入口。[委派契约][t-contract]把任务、角色、目标实例、模型选项、运行环境、隔离方式和等待方式分开。默认共享检出；选择 `worktree` 才从父提交建立新检出，不含未提交改动。异步是默认方式；等待超时不等于子任务取消。

**同一个 CLI 可以有不同实例。** [服务实现][t-service]先核对当前父轮次和实例，再解析目标与请求标识。[权限解析][t-mode]不允许子任务扩大父权限；继承的模式不受支持时可向更窄的模式收敛，明确指定却不支持的模式要拒绝。[提供商规范][t-providers]要求按实例隔离目录、会话与能力，不能用驱动名称替代实例。对 Poly Swarm 而言，`backend`、`company_id`、模型厂商、`staff_id` 分别回答不同问题；两张工牌并不能证明是两家模型。

**判断是否值得启动新线程。** 对于复用流程，T3 的[工作流定义][t-skill]可让下一步续用已有线程，也可新建线程并指定模型，使用结构化返回、等待问题和并发池。完成步骤有检查点。它的[跨提供商交接][t-handoff]优先带原始请求、近期交流与关键动作结果，明确哪些历史被省略。适合学习的是预算和来源，不是复制完整上下文或把自动重试套到结果未知的写单上。

## 3. Orca：先区分交接、派工与竞争方案

- **长期职责与单次执行分开。** [Bot 设置][o-bots]绑定机器、Agent、模型和推理选项。代码工作可交给新工作区中的 worker。Poly Swarm 已有团队默认与本次分工，不需要在工作台再建一套员工管理。
- **不是每次都要建团队。** 只传信息可用单向消息；只移交所有权可启动独立工作区；要求结果回传和依赖管理时才用受监督的任务。[Orca 的协调循环][o-loop]先列就绪任务再启动 worker，Run 本身不替人排班。该快照把编排标为实验性，且说明面板和开关暂不可用；不要将这条 CLI 路径描述成面向所有用户的稳定 GUI。
- **每次尝试都能被区分。** `Task` 是交付，`Dispatch` 是一次尝试。执行者回报必须对准当前任务及派发；[结算逻辑][o-settle]检查任务归属、活动状态及冲突尝试。完成一次检查但发现缺陷，仍可能算检查执行成功，并不代表代码通过。任务已结算、会话已休眠、进程确定已退出，也不是同一个状态。启动回执缺失要先查原尝试，见[并行启动说明][o-parallel]。
- **提问与放行分开。** 工作中的具体疑问可发给协调者；[决策门][o-gate]阻塞指定任务，重复同一答案幂等，冲突答案不覆盖。普通进度可以只更新记录、不唤醒其他人。值得补的是「谁来决定、影响哪几项、答复后继续哪一版」，不是把所有问题拖成一次权限审批。
- **同题竞赛不等于并行分工。** [三路候选示例][o-race]从同一基线分别生成可替代实现，最后选一个；Poly Swarm 多人计划是把多项必需交付合成一个候选。不能把重复实现塞进必需任务列表。真有方案分歧，先比较只读建议；若用户另行授权多份写实现，胜者仍需独立审校，不能按票数直接合入。

## 4. 不同 Agent 到底怎么调用

有三层容易混淆：**谁负责**（团队和岗位）、**在哪里运行**（账号实例和工作区）、**用什么协议取得结果**（进程、原生客户端或 ACP）。模型名只回答其中一小部分。

| 路径 | 实现证据 | 能借鉴的契约 |
| --- | --- | --- |
| T3 Code 自有委派 → 对应实例的适配器 | [统一适配器][t-adapter]把线程、会话、运行和尝试分开；[Codex][t-codex]走 app-server，[Claude][t-claude]接 Agent SDK，[Antigravity][t-agy]和[通用 ACP][t-acp]走协议接入。 | 上层按能力选择，底层翻译协议。显式标出续接、提问、打断、最终输出证据；看不到某项能力时不要假装支持。 |
| Orca 结构化聊天或终端 | [聊天说明][o-chat]和[支持矩阵][o-support]区分可启动 CLI 与深度集成；可核对 [Codex app-server][o-codex]、[Claude SDK][o-claude]、[ACP 连接][o-acp]。终端可从标题和 hooks 获取[会话状态][o-status]。 | 能看到终端活跃，不等于拿到最终答复。进度、已投递、已接收、工具成功、审校裁决要分开。不能为提高接入率降低只读要求。 |
| Agent Orchestrator 的 Chat / TUI | [架构决策][a-host]记录 Codex 和 ACP 的独立会话进程托管，控制端可重连；[派工参数][a-spawn]分别指定 harness、账号、模型和交互界面。 | 需要先证明丢失的是控制连接还是实际执行。只有真实中断数据支持时才做常驻会话进程，不为协议外观重写服务。 |
| Vibe Kanban 的执行器预设 | [预设标识][v-executor]区分 executor 和 variant；[Codex][v-codex]有 app-server 路径，[Claude][v-claude]有双向 stream-json 路径。 | 同一工具可有多种配置，预设不授予权限；更换模型和切换执行器是两种不同操作。 |
| Paperclip 的唤醒 → 适配器 | 按 Agent 的 `adapterType` 和 `adapterConfig` 调用执行器并收集结果；[适配器说明][p-adapter]和[预算说明][p-money]区分调用方式和可计费金额。 | 订阅内金额为零也可能消耗额度。优先显示可观测的轮数、等待和用量精度；不能从参考单价或缺失账单推断余额。 |

### 本项目的真实调用边界

以下是当前源码路径，不代表本机每个 CLI 已安装、已登录或已通过真实派单。

| 本地后端 | 调用和续接 | 排班含义 |
| --- | --- | --- |
| [Codex](../src/core/adapters/codex.ts)、[Trae](../src/core/adapters/trae.ts) | `exec` / `exec resume`，JSON 事件，提示经 stdin。 | 两个适配器均声明具备 OS 只读沙箱；作者能否提交仍按具体仓库、配置、拓扑和新建/续接分别验证。 |
| [AGY](../src/core/adapters/agy.ts)、[Cursor](../src/core/adapters/cursor.ts)、[Grok](../src/core/adapters/grok.ts)、[Qoder](../src/core/adapters/qoder.ts) | 各自的无界面 CLI、流式事件和会话参数。AGY 只读席用工作区文件工具，不要求它执行 shell。 | 只读角色可选不等于支持所有本人操作。按策略和任务取证需求再过滤；不能以工具目录代替成功回执。 |
| [Claude Code](../src/core/adapters/claude_code.ts)、[OpenCode](../src/core/adapters/opencode.ts) | 本项目分别用 `-p` 流式 JSON 和 `run` JSON；不是因别家提供 SDK 接入就自动拥有对应能力。 | 这两个本地适配器均未声明严格只读。可参与合资格的写任务，不能当严格只读研究员或正式审校。 |
| [CodeBuddy](../src/core/adapters/codebuddy.ts)、[自定义 ACP](../src/core/adapters/custom_acp.ts) | CodeBuddy 默认无界面 CLI，可配置走 ACP；自定义后端走 [ACP 客户端](../src/core/adapters/acp_client.ts)。 | 协议支持、当前选用的协议、严格只读三者分别判断。自定义后端默认不声明严格只读。 |

可复查的调用链：单项研发由[工作流入口](../src/server/workflow_route_actions.ts)选流程，`planStaffSchedule` 过滤候选，[`selectScheduledStaff`](../src/core/staff_scheduler.ts)选一对独立席位。多人计划由协调者给出任务、范围和依赖，人员可点名，也可让 [`suggestDevelopmentSeats`](../src/core/development_seats.ts) 补齐。完整计划经 [`planPreview`](../src/core/development_plan.ts) 校验后才能启动。两者最终复用[引擎](../src/core/engine.ts)的队列、并发、会话与适配器。仅仅把方案写在群聊里不会启动多人计划。

## 5. 这次改进了什么

[12 月 8 日的报告](competitive-analysis-20261208.md)把 Poly Swarm 记作没有任务 DAG。现在的[计划约束](../src/core/development_plan_schema.ts)已支持 1–6 个任务、前置依赖、重叠写入检查和多项审核；多任务必须配置必需的集成审校。`processPlan` 在前置通过必需审核并内部集成后，才解锁下游；同一执行人不能同时承担两项写入。每波最多并行 3 位作者、3 位审核员，另受全局并发约束。**已有调度逻辑，缺的是派单前的可解释性。**

`poly_development_plan` 的[文字回执](../src/server/mcp_text.ts)和[工作台](../src/ui/development_plan.ts)均提供分工预览。以下是示意分工，假设每个写席已有提交资格，审核席具备对应权限且与作者独立；不是当前账号名册或实跑结果。

| 交付 | 计划执行者 | 预览会告诉你什么 | 你可以怎么调整 |
| --- | --- | --- | --- |
| A. 兼容旧参数的查询接口 | 甲 / Codex | 首批可派 | 接口约定写进验收条件。 |
| B. 按已确定契约实现页面 | 乙 / Trae | 首批可派 | 若契约未定，让 B 依赖 A，不能只靠文件不重叠判断并行。 |
| C. 旧客户端兼容说明 | 甲 / Codex | 与 A 共用执行人，需排队 | 若没有业务依赖，换一位合格作者即可争取并行；无需伪造前置依赖。 |
| D. 联调回归 | 丙 / Codex | 等待 A、B 内部集成 | 不能仅靠换人提前启动。 |

在这个例子中，4 项任务首批预计可派 2 项。即使 4 位不同作者都没有依赖，第 4 位也要等本波空位。可查看哪个审核席负责单项、哪个负责集成、是否必需，以及计划后端、模型、推理档位与作者工作区。若几项都依赖同一位审核员，作者并行不保证审校并行。

- `tasks[].initial_dispatch.kind`：`first_batch`、`dependencies`（看 `depends_on`）、`author_busy`（看 `task_id`）、`author_limit`（看 `limit`）。按计划顺序推算首批，不预测耗时、全局空位或审核完成顺序。
- `preview_seats` 按 `staff_id` 去重，只新增后端、模型和档位信息，不复制账号配置、私有材料和执行历史。模型为空表示走默认值；这些字段不是运行中实际观测到的模型。
- `suggested` 仅为可编辑的分工建议，不能启动。预览返回 `ready`，任务为 `waiting`，不会建席、占用模型额度或确认合入。无 `run_id` 的 `ready` 显示为分工预览，不会显示为「验收通过，待确认合入」。

回归覆盖：[计划与实际首批对照](../tests/development_plan.test.ts)、[中英文、转义和旧回执](../tests/development_plan_ui.test.ts)、[仅文字宿主与字段白名单](../tests/mcp_text_echo.test.ts)。这些都是本地测试，不能证明真实交付已经提速。

## 6. 四项优化及验证边界

使用入口和可复制的 MCP 请求见[调度指南](staff-scheduling.md#多人分工从建议到验收)。以下是代码与离线回归覆盖的行为，不代表已安装到宿主或完成真机验收。

| 改动 | 具体行为 | 最容易误判的反例 |
| --- | --- | --- |
| **派审前检查证据** | [共同证据路径](../src/core/formal_review_evidence.ts)从固定 Git 对象读取完整差异。预览先检查命令要求与只读审核是否矛盾，明确上限；提交后实测字节数。多人计划所有审核席、单执行流程的 AGY / Grok 内联审核适用 24 KiB 差异上限。 | [两个各约 14 KiB 的多字节文件](../tests/development_plan.test.ts)分别审核通过，集成累计超限。系统标明对应审核、SHA 与大小，不截断、不启动该次审核，不允许换人放行。 |
| **可编辑的自动分工** | [求解器](../src/core/development_seats.ts)从合资格员工中先处理点名和选择少的任务，逐项保留能独立审核所有作者的共同候选，尽量分散并行工作。回填只改人员和缺失的审核组。 | [两个厂商各自能审对方，却没人能审合并结果](../tests/development_plan_schema.test.ts)。点名时报告缺口；允许自动选择时可串行复用作者，绝不取消必需审核。 |
| **集中待处理和受控恢复** | [本次交付](../src/ui/workflow_attention.ts)汇总当前波次的权限、缺证、执行受阻、业务问题和验收。`pending_actions` 标明下一步，按钮按当前尝试和 SHA 提交，授权仍在原入口。 | 证据不足不是退回，交原审核员续审同一提交。结果未知的写入须人工核对，原工作区有未提交成果或 HEAD 已偏离基线时不能重放。过期审批不在清单中。 |
| **协议与交接** | `agent_contracts` 将当前使用的协议、续接和审批能力与[提交资格](../src/core/execution_capability.ts)分开。账号、后端、协议变化或不支持续接时重开会话；冷交接最近已读历史最多 12 KiB，与原任务和当前触发分开。 | [CLI](../tests/adapters.test.ts) 与 [ACP](../tests/acp.test.ts) 回放覆盖子代理、其他线程、工具前进度和终止后迟到文本。它们不能替代本席位的最终回复。[流程步骤](../tests/business_workflow.test.ts)缺少最终回复且无可用结构化交付时不进入下游。 |

**没有默认开启**同题多写、无人确认合并或全量切换 ACP。现有 CLI 样本和本地假进程足以检验解析边界，不足以证明另一套原生调用协议效果更好。

**怎样知道值不值得继续：** 先记录本来就会发生的真实任务中，预览后改派的原因、开工后才发现的取证缺口、人工转发次数、执行与等待时间。对照[既有双宿主验收标准](review-iteration.md)按宿主、任务类型和规模配对；保持阻塞和取消样本。样本不足就保留「待观察」，不以本地测试、模型数量或同时亮起的席位数代替成功率。

[t-child]: https://github.com/pingdotgg/t3code/blob/54795a9af05d5ac01742f124503e6d0e29efd837/docs/user/subagents.md
[t-flow]: https://github.com/pingdotgg/t3code/blob/54795a9af05d5ac01742f124503e6d0e29efd837/docs/user/workflows.md
[t-contract]: https://github.com/pingdotgg/t3code/blob/54795a9af05d5ac01742f124503e6d0e29efd837/packages/contracts/src/orchestratorMcp.ts#L119-L224
[t-service]: https://github.com/pingdotgg/t3code/blob/54795a9af05d5ac01742f124503e6d0e29efd837/apps/server/src/mcp/OrchestratorMcpService.ts#L3224-L3266
[t-mode]: https://github.com/pingdotgg/t3code/blob/54795a9af05d5ac01742f124503e6d0e29efd837/apps/server/src/mcp/delegatedTaskModes.ts#L34-L92
[t-providers]: https://github.com/pingdotgg/t3code/blob/54795a9af05d5ac01742f124503e6d0e29efd837/docs/internals/03_providers.md
[t-skill]: https://github.com/pingdotgg/t3code/blob/54795a9af05d5ac01742f124503e6d0e29efd837/skills/t3-workflows/SKILL.md#L130-L176
[t-handoff]: https://github.com/pingdotgg/t3code/blob/54795a9af05d5ac01742f124503e6d0e29efd837/docs/user/portable-handoffs.md
[t-adapter]: https://github.com/pingdotgg/t3code/blob/54795a9af05d5ac01742f124503e6d0e29efd837/packages/provider-core/src/server/ProviderAdapter.ts#L570-L608
[t-codex]: https://github.com/pingdotgg/t3code/blob/54795a9af05d5ac01742f124503e6d0e29efd837/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L102-L104
[t-claude]: https://github.com/pingdotgg/t3code/blob/54795a9af05d5ac01742f124503e6d0e29efd837/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L74-L87
[t-agy]: https://github.com/pingdotgg/t3code/blob/54795a9af05d5ac01742f124503e6d0e29efd837/docs/user/providers-antigravity.md
[t-acp]: https://github.com/pingdotgg/t3code/blob/54795a9af05d5ac01742f124503e6d0e29efd837/docs/user/providers-acp.md
[o-bots]: https://github.com/stablyai/orca/blob/87adbc250f166eff17a288406ef834a07f86173f/docs/site/content/docs/bots/index.mdx
[o-run]: https://github.com/stablyai/orca/blob/87adbc250f166eff17a288406ef834a07f86173f/docs/site/content/docs/cli/orchestration.mdx
[o-loop]: https://github.com/stablyai/orca/blob/87adbc250f166eff17a288406ef834a07f86173f/src/cli/skills/guides/orchestration/references/coordinator-loop.md
[o-settle]: https://github.com/stablyai/orca/blob/87adbc250f166eff17a288406ef834a07f86173f/src/main/runtime/orchestration/db/dispatch-context/worker-report-settlement.ts#L91-L144
[o-parallel]: https://github.com/stablyai/orca/blob/87adbc250f166eff17a288406ef834a07f86173f/src/cli/skills/guides/orchestration/references/parallel-start.md#L1-L16
[o-gate]: https://github.com/stablyai/orca/blob/87adbc250f166eff17a288406ef834a07f86173f/src/main/runtime/orchestration/db/decision-gates/decision-gate-store.ts#L107-L151
[o-race]: https://github.com/stablyai/orca/blob/87adbc250f166eff17a288406ef834a07f86173f/docs/site/content/docs/recipes/parallel-agents.mdx
[o-chat]: https://github.com/stablyai/orca/blob/87adbc250f166eff17a288406ef834a07f86173f/docs/site/content/docs/agents/native-chat.mdx
[o-support]: https://github.com/stablyai/orca/blob/87adbc250f166eff17a288406ef834a07f86173f/docs/site/content/docs/agents/supported.mdx
[o-codex]: https://github.com/stablyai/orca/blob/87adbc250f166eff17a288406ef834a07f86173f/src/main/codex/app-server/codex-app-server-client.ts
[o-claude]: https://github.com/stablyai/orca/blob/87adbc250f166eff17a288406ef834a07f86173f/src/main/claude/claude-stream-json-connection.ts
[o-acp]: https://github.com/stablyai/orca/blob/87adbc250f166eff17a288406ef834a07f86173f/src/main/acp/process/acp-agent-connection.ts
[o-status]: https://github.com/stablyai/orca/blob/87adbc250f166eff17a288406ef834a07f86173f/docs/site/content/docs/model/agents-sessions.mdx
[claude]: https://code.claude.com/docs/en/agent-teams
[p-delegate]: https://github.com/paperclipai/paperclip/blob/9b6e27c4505223ba2f0c6b83bedfd8bed33c6d7e/docs/guides/board-operator/delegation.md
[p-plan]: https://github.com/paperclipai/paperclip/blob/9b6e27c4505223ba2f0c6b83bedfd8bed33c6d7e/packages/db/src/schema/issue_plan_decompositions.ts#L10-L46
[p-wake]: https://github.com/paperclipai/paperclip/blob/9b6e27c4505223ba2f0c6b83bedfd8bed33c6d7e/docs/guides/agent-developer/heartbeat-protocol.md
[p-adapter]: https://github.com/paperclipai/paperclip/blob/9b6e27c4505223ba2f0c6b83bedfd8bed33c6d7e/docs/adapters/overview.md
[p-money]: https://github.com/paperclipai/paperclip/blob/9b6e27c4505223ba2f0c6b83bedfd8bed33c6d7e/docs/guides/board-operator/costs-and-budgets.md
[a-main]: https://github.com/ComposioHQ/agent-orchestrator/blob/afd1be1332268d68cc278f16ba4262af3f4c09c5/README.md
[a-spawn]: https://github.com/ComposioHQ/agent-orchestrator/blob/afd1be1332268d68cc278f16ba4262af3f4c09c5/backend/internal/skillassets/using-ao/commands/spawn.md
[a-review]: https://github.com/ComposioHQ/agent-orchestrator/blob/afd1be1332268d68cc278f16ba4262af3f4c09c5/backend/internal/skillassets/using-ao/commands/review.md
[a-host]: https://github.com/ComposioHQ/agent-orchestrator/blob/afd1be1332268d68cc278f16ba4262af3f4c09c5/docs/adr/0003-persistent-chat-provider-host.md
[v-session]: https://github.com/BloopAI/vibe-kanban/blob/09576b3e6589abe3ee11d090fc1abd506bc39272/docs/workspaces/sessions.mdx
[v-profile]: https://github.com/BloopAI/vibe-kanban/blob/09576b3e6589abe3ee11d090fc1abd506bc39272/docs/settings/agent-configurations.mdx
[v-executor]: https://github.com/BloopAI/vibe-kanban/blob/09576b3e6589abe3ee11d090fc1abd506bc39272/crates/executors/src/profile.rs#L62-L78
[v-codex]: https://github.com/BloopAI/vibe-kanban/blob/09576b3e6589abe3ee11d090fc1abd506bc39272/crates/executors/src/executors/codex.rs#L441-L462
[v-claude]: https://github.com/BloopAI/vibe-kanban/blob/09576b3e6589abe3ee11d090fc1abd506bc39272/crates/executors/src/executors/claude.rs#L178-L204
