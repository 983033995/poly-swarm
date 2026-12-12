# Poly Swarm 竞品调研与战略规划报告

> 编制日期：2026-12-08 · 证据基线：仓库 HEAD `59b44cc` + 本机双宿主 SQLite 实测 + 三路外部侦察 + 对抗复核
> 所有内部数字来自本机数据库与源码实测，非文档声明；外部数字均标注来源与获取日期。

---

## 执行摘要

**核心结论：Poly Swarm 的技术主张成立且工程实现扎实，但存在一个「门禁强度与承诺不符」的结构性缺陷；同时其商业前提正被市场证据双向挤压。**

三句话概括：

1. **技术护城河是真的，但比宣称的要窄。** 「完整 SHA + 跨厂商 + 严格只读」组合门禁在本轮调研的 12 个开源项目中未找到等价实现。但 `hasOsReadonlySandbox` 字段在 9 个适配器中**只有 codex 和 trae 声明为 true**——承担 59% 工作量的 agy 只靠 `--mode plan` + 自然语言提示词，无任何 OS 级强制。
2. **审校门禁存在一条可利用的放行路径。** `engine.ts:5671` 判定 `auditOnly = (workspace_mode === "inherit")`，而 `policy.ts:166` 中 `verifier` 默认正是 `inherit`。审校员在共享工作区写入时**不回滚、不置错误、只记 system 事件，轮次仍为 `ok: true`**，门禁照常放行。
3. **市场双向挤压。** 需求侧被验证（Greptile 以 $750M 估值做同一件事，称「最好的公司用多个 coding agent，全部变更过 Greptile 这一独立验证层」）；但同赛道开源竞品 Vibe Kanban（28,937★）已于 2026-04-10 关闭公司，理由是「绝大多数是免费用户，找不到让我们兴奋的商业模式」。Poly Swarm 当前 1 star / 0 issue，尚未进入商业验证阶段。

---

## 一、项目定位与核心功能

### 1.1 定位

在**已有的 AI 编程宿主聊天内**，把一次代码改动派发给**本机已登录的多家官方编程 CLI**协作完成。区别于 API 网关/协议反代：各家 CLI 保留自己的登录态、模型清单、权限边界与套餐额度。

### 1.2 核心功能（按机制分类）

| 机制 | 实现 | 实测状态 |
|---|---|---|
| **异构 CLI 编排** | 9 家内置适配器 + `custom:<slug>` ACP 桥 | 本机装 7/9（claude、trae 未装） |
| **git worktree 隔离** | `share` / `branch` / `inherit` 三模式 | 写作者默认 `share` |
| **跨厂商严格只读审校** | `supportsStrictReadonly` + `hasOsReadonlySandbox` 双字段 | **仅 codex/trae 有 OS 沙箱** |
| **SHA 绑定合并门禁** | 完整 40/64 位 SHA + `[review_pass]` + 干净 HEAD + 厂商独立性 | 实测 2 次成功合并 |
| **共享黑板** | `#seq` 引用 + `@mention` 门铃唤醒 | Codex 库 719 条消息 |
| **岗位与调度** | 16 个内置身份 + 4 层加权（builtin→global→project→session→explicit） | `economy`/`rigorous`/`auto` |
| **用量账本** | token / cost / accuracy 记录 | cost 仅 14% 有值 |
| **MCP Apps 内嵌 UI** | 2 个 UI 资源 + 10 Model 工具 + 19 App-Only 工具 | `projected: true` 瘦快照 |
| **宿主覆盖** | Antigravity / Codex 桌面 / WorkBuddy / 独立 HTTP 看板 | 任务数据**不互通** |

### 1.3 目标用户

本机已用两家以上编程 CLI、反复做需要独立复核的 Git 变更的**个人开发者与小团队**。次级画像：需要代码溯源审计证据的合规敏感团队。

---

## 二、实测内部基线（决定性证据）

> 数据来源：`~/.codex/poly-swarm/data/poly-swarm.db`（32MB）与 `~/.poly-swarm/workbuddy/data/poly-swarm.db`（745KB），2026-12-08 直接 SQLite 读取。

### 2.1 交付漏斗

| 指标 | Codex 宿主 | WorkBuddy 宿主 |
|---|---:|---:|
| swarm | 72 | 8 |
| worker | 143 | 19 |
| turn | 311 | 20 |
| deliverable | 57 | **0** |
| review | 15 | **0** |
| **merge** | **2** | **0** |

