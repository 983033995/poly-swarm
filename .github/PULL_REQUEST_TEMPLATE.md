## 变更摘要

<!-- 简要说明本次 PR 解决的问题、改动范围及设计取舍。 -->

## 关联 Issue / 里程碑

- Closes #

## 测试与门禁自检（提交前必须逐项核实）

- [ ] `pnpm run typecheck` 通过（无 TypeScript 报错）
- [ ] `pnpm run build` 通过，且 `dist/dashboard.html` 未超过 2 MiB（2,097,152 字节）硬上限
- [ ] `pnpm test` 全部通过（100% 本地 Mock / 临时 Git 仓库，未触发真实外部推理或探测认证）
- [ ] `src/core/` 与 `src/server/` 下未新增 `console.log`（日志统一用 `console.error`）
- [ ] `src/ui/` 未引入外部 CDN 资源，所有动态内容写入 DOM 前已转义
- [ ] 未破坏 `supportsStrictReadonly`、跨厂商独立性与 SHA 合并门禁语义
- [ ] 已自检 Diff，确保无个人绝对路径、邮箱、Token 或未跟踪临时文件混入

## 实测命令输出摘要

```text
<!-- 粘贴关键命令结果（例如 pnpm test 通过统计与 dist/dashboard.html 字节数） -->
```
