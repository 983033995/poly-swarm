# AGENTS.md — Poly-Swarm 项目规范

> 上手背景、完整架构、接口与待办清单请先阅读：[HANDOFF.md](./HANDOFF.md)。

## 构建、测试与插件安装命令

- 类型检查：`pnpm run typecheck`
- 全量构建：`pnpm run build`（产出 `dist/server.mjs` 与单文件 `dist/dashboard.html`）
- 自动化测试：`pnpm test`（全本地 Mock + 临时 Git 仓库 + Stdio MCP 端到端）
- 同步更新 Antigravity 插件：`pnpm run install-plugin`（安装至 `~/.gemini/config/plugins/poly-swarm/`）
- 安装 Codex 本地插件：`pnpm run install-codex-plugin`（macOS，本机 marketplace + 独立 LaunchAgent）

## 本仓库硬约束

1. **严禁 `console.log`**：所有服务端（`src/core/`、`src/server/`）日志必须使用 `console.error`，防止破坏 MCP `stdio` JSON-RPC 帧。
2. **MCP SDK 与运行时约定**：保持 `@modelcontextprotocol/server@^2.4.0` + `@modelcontextprotocol/ext-apps@^2.0.4` + `zod@^4.6.0`；`esbuild` 打包时保持 `external: ["node:*"]`；`node:sqlite` 返回行注意通过 `{ ...row }` 规整后再序列化。
3. **前端单文件与主题安全**：`src/ui/` 必须通过 `scripts/build.mjs` 编译成零外链内联 HTML（IIFE）；所有动态内容写入 DOM 前必须转义，严禁在 `app.connect()` 之前遗漏 handler 注册。
4. **测试严禁烧外部额度**：`pnpm test` 必须 100% 走 `MockAdapter` 或本地假脚本，严禁触发真实付费模型推理或探测任何认证接口。
5. **独立 Git 边界**：仅在本仓库目录内操作 `git`，严禁触碰外层父仓库或手改 `~/.gemini/config/config.json`。每次修改功能后必须跑通 `typecheck` + `build` + `test`，若需在 Antigravity 生效同步执行 `pnpm run install-plugin`。
6. **派发后的自检**：核对成员是否实际交付。只读 AGY 的简报限制在工作区内，使用 `list_dir`、`grep_search`、`read_file`；不要要求 `run_command`（包括只读 shell 命令）、执行测试或访问外部媒体。自动正式审校由系统附提交 SHA 的完整差异，证据不足时标记阻塞。遇到拒绝不得绕过。CLI 报错应先读真实轨迹，区分权限、排队和连接故障。只读任务的连接故障可有界重试，不自动重放写任务。
7. **派单以结果为先**：复杂首派与返修写明单一目标、已有证据、责任人和可验证交付，具体权限置后。审查未覆盖完由原审校员续审；同类缺陷反复出现先核对共用规则和遗漏场景，不以“再改几行即可通过”代替验收。
8. **工作台首屏**：优先展示在岗成员席位图，保留用户隐藏或折叠的选择。团队默认编排放在「团队架构」，本次任务的交付操作放在「流程」页，不在工作台重复配置。
9. **先定位文件再读取**：只读简报按实际工位核实路径，指向仓外的软链接不是仓内材料。必读文件声明在 `required_files`，不用正文路径代替；跨仓只给获准摘录。文件不存在时用允许的目录或搜索工具重新定位，跳过不存在的可选文件，不猜文件名。AGY 读取被拒后不得自动重放，进度文字不能当最终答复。
10. **派单材料可达性**：定向、自动及多人计划都按执行席或步骤分配必读文件、取证方式和材料；跨仓、跨版本证据由主会话核对提交并只向目标成员提供必要源码片段。需要本人执行时以当轮成功轨迹为证；不要把宿主代查、路径、短 SHA 或“可以跑 Git”的文字当作权限或本人执行证据。
11. **原生席验收**：账本入库不等于工作台可见。用同一真实波次核对席位、图谱、时间线、群聊摘要与人力用量；区分历史参与、当前在线、宿主自报和请求级采样，不补造消息或重复派发。WorkBuddy 成员发回答案不等于任务完成；独立核实宿主终态，未确认前只记进度，禁止在验收简报里预写成功结论。