**311 轮 → 57 交付 → 15 审校 → 2 合并。** 审校裁决 `pass 3 / fail 12`（通过率 20%）。

> ⚠️ 解读约束（对抗复核结论）：轮次与交付非同一单位，311 轮含调研/重试/未完成任务；15 次审校可能重复针对少数交付，3/15 的 95% Wilson 区间约 7%–45%。**不能据此断言「产品走不通」，但可确认系统内成功闭环样本极少。**

### 2.2 关键结构性问题

| 问题 | 实测值 | 含义 |
|---|---|---|
| **成本可见性** | `cost_usd` 仅 44/311（14%） | 「省用量」策略缺数据基础 |
| **后端集中度** | agy 182 / codex 63 / codebuddy 34 / cursor 16 / grok 13 / qoder 2 | **agy 占 59%**，与「异构」定位矛盾 |
| **宿主割裂** | Codex 72 swarm vs WorkBuddy 8 swarm | `--share-talent` 只共享名册，任务数据隔离 |
| **单轮耗时** | 均值 340 秒（5.7 分钟），最长 1803 秒 | 15 分钟首交付目标存疑 |
| **社区规模** | **1 star / 1 fork / 0 issue**，仓库创建 12 天 | 零外部用户，无真实反馈 |
| **代码体量** | `engine.ts` 9,253 行 / `db.ts` 6,892 行 / `app.ts` 6,337 行 | 维护风险信号 |

### 2.3 工程基建（正面）

`pnpm run typecheck` 实测通过；CI 含 2MiB 包体预算门禁；28 个测试文件；`dist/dashboard.html` 现为 1,744,041 B（距上限余 353,111 B，v0.6 减包已见效）。规范文档完备（AGENTS.md / CONTRIBUTING.md / HANDOFF.md）。

---

## 三、核心缺陷：门禁强度与承诺不符

### 3.1 缺陷链（源码级定位）

**第一层：只读强度分层未在门禁中区分**

```
src/core/adapters/base.ts:148   hasOsReadonlySandbox?: boolean;
src/core/adapters/codex.ts:88   hasOsReadonlySandbox: true
src/core/adapters/trae.ts:26    hasOsReadonlySandbox: true
// agy / grok / cursor / qoder / codebuddy —— 均未声明
```

承担 59% 工作量的 `agy`：
- `agy.ts:51` 声明 `supportsStrictReadonly: true`
- `agy.ts:91-92` 仅传 `--mode plan`
- `agy.ts:29-33` 追加自然语言提示词 `"Do not use run_command, shell commands..."`
- 官方文档定义 `--mode plan` 为「Prepends the `/plan` instruction prefix」，权限 override 仍优先，**无 OS 级只读保证**

**第二层：`verifier` 默认共享工作区，写入只审计不回滚**

```
policy.ts:166    verifier: { workspace_mode: "inherit" }
engine.ts:5671   const auditOnly = worker.workspace_mode === "inherit";
engine.ts:5677   detectAndRollbackUnauthorizedWrites(..., { dryRun: auditOnly })
worktree.ts:661-668  dryRun → { reverted: [], unreverted: [],
                               skippedReason: "shared_strict_readonly_audit" }
engine.ts:5728-5737  → 仅插入 kind:"system" 事件，res 不改，轮次仍 ok:true
```

**对比 `share` 模式**（`engine.ts:5738-5767`）：写入会回滚并置 `errorKind: "unauthorized_write"`，进而在 `engine.ts:2700 / 3014` 的 `turn.error_kind !== "none"` 校验中被拒。

**结论：`verifier` 走 `inherit` 时，审校员写入 → 只记 system 事件 → 轮次 `ok: true` → 门禁照常放行。**

### 3.2 正确认定的风险边界（经对抗复核修正）

