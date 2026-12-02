# Contributing to Poly Swarm

感谢关注并参与 Poly Swarm 开发。请遵循以下分支模型、工程规范与测试红线，以保证核心调度、审校门禁和宿主插件稳定性。

---

## 1. 分支管理规范

- **`main`**：唯一稳定发布主线，所有提交必须通过 `pnpm run typecheck`、`pnpm run build` 与 `pnpm test`，且确认 `dist/dashboard.html <= 2 MiB`。
- **功能开发**：`feat/<short-topic>`（例如 `feat/v0.6-team-flow`）
- **缺陷修复**：`fix/<short-topic>`（例如 `fix/acp-drain-timeout`）
- **文档与规范**：`docs/<short-topic>`
- **发布准备**：`release/v<major>.<minor>.<patch>`

> 新建本地分支时请保持独立开发边界，合入前先做自身/跨模型只读 diff 自检并确保不混入未跟踪的临时文件或个人配置。

---

## 2. 本地环境与必备校验

推荐环境：**macOS、Node.js >= 22（推荐 26）、pnpm 10、Git**。

```bash
pnpm install --frozen-lockfile
pnpm run typecheck   # 严格 TypeScript 检查
pnpm run build       # 生成 dist/server.mjs、dist/hook.mjs 与 3 个零外链单文件 HTML
pnpm test            # 编译并运行 tests/*.test.ts 全量套件
```

若修改了本地插件安装产物并需要在本机宿主验证：
- Antigravity：`pnpm run install-plugin`
- Codex 桌面端：`pnpm run install-codex-plugin`
- WorkBuddy：`pnpm run install-workbuddy-plugin`

> 注意：安装脚本仅更新磁盘产物，常驻 LaunchAgent 或已打开的宿主进程需重启/重连后才加载新版本。

---

## 3. 代码硬红线（PR 必审项）

1. **服务端严禁 `console.log`**：MCP 运行于 `stdio`，`src/core/` 与 `src/server/` 下所有日志统一使用 `console.error`。
2. **测试严禁触发真实外部调用**：`pnpm test` 必须 100% 走 `MockAdapter`、本地假脚本与临时 Git 仓库，严禁触碰外部 API、用户真实数据库或探测认证接口。
3. **前端单文件与主题安全**：
   - `src/ui/` 通过 `scripts/build.mjs` 编译为零外链内联 HTML（IIFE），**`dist/dashboard.html` 不可超过 2 MiB（2,097,152 字节）**；
   - `app.ts` / `inline.ts` 必须在 `await app.connect()` **之前**注册 `ontoolinput`、`ontoolresult`、`onhostcontextchanged`；
   - 所有动态文本写入 DOM 前必须转义，严禁引入外部 CDN 资源。
4. **隐私与脱敏底线**：PR、Issue、文档、示例与测试夹具中严禁包含本机绝对用户名路径、真实邮箱、API Key、Token 或内部私网凭据。
5. **保持兼容性与安全边界**：
   - 修改 SQLite 结构须在 `db.ts` 中提供幂等迁移；`DatabaseSync` 返回行需经 `{ ...row }` 规整；
   - 不降低 `supportsStrictReadonly`、跨厂商独立性与 Git SHA 合并门禁的安全语义。
