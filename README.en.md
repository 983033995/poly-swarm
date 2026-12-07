# Poly Swarm

**Coordinate multiple local coding CLIs from your existing chat: isolated git worktree execution, cross-vendor strict-readonly review, and full-SHA merge gates.**

[![License: MIT](https://img.shields.io/badge/License-MIT-orange.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22%20(recommended%2026)-46a768.svg)](package.json)
[![Platform](https://img.shields.io/badge/Platform-macOS%20(primary)-5ba4c9.svg)](docs/technical-reference.md)
[![MCP Apps](https://img.shields.io/badge/MCP-Apps%20%2B%20ACP-c86432.svg)](docs/technical-reference.md)

[简体中文](README.md) · [Get started](#get-started) · [Supported CLIs](#cli-adapters--strict-readonly-matrix) · [Team Flow](#team-flow-in-v06) · [Contributing](CONTRIBUTING.md)

![Poly Swarm workbench with member seats, progress, and activity](docs/media/workbench.png)

*The real workbench displaying an anonymized release review.*

---

## Why Poly Swarm

1. **Task-level orchestration over protocol proxies**: Model API gateways strip away native agent toolchains, local sandboxes, prompt caching, and official billing/compliance boundaries. Poly Swarm dispatches official local CLIs so every backend keeps its own sign-in, model catalog, permissions, and quota.
2. **Let strong models direct free or subscription CLIs**: Keep your primary conversation model focused on architecture, task decomposition, and verification while delegating implementation or exploration to cost-effective local CLIs.
3. **Collaborative project room with human intervention**: Follow progress, `#seq` handoffs, unified diffs, and timing breakdowns in one workbench, and chime in at any time as the project owner.
4. **Prevent single-model self-confirmation**: Authors commit clean work inside isolated git worktrees; a strict-readonly verifier from a different vendor reviews the exact commit and cumulative diff; the server re-checks provenance, vendor independence, and the full 40/64-char SHA before merging.

---

When you delegate a new request to Poly Swarm, chat uses `poly_workflow_route` to preview and start the workflow that matches the deliverable and authorized scope. Enable and configure multiple presets per team in Global HR → Team Architecture → Deliverable workflows. The workbench opens with its seat map; Flow → Task workflow shows the chosen route and result. Software changes keep the existing isolated worktree and independent review gates. Research and business decisions run read-only; article and video templates remain previews. See the [workflow routing design](docs/general-workflow-routing-proposal.md).

## Core Capabilities

| Area | How Poly Swarm works |
| :--- | :--- |
| **In-chat workbench & lean context** | Integrates via MCP Apps (Antigravity), local plugins (Codex desktop, WorkBuddy), or a loopback HTTP workbench while keeping main chat tokens minimal via `projected: true` summaries. |
| **Git worktree isolation & SHA merge gate** | Write workers operate on isolated `share` / `branch` worktrees. Server-side merge enforcement requires a clean committed `HEAD`, a completed strict-readonly cross-vendor turn, and `[review_pass] commit: <full SHA>`. |
| **Policy scheduling & isolated accounts** | Supports `economy`, `rigorous`, and `auto` strategies with zero-cost `preview: true`, multi-account Antigravity company isolation, and custom `acp_stdio` agents (`custom:<slug>`). |
| **Cross-host sharing & diagnostics** | `--share-talent` synchronizes employee profiles and registered companies in `~/.poly-swarm/talent.db`, alongside read-only timing and review-diagnosis tooling (`scripts/task-timing-report.mjs`). |

> **Real-world case study**: In one project release review, the final wave involved five CLI backends (AGY, CodeBuddy, Codex, Cursor, Grok), nine members, and 17 turns—recording implementation, independent review, and handoff evidence in the workbench. Figures illustrate workflow scale, not performance benchmarks.

---

## Get Started

Requires **macOS (primary), Node.js >= 22 (26 recommended), `pnpm`, Git**, and at least two signed-in CLI tools from different vendors to unlock cross-vendor independent reviews.

```bash
git clone https://github.com/983033995/poly-swarm.git
cd poly-swarm
pnpm install --frozen-lockfile
```

| Host / Surface | Install | How to open |
| :--- | :--- | :--- |
| **Antigravity (MCP App)** | `pnpm run install-plugin` | Reopen Antigravity and ask Poly Swarm to inspect backends or open the workbench (inline chat cards + side/global workbench). |
| **Codex desktop (macOS)** | `pnpm run install-codex-plugin` | Installs the per-user LaunchAgent and **Poly Swarm Local** marketplace plugin; invoke `@Poly Swarm` in a new chat. |
| **WorkBuddy (macOS)** | `pnpm run install-workbuddy-plugin` | Shares employee/account rosters via `--share-talent` and exposes a dedicated local workbench port. |
| **Local browser dashboard** | `pnpm run build` | Run `node dist/server.mjs --data-dir ~/.poly-swarm/data --http-port 8799`, then visit `http://127.0.0.1:8799` (loopback only). |

### Zero-cost preview prompt

```text
Use Poly Swarm to preview automatic assignment for a small fix in this repository.
Can you pair an isolated writer with a read-only reviewer from another vendor?
Explain the next steps and do not start any workers.
```

Further reading:
- [Technical reference](docs/technical-reference.md)
- [Automatic staff scheduling](docs/staff-scheduling.md)
- [Dispatch & timing diagnostics](docs/task-timing-diagnostics.md)

---

## CLI Adapters & Strict-Readonly Matrix

> Each CLI retains its own authentication, terms, and quota limits. Backends without strict-readonly guarantees are blocked server-side from acting as `verifier`, `researcher`, or `poly_workflow` steps.

| Backend ID | Protocol | Strict Readonly (`supportsStrictReadonly`) | Session Resume |
| :--- | :--- | :---: | :--- |
| `codex` | `headless_cli` (`stdin` prompt) | **Yes** (`-s read-only`) | `exec resume` |
| `agy` | `headless_cli` (`stream-json`) | **Yes** (`--mode plan`) | `--conversation` |
| `cursor` | `headless_cli` (`stream-json`) | **Yes** (`--mode ask --sandbox enabled`) | `--resume` |
| `grok` | `headless_cli` (`streaming-json`) | **Yes** (`--permission-mode plan`) | `-r` |
| `codebuddy` | `headless_cli` / ACP | **Yes** (`--permission-mode plan` / bridge) | `-r` |
| `qoder` | `headless_cli` (`stream-json`) | **Yes** (`--permission-mode dont_ask` + disallowed tools) | `-r` |
| `trae` | `headless_cli` (`stdin` prompt) | **Yes** (`-s read-only`) | `exec resume` |
| `claude-code` | `headless_cli` (`stream-json`) | **No** (blocked from readonly/verifier) | `--resume` |
| `opencode` | `headless_cli` (`run --format json`) | **No** (blocked from readonly/verifier) | `-s` |
| `custom:<slug>` | `acp` (`acp_stdio`) | **Opt-in** (defaults to `false`) | ACP resume |

---

## Team Flow in v0.6

Open **Talent Park → Team Flow** and drag staff into the Council, execution and independent review stations. When routing is enabled, the scheduler prioritizes those seats for the effective task tier. Turn it off to keep the original scheduling order. Hosts using `--share-talent` share these settings. A write task still requires registered company bindings and an independent strict-readonly verifier.

The workbench can queue instructions or interrupt and redirect a running worker. The board can show workspace images, and the delivery panel shows commit SHAs, review blocks and drift.

[Design blueprint](docs/next-iteration-plan.md) · [Real delivery acceptance criteria](docs/review-iteration.md). Local mock tests do not establish real-world timing gains.

---

## Development, Testing & Contributing

```bash
pnpm run typecheck
pnpm run build
pnpm test
```

All automated tests run strictly against `MockAdapter`, temporary Git repositories, and isolated local fixtures—never calling live paid inference endpoints. See [CONTRIBUTING.md](CONTRIBUTING.md) for branch conventions, PR checklists, and sanitization rules, or open an issue on [GitHub Issues](https://github.com/983033995/poly-swarm/issues).

[MIT License](LICENSE) covers original repository code. Third-party marks belong to their respective owners; see [logo sources](src/ui/assets/agent-logos/README.md).