| 曾被高估的判断 | 修正后的事实 |
|---|---|
| ❌「门禁只检查静态布尔，无运行时校验」 | ✅ 有运行前快照（`engine.ts:5595`）+ 写入检测（`5765`）+ `error_kind` 门禁校验（`2700/3014`） |
| ❌「agy 纯提示词，无任何技术限制」 | ✅ 官方 headless 文档称需批准而无法获得的动作会被策略拒绝；且不传 `--dangerously-skip-permissions` |
| ❌「grok read-only 沙箱 fail-open」 | ✅ **当前官方源码为 fail-closed**：`apply_sandbox` 计算 `requires_protection = is_custom \|\| needs_hooks`，`ReadOnly` 触发 `needs_hooks`，失败即 `exit(1)`。仅 `devbox`/`off` 是已实测的继续路径 |
| ❌「越权写入必然绕过 SHA 门禁」 | ✅ 篡改受审提交会导致 SHA 过期或工作区变脏；**代码外泄不需要合并**，两条攻击链须分开 |

### 3.3 残留的真实风险（按严重度）

| 级别 | 风险 | 证据要求 |
|---|---|---|
| **P0** | `verifier`+`inherit` 下审校写入不阻断裁决 | 需固定版本端到端复现：写入→裁决→合并 |
| **P1** | 快照盲区：`git status --porcelain -uall` 不覆盖 gitignore 文件、仓库外路径、写后恢复、瞬时写入、网络副作用 | 需受控测试（不改真实资产） |
| **P1** | macOS 上 grok `read-only` 网络限制为 **no-op**（官方原文），审校方可联网；`restrict_network` 在 macOS 同样无效 | 需受控外传测试 |
| **P1** | 跨厂商 ≠ 独立：共同提示注入、共享黑板污染、相似训练数据可致相关错误；worktree 不是进程沙箱 | 需对抗任务与错误相关性对照 |
| **P2** | README:80 写 grok 用 `--permission-mode plan`，代码实际是 `--sandbox read-only` + 4 条 deny（实现更严谨，文档失准） | 直接可修 |

---

## 四、竞品对比

### 4.1 开源项目（GitHub API 实测，2026-12-08）

| 项目 | Stars | 创建 | 语言 | License | 状态 |
|---|---:|---|---|---|---|
| OpenHands | 95,107 | 2024-03 | TS | MIT | 活跃 |
| Aider | 50,394 | 2023-05 | Python | Apache-2.0 | 活跃 |
| AutoGen | 61,976 | 2023-08 | Python | MIT(代码) | **已归档** |
| CrewAI | 61,616 | 2023-10 | Python | MIT | 活跃 |
| LangGraph | 45,971 | 2023-08 | Python | MIT | 活跃 |
| **Vibe Kanban** | **28,937** | 2025-06 | Rust | Apache-2.0 | **公司已关闭** |
| OpenAI Swarm | 22,214 | 2024-02 | Python | MIT | 已被取代 |
| **Gas Town** | 19,026 | 2025-12 | Go | MIT | 活跃 |
| **Paradev**（原 Superset） | **17,266** | 2025-10 | TS | MIT | 活跃 |
| Claude Squad | 8,943 | 2025-03 | Go | AGPL-3.0 | 活跃 |
| Sculptor | 289 | 2025-08 | Python | MIT | research preview |
| Overstory | 1,314 | 2026-02 | TS | MIT | **已归档** |
| **Poly Swarm** | **1** | 2026-11 | TS | MIT | 活跃 |

### 4.2 功能覆盖对比（高相关竞品）

| 能力 | Poly Swarm | Vibe Kanban | Paradev | Gas Town | OpenHands | Claude Squad |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| 多家官方 CLI | ✅ 9 家 | ✅ 10 家 | ✅ 任意 | ✅ 12+ | ✅ ACP | ✅ 4 家 |
| **复用本机订阅** | ✅ | ✅ | ✅ | ✅ | ✅ | 部分 |
| git worktree 隔离 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 并行多 agent | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **跨厂商只读审校** | ✅ | 未查到 | 未查到 | 部分(Refinery) | 未查到 | 未查到 |
| **完整 SHA 绑定门禁** | ✅ | 未查到 | 未查到 | 未查到 | 未查到 | 未查到 |
| 共享黑板 | ✅ | 未查到 | 未查到 | ✅ mail | 未查到 | 未查到 |
| 角色模板 | ✅ 16 岗 | 未查到 | ✅ skill | ✅ 多岗 | 未查到 | 未查到 |
| DAG 任务图 | ❌ 明确不做 | 部分 | 部分 | ✅ Formula | ✅ | 未查到 |
| 用量/成本统计 | ⚠️ 14% 有值 | 未查到 | 未查到 | 未查到 | 未查到 | 未查到 |
| 宿主聊天内嵌 UI | ✅ MCP Apps | ❌ 独立应用 | ❌ 桌面 | ❌ tmux | ❌ Canvas | ❌ TUI |
| 失败恢复 | ✅ | 部分 | ✅ resume | ✅ checkpoint | 部分 | ✅ |

