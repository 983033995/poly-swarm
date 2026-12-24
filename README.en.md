# Poly Swarm

**Coordinate signed-in local coding CLIs from your existing chat: implement in isolation, get an independent cross-vendor review, and confirm the exact Git commit before merging.**

[![License: MIT](https://img.shields.io/badge/License-MIT-orange.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22%20(recommended%2026)-46a768.svg)](package.json)
[![Platform](https://img.shields.io/badge/Platform-macOS%20(primary)-5ba4c9.svg)](docs/technical-reference.md)
[![MCP Apps](https://img.shields.io/badge/MCP-Apps%20%2B%20ACP-c86432.svg)](docs/technical-reference.md)

[简体中文](README.md) · [Get started](#get-started) · [Supported CLIs](#cli-adapters--strict-readonly-matrix) · [Team Flow](#team-flow-in-v06) · [Contributing](CONTRIBUTING.md)

**[▶ Watch the 52-second demo](https://github.com/user-attachments/assets/b0553f79-4af7-4512-8650-00249abb5c34)** · See Gemini delegate a glowing ring effect to Codex and ask Antigravity to review the code. Mandarin audio and captions.

https://github.com/user-attachments/assets/b0553f79-4af7-4512-8650-00249abb5c34

---

## How a Code Change Gets Delivered

1. **Preview the assignment**: Describe the goal and acceptance criteria in chat. `poly_workflow_route` previews the author, reviewer, and their permissions without starting either worker.
2. **Implement in isolation**: The author edits, runs checks, and commits in a separate Git worktree. Follow progress, review feedback, and diffs in the workbench.
3. **Get an independent review**: A read-only reviewer from a different vendor checks the cumulative diff and full commit SHA. Reviews may block for missing evidence; detected changes to the shared checkout or an unverifiable snapshot prevent a formal verdict from authorizing a merge.
4. **Confirm the merge**: Check the acceptance criteria, review verdict, and commit in the workbench before merging. A changed commit needs a new review.

![Poly Swarm team recap in Codex showing merge status, acceptance criteria, commit evidence, and two team members](docs/media/codex-team-recap-en.png)

*Team recap rendered by the current plugin UI. The task, members, and commit are sample data.*

---

Set team defaults under **Global HR → Team Architecture → Deliverable workflows**. **Flow → Task workflow** shows the route and output. Research and business decisions run read-only; article and video workflows can be configured and previewed. See [deliverable workflows](docs/deliverable-workflows.md).

For larger changes, open **Task workflow → Configure multiple executors and reviewers**. Define tasks, paths and dependencies, pin any required staff, then choose **Fill vacant seats** (`poly_development_plan` with `op: "suggest"`). Edit the draft and preview assignments, scheduling and review limits before starting. **Needs attention** highlights approvals, missing evidence, revisions and verification. Only the user can confirm a merge of the exact reviewed and verified candidate SHA. See the [MCP example](docs/staff-scheduling.md#多人分工从建议到验收).

## Core Capabilities

| Area | How Poly Swarm works |
| :--- | :--- |
| **In-chat workbench & lean context** | Integrates via MCP Apps (Antigravity), local plugins (Codex desktop, WorkBuddy), or a loopback HTTP workbench while keeping main chat tokens minimal via `projected: true` summaries. |
| **Git worktree isolation & SHA merge gate** | The server checks the author's clean worktree, a valid independent read-only review turn, vendor independence, and a verdict bound to the current full 40/64-character SHA. |
| **Local CLIs & account settings** | Each CLI retains its own sign-in, permissions, and quota. Supports `economy`, `rigorous`, and `auto`, isolated Antigravity accounts, and custom ACP backends (`custom:<slug>`). |
| **Cross-host roster & local diagnostics** | `--share-talent` shares staff and account settings. Task histories stay per host. `scripts/task-timing-report.mjs` inspects timing and review records without changing them. |

![Poly Swarm workbench showing the demo team, acceptance checklist, and read-only task history](docs/media/workbench.png)

*The same sample in the workbench, shown in the Chinese locale.*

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
| **Gemini App (macOS)** | `pnpm run install-gemini-plugin` | Starts a dedicated local service and prints MCP bridge settings; register the command in Gemini App's local MCP connector. `poly_swarm_open` and `poly_swarm_hub` open the workbench in a local browser. |
| **Local browser dashboard** | `pnpm run build` | Run `node dist/server.mjs --data-dir ~/.poly-swarm/data --http-port 8799`, then visit `http://127.0.0.1:8799` (loopback only). |

The Gemini installer does not edit Gemini configuration files or register the connector for you. Copy the command and args from `~/.poly-swarm/gemini-app/mcp.json` into Gemini App's local MCP connector. The authorization token is passed only to the local browser action and is omitted from chat receipts.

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

> `supportsStrictReadonly` indicates that an adapter can take a read-only role. CLI tool policies and OS sandbox guarantees differ. Enabled CLIs still process requests under their own providers' rules.

| Backend ID | Protocol | Strict Readonly (`supportsStrictReadonly`) | Session Resume |
| :--- | :--- | :---: | :--- |
| `codex` | `headless_cli` (`stdin` prompt) | **Yes** (`-s read-only`) | `exec resume` |
| `agy` | `headless_cli` (`stream-json`) | **Yes** (`--mode plan`) | `--conversation` |
| `cursor` | `headless_cli` (`stream-json`) | **Yes** (`--mode ask --sandbox enabled`) | `--resume` |
| `grok` | `headless_cli` (`streaming-json`) | **Yes** (`--permission-mode dontAsk --sandbox read-only` + tool restrictions) | `-r` |
| `codebuddy` | `headless_cli` / ACP | **Yes** (`dontAsk` + write-tool restrictions / ACP approval bridge) | `-r` |
| `qoder` | `headless_cli` (`stream-json`) | **Yes** (`--permission-mode dont_ask` + disallowed tools) | `-r` |
| `trae` | `headless_cli` (`stdin` prompt) | **Yes** (`-s read-only`) | `exec resume` |
| `claude-code` | `headless_cli` (`stream-json`) | **No** (blocked from readonly/verifier) | `--resume` |
| `opencode` | `headless_cli` (`run --format json`) | **No** (blocked from readonly/verifier) | `-s` |
| `custom:<slug>` | `acp` (`acp_stdio`) | **Opt-in** (defaults to `false`) | ACP resume |

---

## Team Flow in v0.6

Open **Talent Park → Team Flow** and drag staff into the Council, execution and independent review stations. When routing is enabled, the scheduler prioritizes those seats for the effective task tier. Turn it off to keep the original scheduling order. Hosts using `--share-talent` share these settings. A write task still requires registered company bindings and an independent strict-readonly verifier.

The workbench can queue instructions or interrupt and redirect a running worker. The board can show workspace images, and the delivery panel shows commit SHAs, review blocks and drift.

[Team scheduling](docs/staff-scheduling.md) · [Deliverable workflows](docs/deliverable-workflows.md)

---

## Development, Testing & Contributing

```bash
pnpm run typecheck
pnpm run build
pnpm test
```

All automated tests run strictly against `MockAdapter`, temporary Git repositories, and isolated local fixtures—never calling live paid inference endpoints. See [CONTRIBUTING.md](CONTRIBUTING.md) for branch conventions, PR checklists, and sanitization rules, or open an issue on [GitHub Issues](https://github.com/983033995/poly-swarm/issues).

[MIT License](LICENSE) covers original repository code. Third-party marks belong to their respective owners; see [logo sources](src/ui/assets/agent-logos/README.md).
