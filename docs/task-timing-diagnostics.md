# Poly Swarm 双宿主耗时诊断

`scripts/task-timing-report.mjs` 只读 Codex 和 Antigravity 的本地 SQLite，不调用模型、不检查认证、不修改任务数据。默认同时读取两边数据库：

```bash
rtk node scripts/task-timing-report.mjs
```

只看一端、限定派发日期、单个 swarm 或输出 JSON：

```bash
rtk node scripts/task-timing-report.mjs --host agy --since 2026-11-20
rtk node scripts/task-timing-report.mjs --host codex --swarm sw-12345678
rtk node scripts/task-timing-report.mjs --limit 20 --json
rtk node scripts/task-timing-report.mjs --db /path/to/poly-swarm.db --json
```

默认位置是 `~/.codex/poly-swarm/data/poly-swarm.db` 和 `~/.gemini/antigravity/plugin_data/poly-swarm/poly-swarm.db`。自定义路径只打开读连接；路径不存在、结构不兼容或缺少必需表时会报错，不会自动建库或迁移。

脚本按每个有派发边的 swarm 计算从首次协调者派发到已关闭 swarm 的最后一个 `done`、`review_pass` 或 `merged` 事件的墙钟时间；运行中的 swarm 即使某个 worker 已发 `[done]` 仍保持开放，已关闭但缺少末端事件时才使用 `swarms.updated_at`。turn 执行时间按数据库记录的 `duration_ms` 求和；同时报告 turn 时间窗并集和墙钟中未落在任何 turn 活动窗内的时间。审校执行时间是其中 verifier/reviewer turn 的求和，仍可能与作者执行重叠。

有原始派单消息时，以消息时间为起点，派发边只用于确认发生过派发；边可能在首轮启动后才入账。无消息序号的工作流派发边若能按轮次 ID、团队和席位匹配，取该轮启动与边入账的较早时间，否则回退到边的时间。未关闭波次的观察截止点至少覆盖已记录的轮次活动，不据此推断任务完成。

审校统计按证据分层：`worker_delivery_reviews` 中 `applied_to_state=1`、非 `backfill`、reviewer 独立角色、同一个已完成只读 turn、board verdict 与审查 SHA 相符的记录，才计入已应用的独立正式审校。没有应用账本但能从只读 verifier turn、审校员到作者的绑定关系和完整 SHA 复核的历史消息，会单独报告；它可以证明有独立审校活动，不能证明历史状态门禁已结算。其余 `review_pass` / `review_fail` 只算未核实标记，因此协调者手工审查不会冒充正式审校。

跨 SHA 的同一缺陷只按审校正文中显式、非缩进、非引用的一行 `Finding-ID: <id>` 识别；围栏代码块（反引号或 `~~~`）里的文字会忽略。ID 格式遵循实时解析规则：以字母开头，后跟 2–63 个字母、数字、点、下划线、斜线或连字符。只统计同一作者下的已应用正式 `review_fail` 中同一标识出现在至少两个不同完整 SHA 的情况，避免不同作者碰巧使用相同 ID 被误算为复发。旧记录没有稳定 ID 时脚本会报告证据覆盖缺失，不根据相似描述猜测“同一缺陷”。

如果已完成只读 verifier 的 `update` 正文中嵌有 `[review_fail]` 或 `[review_pass]` 及完整 SHA，而之后 10 分钟内同一个 verifier 对同一 SHA、同一决策成功落账，脚本会另计为同 SHA 的 verdict 格式补发候选，并报告两条 board message 间隔。这不会计作新增代码 revision。`update` 中的审校 fail 标记另列为未应用候选；它提醒 `applied fail=0` 不等于“没有实质退回”，但候选仍需结合原始事件和提交判断，不能作为已生效正式裁决。

修订记录只报告 `worker_deliverables` 行数；当前 schema 没有返修原因字段，所以不能区分功能修复、补测或格式补发。首派 brief 和返修 brief 的准确度也无法只靠耗时字段证明，应结合审校标注的 Finding-ID 和同一提交的累计差异复核。

故障间隔的失败起点只来自当前筛选中的 swarm；后续成功 turn 可跨 swarm 匹配，但要求相同 backend 与公司/账号稳定标识。两侧都缺少稳定标识时，才在同一 swarm 内按 worker 名匹配，避免跨 swarm 同名员工被错误连接。结果是“失败后再次成功执行间隔”，不代表 provider 的可用性恢复时间，也不将账号额度问题解释为系统服务中断。

结果适合用作前后对照的基线，不应把一次样本当作改造已缩短时间的证明。需要对照同类任务、同一宿主以及带有稳定 Finding-ID 的新审校记录；确认真实时间改善仍需后续可比任务样本。