> **重要限定：所有「未查到」均不等于「无」。** 本轮为有限范围检索，未找到直接证据不代表竞品不存在该能力。

### 4.3 商业模式与市场表现

| 产品 | 商业模式 | 市场证据 |
|---|---|---|
| **Vibe Kanban** | 开源 + 商业版 → **失败** | 2026-04-10 关闭 bloop 公司。官方原文：「the vast majority are free users and we couldn't find a business model that we could get excited about」。远程服务 30 天后移除，项目转社区维护 |
| **Conductor** | 专有，BYO 订阅 | 2026-11 加入 Meta。Cloud 曾宣布关闭，但公告末尾追加「Plans have changed! We'll still be developing Conductor.」，12/3–4 changelog 仍在更新云功能——**关停现状未证实** |
| **Greptile** | SaaS + 企业自托管 | 2026-10-19 完成 $50M B 轮（Menlo 领投），**估值 $750M**；官方称日审 >1% GitHub PR，客户含 Nvidia、Coinbase、Vanta |
| **CodeRabbit** | SaaS（Carrots，1=$1） | $60M B 轮，累计 $88M |
| **Qodo** | 按 credit（$0.015） | 2026-03 $70M B 轮，累计 $120M |
| **Paradev** | 免费本地 + Pro $20/$16年付 + Team $60 + Ultra $200 | 17,266★，明确自称「open-source Codex App and Conductor alternative」 |
| **Sculptor** | MIT 免费 | 官方定位 experimental research preview，明言预期错误 |
| **Poly Swarm** | MIT，无商业化 | 1★ / 0 issue |

**主流定价带（官方页直读）：** Codex/Claude 订阅制；Antigravity 免费档含并行后台 agents；Copilot Pro $10 / Pro+ $39 / Max $100；Devin Pro $20 / Max $200；Factory Pro $20；Augment Standard $20；Amp Individual $20；Zed Pro $10；Cline 免费 BYOK；Warp Scale $250/团队 + usage；Bito Team $12；Sourcery Team $24。

### 4.4 「独特路径」主张被推翻

| 曾主张 | 反例 | 结论 |
|---|---|---|
| 「不做 API 反代、复用本机订阅是独特路径」 | Conductor 明确「Bring your own subscriptions and keys」；Paradev 明确「不 proxy API、复用 Claude Code/Codex/OpenCode/任意 CLI 账号」；Sculptor 明确「复用 Claude plan、不转售 token」 | ❌ **不独特**，是赛道标准做法 |
| 「开源界唯一 SHA 门禁」 | 12 个项目中未找到等价组合 | ⚠️ **证据不足**（未找到 ≠ 不存在），且「组合唯一」可能是检索方式造成的伪独特性 |
| 「本地隐私替代 Greptile」 | Greptile 官方定价页**已有企业自托管**；且 Poly Swarm 调度的官方 CLI 仍会把代码发给各家模型厂商——**少一个中间商 ≠ 代码不出机** | ❌ 需重新论证 |

---

## 五、市场需求证据（双向）

### 5.1 支持性证据

- **多工具使用是常态**：SO 2026（n=11,919）典型一周用 2 种 AI 工具 34.4%、3–5 种 40.5%，合计 74.9%。⚠️ 但题目是「不同 AI products」，**不是同时开多 CLI**。
- **验证需求真实**：Greptile 官方称「最好的公司用多个 coding agent，并把所有变更过 Greptile 这一独立验证层」。
- **信任缺口**：SO 2026（n=14,304）48.0% 仅在容易验证时才信任 AI 输出。
- **自我纠错缺陷**：Huang 等《LLMs Cannot Self-Correct Reasoning Yet》（UIUC/Google DeepMind, ICLR 2024）；Xu 等《Pride and Prejudice: LLM Amplifies Self-Bias in Self-Refinement》（ACL 2024）。⚠️ **两篇均未直接验证「跨厂商代码审查优于单模型」。**

### 5.2 反向证据

