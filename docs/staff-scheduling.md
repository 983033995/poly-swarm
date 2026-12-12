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

作者必须留下新提交和干净工作区。审校员读取 Git 对象、按完整 SHA 提交审查结论；相同交付重复通知只会自动唤醒一次，可由协调者发明确 brief 重试。审校失败沿现有工作台流程打回，有连续失败熔断；任何合并仍由协调者明确发起，并校验被审查的 SHA。第一版一次排一个明确任务，长任务的拆解、并行 DAG 调度和实测质量/额度校准可在此基础上继续完善。

### 提交受阻后交接草稿

作者无法写入 Git 索引且没有其他合格写席时，协调者先让原席位停止编辑，核对席位目录、完整 HEAD 和改动清单。用项目根目录下的脚本按文件交接，例如：

```sh
node scripts/export-draft.mjs "$seat" "$expected_head" "$patch" src/fix.ts tests/fix.test.ts
```

`$patch` 必须是席位外尚不存在的文件。脚本只读原仓，导出相对该 HEAD 的工作区最终内容（含已暂存的修改和点名的非忽略新文件），不包含此前的提交或单独的暂存历史。不支持目录、符号链接和子模块。交接时同时提供输出中的基线和补丁 SHA-256；仅分享核对过的文件。

接手人用自己的干净副本核对基线和补丁摘要，检查 `git apply --stat "$patch"` 和 `git apply --check "$patch"`，再执行 `git apply "$patch"`，复核、测试并以自己的身份提交。原席位仍为草稿，脚本不发证、不提交、不启动审校。人工提交按新 SHA 单独送审；要求原作者本人提交的流程仍须由具备资格的作者独立完成，不得沿用旧裁决。
