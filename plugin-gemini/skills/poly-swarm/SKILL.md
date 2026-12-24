---
name: poly-swarm
description: Coordinate Poly Swarm in Gemini App using its local MCP connector, explicit wave selection, and verified host capabilities.
---

# Gemini App 中的 Poly Swarm

- `poly_swarm_hub` 打开本机总控。`poly_swarm_open` 用明确 `swarm_id` 和 `auto_select:false` 打开指定波次；不猜最近项目，不回传授权链接、令牌或配置。只读查询优先 `poly_board_read`、`poly_worker_inspect`。只看记录不重开或重派。
- 原生委派仅适用于当前宿主明确提供子任务创建工具、可核对的子任务 ID 和独立终态，且可确认当前父会话和项目的调研或草稿。若 MCP 未附会话元数据，每次 `poly_native` 调用都要明确传入宿主提供的真实父 `conversation_id` 与绑定的绝对 `repo_root`，缺任何一项就停止。总控回执只说明是否有会话元数据。智能体模式、本地连接器和 `agy` 都不是 Gemini App 子任务能力证明。条件不足时如实说明，不编造 ID、不把 CLI 记成原生席。
- 使用当前会话和已确认的绝对仓库路径；需要时用 `poly_swarm(action="create", title, repo_root, conversation_id)` 建空波次。在活动波次 `poly_native(op="reserve", swarm_id, request_id, name, purpose, mode="auto", native_available=true)`，仅当 `route=native` 且 `should_delegate=true` 时委派一次。`external` 不会自动启动成员；结果不明不重派。
- `poly_native(op="report")` 沿用同一 `request_id`、实际 `event.agent_id`、稳定 `event.event_id` 和 `event.turn_id`。获准回放才传 `event.message:{kind,text,trigger_seq?}`，`started` 带 `task`，`progress` 带 `follow_up` 或 `reply`。只传真实可见原文，不传隐藏上下文、密钥、推理或工具载荷。没有自动 Hook；未知用量不填零。
- 回复不等于完成。等同一子任务终态明确成功后，另用新事件 ID、相同轮次报 `completed`、`event.status="host_completed"`，不带正文。失败或取消如实报 `failed` 或 `cancelled`。收尾前用 `op="status"` 查待处理请求，`op="ack"` 只确认宿主处理结果，不代表已停止；已记录的追问不再抄写。
- 指定员工、外部账号、隔离写入与正式审校使用外部流程。新需求用 `poly_workflow_route` 先预览再按原授权启动；多任务研发用 `poly_development_plan`。明确责任、材料、权限与交付，核对实际回执及提交，未批准不合入、不校准。进度报告写明目标、进展、下一步。