- **SO 2026-05-27 pulse（约 1,100 人）**：59% 工作中用 agents，但 **68% 偏好可预测的 single-agent 而非复杂 multi-agent**；63% 很少/从不全自动；60% 阻挡未经批准的系统变更。
- **切换工具原因**（SO 2026）：better output 25.1%、lower cost 6.4%、原工具太贵/受限 3.3%——**不能证明「为省额度混用 CLI」**。
- **编码 agent 集中度**（n=12,255）：Claude Code 65.5%、Copilot 58.7%、Codex 29.5%、Cursor 25.5%、Antigravity 16.0%、OpenCode 13.6%。

### 5.3 协议依赖风险

| 协议 | 现状 | 风险 |
|---|---|---|
| **MCP** | 最新规范 **2026-07-28**（非 2025-11-25）；**MCP Apps 2026-01-26 Stable**（非提案） | ext-apps 仓库**无正式 supported host implementation**（仅 basic-host 示例）；官方 client matrix 是社区维护，**未出现 Antigravity/Codex/WorkBuddy**（未找到 ≠ 不支持） |
| **ACP** | v1 稳定；**v2 于 2026-11-20 Draft→Preview，未冻结** | Preview **未含 remote transports、steering/queueing** |
| **A2A** | v1.0 2026-03-12 stable，最新 v1.0.1 | — |
| **AG-UI** | 1.0 stable frozen | 与 MCP Apps 路线不同（事件流 vs HTML 资源） |
| Codex 沙箱 | macOS 用 Seatbelt | 官方明确 **stdio MCP server 启动命令默认不沙箱** |

**各家只读语义差异（官方核实）：** codex `--sandbox read-only`（OS 级）；trae 同；cursor `--mode=ask`（文档未承诺 OS 只读边界）；claude `--permission-mode plan`（可读、可运行 auto classifier 允许的命令，SDK 下 shell/WebFetch/MCP 有例外）；gemini 真实旗是 `--approval-mode=plan`（可写 plans 目录 `.md`）；antigravity `--mode=plan`（指令前缀，权限 override 优先）；grok `--sandbox read-only`（Seatbelt，当前源码 fail-closed）。

---

## 六、差异化机会（修正后）

| 机会 | 成立度 | 说明 |
|---|---|---|
| **完整 SHA + 跨厂商 + 只读审校的门禁组合** | ⭐⭐⭐ 真实但需加固 | 调研范围内未见等价实现，但门禁强度须先修到与承诺一致 |
| **宿主聊天内嵌 UI（MCP Apps）** | ⭐⭐⭐ 较独特 | 竞品多为独立应用/桌面/TUI；MCP Apps 已 Stable，路线可行 |
| **本机隐私 + 零边际现金成本** | ⭐⭐ 需重新论证 | Greptile 有自托管；且代码仍发给模型厂商。须改为「无第三方留存」而非「代码不出机」 |
| **复用订阅** | ⭐ 不构成差异 | 已是赛道标准 |
| **合规溯源（EU AI Act）** | ⭐⭐ 待验证 | 「可追溯日志」不等于合规；须核实法律义务原文 |

---

## 七、发展规划

### 阶段一：短期优化（0–4 周）—— 修门禁强度

**目标：让门禁强度与对外承诺一致。**

| 优先级 | 任务 | 验收指标 | 资源 |
|:---:|---|---|---|
| **P0-1** | `verifier` 的 `workspace_mode` 从 `inherit` 改为 `share`；或对 `inherit` 审校轮次将 `unauthorized_write` 纳入 `error_kind` 阻断 | 端到端测试：审校员写入 → 裁决被拒（`errorKind` 非 none）→ 合并被拒。`pnpm test` 新增至少 2 个回归用例 | 1 人 × 3 天 |
| **P0-2** | 门禁按 `hasOsReadonlySandbox` 分层：无 OS 沙箱的后端不得担任**正式合并审校**，仅可做辅助审校 | `agy`/`grok`/`cursor`/`qoder`/`codebuddy` 任审校 → 合并被拒；候选池 UI 明确标注「仅 codex/trae 可正式审校」 | 1 人 × 3 天 |
| **P0-3** | 审校轮次启动前沙箱自检 + 读 `~/.grok/sessions/sandbox-events.jsonl`（`event_type: ApplyFailed` / `enforced: false`），绑定本次进程而非读旧记录 | 沙箱未生效 → 轮次 fail-closed；测试覆盖 `ApplyFailed` 场景 | 1 人 × 3 天 |
| **P1-1** | 修 README:80 grok 描述（`--sandbox read-only` + 4 条 deny） | 文档与代码一致 | 0.5 天 |
| **P1-2** | 补 `cost_usd` 采集缺口（当前 14%） | 覆盖率达 90%+；或明确标注「订阅制无美元成本」并改用额度指标 | 1 人 × 5 天 |
| **P1-3** | 核实 ToS 合规：调度本机已登录官方 CLI 是否违反厂商条款 | 取得各家 ToS 原文引用；风险清单与缓解方案 | 1 人 × 3 天 |
| **P1-4** | 修 macOS 网络盲区：审校轮次在 macOS 无法断网，需在文档与 UI 明确告知 | 文档明示；评估自定义 profile `deny` 能否缓解 | 1 人 × 2 天 |

