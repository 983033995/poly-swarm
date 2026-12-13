# Poly Swarm 自动成员调度

把明确的任务交给 Poly Swarm。由当前聊天把任务标成只读或写入，并选择风险和策略；Poly Swarm 从人才园区选人、准备席位、启动首位成员并接续审校。排班是本地规则，不额外调用模型做选人。

## 对标与取舍

| 参考 | 借鉴到 Poly Swarm |
| --- | --- |
| [AutoGen `SelectorGroupChat`](https://github.com/microsoft/autogen/blob/main/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py) | 候选过滤独立于排序。账号绑定、后端可用性和只读权限先过门禁，再比较偏好。 |
| [CrewAI Hierarchical Process](https://github.com/crewAIInc/crewAI/blob/main/docs/v1.15.0/en/learn/hierarchical-process.mdx) | 任务与岗位分开；协调者提供简报和边界，执行者和审校者各自负责证据。 |
| [LangGraph 的多 Agent 模式](https://github.com/langchain-ai/docs/blob/main/src/oss/langchain/multi-agent/index.mdx) | 用可记录、可恢复的交接条件连接两步；审校由有效 Git 交付触发，不靠图上的连线或模型互相喊话。 |
| [RouteLLM](https://github.com/lm-sys/RouteLLM) | 让成本与质量偏好随任务变化。先用可解释的参考费率和推理档位；少量本地完成记录不足以训练质量排序。 |
| [OpenAI Agents SDK 的编排方式](https://github.com/openai/openai-agents-python/blob/main/docs/multi_agent.md) | 由代码保持流程与权限，聊天协调者保留最终验收。 |

## 三种排班

| 模式 | 选人优先顺序 |
| --- | --- |
| 省用量 `economy` | 同一种假定输入输出规模下，优先参考费率较低的员工或作者与审校员组合。未知参考成本排在有参考成本之后。同等成本再看活跃轮次和策略路由。 |
| 最强严谨 `rigorous` | 优先人才档案或有效策略中配置较高的推理档位，然后比较策略路由、当前活跃轮次和参考费率。档位不是跨厂商质量基准。 |
| 自动分配 `auto` | 低风险使用省用量，普通任务优先当前负载及策略路由，高风险使用最强严谨。明确标高风险时，也会覆盖省用量请求。 |

只读任务只起一个满足严格只读要求的席位。写任务的任何策略都需要一位隔离作者和一位同时满足不同后端、不同模型厂商的严格只读审校员；找不到整组就停止。候选必须启用、绑定可用公司并通过后端与冷却检查。员工绑定的公司不会被自动替换。没有实时余额查询；参考费率只用于排序，不能据此推断订阅余额、实际扣费或任务成本上限。

## 如何调用

可以直接对已加载新版插件的聊天说「用 Poly Swarm 省用量调研这段代码」或「用 Poly Swarm 最强严谨修复这个问题，先预览选人」。工具调用使用 `poly_swarm_schedule`：

```json
{
  "conversation_id": "<当前聊天 ID>",
  "repo_root": "/absolute/path/to/repo",
  "title": "修复空输入崩溃",
  "schedule": {
    "task": "write",
    "strategy": "auto",
    "risk": "normal",
    "brief": "在隔离工作区修复空输入崩溃，运行相关测试。",
    "preview": true
  }
}
```

正式执行时省略 `preview` 并加 `request_id`。ID 在本仓库内唯一；相同请求可用同一个 ID 重试，收到原派发回执。同 ID 改任务会被拒绝。给已有任务追加成员时传 `swarm_id`，可省略 `title`。预览不创建任务、工作区或席位，正式执行会重新检查候选及实际策略。服务重启后会将中断的准备标为失败、退休未启动的席位；先在工作台核对，再决定是否用新 ID 派发。

作者必须留下新提交和干净工作区。审校员读取 Git 对象、按完整 SHA 提交审查结论；相同交付重复通知只会自动唤醒一次，可由协调者发明确 brief 重试。审校失败沿现有工作台流程打回，有连续失败熔断；任何合并仍由协调者明确发起，并校验被审查的 SHA。

## 多人分工：从建议到验收

在「流程 → 本次交付 → 配置多人执行与审核」录入 1–6 项任务，填写每项的目标、写入范围和依赖。可手选全部人员，也可只锁定部分人员，点 **自动补齐分工**。系统按当前仓库的提交资格、只读策略、团队偏好及审核独立性选人。缺人时会说明缺口，宁可让同一作者串行，也不会让集成结果无人可审。建议不改常设团队，不启动 CLI 任务。

聊天端的 `poly_development_plan` 示例（替换会话和仓库路径；已绑定当前团队时可省 `repo_root`）：

```json
{
  "op": "suggest",
  "conversation_id": "current-chat",
  "repo_root": "/absolute/path/to/repo",
  "plan": {
    "title": "订单筛选",
    "goal": "切页保留筛选条件，原有接口调用不变",
    "acceptance": ["旧参数仍可用", "翻页后筛选条件不丢失"],
    "tasks": [
      { "id": "api", "title": "查询接口", "objective": "兼容可选筛选参数", "paths": ["src/api/"], "depends_on": [] },
      { "id": "ui", "title": "列表交互", "objective": "按已集成的接口更新分页", "paths": ["src/ui/"], "depends_on": ["api"] }
    ]
  }
}
```

1. `suggest` 可省略 `author_staff_id`、审核项的 `staff_id`，或留空整个审核数组。没有审核项时补一项必需审核，多任务同样补集成审核。若已有审核项，保留原范围、必需性和点名；仅有可选项不能满足必需审核。返回 `suggested`，没有 `preview_id`。工作台自动按 ID 回填。聊天端请把人员和新增审核的 `id/staff_id/scope/required` 合回原计划，保留 `objective` 和各席位的私有 `inputs`；不要把带运行状态的回执直接当计划发送。
2. `preview` 必须发送完整分工（单任务无集成审核时传 `integration_reviews: []`）。`preview_seats` 是计划使用的后端、模型和档位，`agent_contracts` 说明当前选用的协议、是否支持续接和协议内审批、只读等级及新建/续接提交资格。能力声明不保证账号在线或实际执行成功。编辑材料、人员、协议或基线后重新预览。
3. 取得本次写入授权后，`start` 发送同一份完整计划、`preview_id` 和稳定的 `request_id`。不确定请求是否送达时先 `status`，不要换 ID 重投。`run_id` 标识此次运行。

`tasks[].initial_dispatch` 区分首批可派、等待前置集成、同一执行人排队和本轮执行并发上限。只按本计划推算，不预占全局名额。预览的 `ready` 只表示分工校验通过，**尚未开工**；只有实际运行且通过审核和验收的候选才能确认合入。示例和设计取舍见[团队规划与 Agent 调用对照](agent-team-planning.md)。

多人计划中所有正式审核均由宿主提供固定 SHA 的完整 Git 差异，**每份上限 24 KiB，完整触发简报上限 28 KiB**。不要求审核员执行命令，不接受审核 `inputs.requires`；若必须本人执行，另行安排独立取证。提交后按 UTF-8 字节实测，`patch_bytes` 是差异大小。集成审核按原基线到最终候选重新计算，不是最后一个子任务的增量。单执行流程只有 AGY / Grok 内联差异路径适用该 24 KiB 限制。

### 如何处理阻塞

在「本次待处理」或 `status.pending_actions` 查看责任人、目标和下一步。权限请求仍在对应工位决定。针对单项 `advance` 带 `run_id`、`task_id`，针对审核再带 `review_id`（集成审核不带 `task_id`）；用当次回执的 `attempt`（从 0 起）和完整 `sha` 分别填写 `expected_attempt`、`expected_sha`。旧版本或旧尝试不能替代新结果。

| 下一步 | 操作边界 |
| --- | --- |
| `resume_review` / `check_reviewer` | 缺少有效裁决时先核对材料，由原审核员续审原 SHA；其他故障可核对后重试。已绑定材料的审核不直接转派他人。 |
| `revise` / `replan` | 必需单项审校退回时只重派执行项，不带 `review_id`。必需集成审核退回、完整差异超限或无可审内容时，保留现场，重新规划波次；换人不能放行。 |
| `inspect_task` / `inspect_write` | 检查轨迹和工作区。若写入结果未知，聊天不可代确认；须由用户在工作台核对原尝试及外部副作用。仅原分支干净且仍在原基线时允许明确重试，不自动清理已有改动。 |
| `verify` / `confirm` | 工作台先登记实际验收依据，再由用户核对候选 SHA 并确认合入。聊天与待办清单均不代替这两步。 |

### 提交受阻后交接草稿

作者无法写入 Git 索引且没有其他合格写席时，协调者先让原席位停止编辑，核对席位目录、完整 HEAD 和改动清单。用项目根目录下的脚本按文件交接，例如：

```sh
node scripts/export-draft.mjs "$seat" "$expected_head" "$patch" src/fix.ts tests/fix.test.ts
```

`$patch` 必须是席位外尚不存在的文件。脚本只读原仓，导出相对该 HEAD 的工作区最终内容（含已暂存的修改和点名的非忽略新文件），不包含此前的提交或单独的暂存历史。不支持目录、符号链接和子模块。交接时同时提供输出中的基线和补丁 SHA-256；仅分享核对过的文件。

接手人用自己的干净副本核对基线和补丁摘要，检查 `git apply --stat "$patch"` 和 `git apply --check "$patch"`，再执行 `git apply "$patch"`，复核、测试并以自己的身份提交。原席位仍为草稿，脚本不发证、不提交、不启动审校。人工提交按新 SHA 单独送审；要求原作者本人提交的流程仍须由具备资格的作者独立完成，不得沿用旧裁决。