### 阶段二：中期扩展（1–3 月）—— 验证真实价值

**目标：证明「值得重复使用」，而非扩大功能面。**

| 优先级 | 任务 | 验收指标 | 资源 |
|:---:|---|---|---|
| **P2-1** | 招募 8 位符合画像的试用者（本机已用 2+ 家 CLI） | ≥6 位无需协助，在 15 分钟内拿到首份经独立审校的交付；记录每个阻塞步骤 | 1 人 × 2 周 |
| **P2-2** | 对照实验：同一批用户、同一批真实小任务，比较「原生 CLI + 手动第二意见」vs Poly Swarm | 人手协调时间中位数比 ≤0.80；确认前发现的有效问题数；实际用量可见性 | 1 人 × 3 周 |
| **P2-3** | 主指标：**已首次成功用户中，7 天内主动完成第二次独立审校交付的比例** | 小样本目标过半；达不到则收窄为「按需审查工具」，不竞逐通用调度器 | 持续 |
| **P2-4** | 拆分超大文件：`engine.ts`(9,253) / `db.ts`(6,892) / `app.ts`(6,337)，沿「派发准备→执行→验收投影」切分 | 每文件 <2,500 行；`pnpm test` 全绿；禁止重写数据层 | 2 人 × 4 周 |
| **P2-5** | 统一宿主任务数据（当前 Codex 72 swarm vs WorkBuddy 8 swarm 完全隔离） | 跨宿主可查看同一任务历史；或明确文档化「隔离是设计选择」 | 1 人 × 2 周 |
| **P2-6** | 提升审校通过率：分析 12 次 `fail` 的失败原因（有效拦截 vs 误报 vs 故意缺陷测试） | 首审通过率从 20% 提升；**但不得放松门禁换通过率** | 1 人 × 2 周 |

### 阶段三：长期演进（3–12 月）—— 只放大有效路径

| 方向 | 内容 | 前置条件 |
|---|---|---|
| **合规审计定位** | 输出可审阅的 PR 证据摘要（谁审过、审的哪个 SHA、厂商独立性）；对接 EU AI Act 溯源要求 | 先核实法律义务原文；「可追溯日志」≠ 合规 |
| **企业自托管** | 本地部署、无第三方留存、SOC2 友好 | P2-1/2/3 验证真实需求后 |
| **审校质量研究** | 与学术机构合作做「跨厂商审查 vs 单模型自审」的对照实验——**目前两篇论文都未直接验证这一点** | 需真实任务集与缺陷标注 |
| **明确不做** | 不复刻宿主原生 DAG；不做 API 反代；不为本地看板引入外部账号体系；不竞逐最大并发或最复杂任务图 | 保持 |

---

## 八、关键风险清单

| 级别 | 风险 | 缓解 |
|:---:|---|---|
| **P0** | `verifier`+`inherit` 审校写入不阻断裁决 | P0-1 |
| **P0** | 59% 工作量依赖的 agy 无 OS 沙箱，却可任正式审校 | P0-2 |
| **P1** | 商业模式：同赛道 Vibe Kanban（28,937★）因「多数免费用户」关闭公司 | 先验证留存，再谈商业化 |
| **P1** | 竞争：Greptile $750M 估值做同一验证层；Paradev 17,266★ 定位高度重叠 | 聚焦「本机 + 宿主内嵌 + 无第三方留存」 |
| **P1** | 需求反向证据：68% 偏好 single-agent | 用 P2-2 对照实验实测，不靠推断 |
| **P1** | 协议依赖：MCP Apps 无正式 host implementation；ACP v2 未冻结且缺 steering/queueing | 固定协议版本；端到端兼容测试 |
| **P1** | 平台：Codex 官方称 stdio MCP server 默认不沙箱 | 单独核查 MCP 工具授权范围 |
| **P1** | macOS 网络限制 no-op，审校方可联网 | P1-4 文档化 + 评估 deny 缓解 |
| **P1** | ToS 合规未核实 | P1-3 |
| **P2** | 跨厂商 ≠ 独立：共同提示注入、黑板污染、相似训练数据 | 对抗任务与错误相关性测试 |
| **P2** | 快照盲区（gitignore/仓库外/瞬时写入/网络） | 受控测试 |
| **P2** | 超大文件维护风险 | P2-4 |
| **P2** | 零外部用户，1★ / 0 issue | P2-1 |

---

## 九、证据缺口（诚实声明）

以下内容本轮**未取得**，不得据此推断：

- **ToS 原文**：各家 CLI 关于自动化、账号共享、额度使用的条款——**一项都未查到**
- **本机越权实测**：未在真实环境验证审校员越权写入（沙箱内 agy 认证超时；`auth` 未完成）
- **竞品 SHA 门禁**：未找到 ≠ 不存在；未核查外部 CI / 分支保护的功能等价路径
- **MCP Apps 宿主支持**：未取得 Antigravity / Codex 桌面 / WorkBuddy 的可复核版本矩阵
- **竞品社区细节**：contributor 精确人数、release 频率、issue 响应中位数多数未采
- **Conductor 现状**：Cloud 关停与否存在来源冲突（公告 vs 12/3–4 changelog 仍更新云功能）
- **市场规模 / AI 代码缺陷率 / 合规强制审计条款**：未查到可核数据
- **「跨厂商审查优于单模型」**：**无任何生产实证或直接研究支持**

---

## 附：审查记录摘要

| 环节 | 执行者 | 发现 | 处置 |
|---|---|---|---|
| 外部调研（开源） | scout-oss2 | 12 项目 API 指标 + 21 条功能/限制事实；发现 Vibe Kanban 公司关闭、Superset→Paradev 改名改许可、AutoGen/Overstory 归档 | 已采纳并独立复核 API 数字 |
| 外部调研（商业） | scout-comm2 | 35 项产品 + 定价；发现 Greptile $50M B/$750M、Conductor 入 Meta、Cursor 改订阅制 | 已采纳；标注定价版本冲突 |
| 外部调研（协议） | scout-proto2 | 29 条协议/市场事实；**推翻我方 grok fail-open 判断**（当前源码为 fail-closed） | 已修正结论 |
| 对抗复核 | duelist | **27 条攻击，9 条 P0/P1 推翻或限定我方结论** | 全部采纳并修正 |
| 源码复核 | 本方 | 逐条核实 duelist 反驳，定位 `engine.ts:5671` + `policy.ts:166` 缺陷链 | 修正后写入报告 |

**被推翻的原判断（已修正）：**
1. ❌「门禁只检查静态布尔，无运行时校验」→ ✅ 有快照 + 写入检测 + `error_kind` 校验
2. ❌「agy 纯提示词无技术限制」→ ✅ 有策略层拒绝，且不传跳过权限参数
3. ❌「grok read-only fail-open」→ ✅ 当前官方源码 fail-closed，仅 devbox/off 继续
4. ❌「复用订阅是独特路径」→ ✅ Conductor/Paradev/Sculptor 均如此
5. ❌「本地隐私替代 Greptile」→ ✅ Greptile 有自托管，且代码仍发给模型厂商
6. ❌「311→2 合并证明产品走不通」→ ✅ 样本与口径不足，只能说闭环样本极少
7. ❌「20% 通过率意味着返修昂贵」→ ✅ 3/15 置信区间 7%–45%，且可能是有效拦截
8. ❌「开源界唯一 SHA 门禁」→ ✅ 证据不足，未找到 ≠ 不存在

**结论置信度声明：** 缺陷链定位基于源码静态分析 + 数据库实测，**未做端到端越权复现**；外部竞品数据基于官方文档与 API，未做实跑基准。P0 定级建议在完成端到端复现后再最终确认。
