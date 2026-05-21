<div align="center">

# SwarmAgent

**TUI orchestrator for running multiple Claude Code instances in parallel — with coordinated task claiming, file locking, knowledge sharing, and inter-agent messaging.**

[![Node](https://img.shields.io/badge/node-%E2%89%A520-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.6-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![SQLite](https://img.shields.io/badge/SQLite-WAL-003B57?logo=sqlite&logoColor=white)](https://www.sqlite.org)
[![Ink](https://img.shields.io/badge/Ink-React%20TUI-61DAFB?logo=react&logoColor=white)](https://github.com/vadimdemedes/ink)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-blue)]()

</div>

---

```
┌─ SwarmAgent ─ /your/workspace ──────── view: dashboard ─┐
│ agents 3   pending 4   active 2   tmux ok              │
└────────────────────────────────────────────────────────┘
┌─ Agents ────────────────┐┌─ Task Board ───────────────┐
│ ▶ backend-1   a-xk29fn  ││ PENDING (4)                │
│   ● busy · hb 2s        ││   t-1a2b3c4d  Fix login... │
│   ↳ Refactor auth mw    ││ IN_PROGRESS (2)            │
│                         ││   t-9f8e7d6c  Refactor...  │
│   db-1        a-9g7hwm  ││     · backend-1            │
│   ● idle · hb 1s        ││ DONE (8)                   │
└─────────────────────────┘└────────────────────────────┘
┌─ Activity ─────────────────────────────────────────────┐
│ 2s  claim    backend-1   Claimed task: Refactor auth   │
│ 5s  lock     backend-1   Locked src/auth/middleware.ts │
└────────────────────────────────────────────────────────┘
```

## Table of Contents

- [Why SwarmAgent?](#why-swarmagent)
- [Features](#features)
- [Architecture](#architecture)
- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [Quickstart](#quickstart)
- [TUI Reference](#tui-reference)
- [The `coord` CLI](#the-coord-cli)
- [How agents coordinate](#how-agents-coordinate)
- [Safety guarantees](#safety-guarantees)
- [Project layout](#project-layout)
- [Development](#development)
- [Caveats](#caveats)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [License](#license)

## Why SwarmAgent?

Running a single Claude Code instance is great. Running **five of them on the same codebase** is chaos — overlapping edits, duplicated work, lost context.

SwarmAgent fixes that by giving every Claude instance:

- A **shared, atomic task queue** so two agents never grab the same work.
- **Exclusive file locks** so two agents never edit the same file.
- A **knowledge base** so a finding by one agent is reused by all.
- **Direct messaging** so agents can negotiate handoffs.
- A **live TUI** so a human can watch the swarm and intervene.

The result: a team of Claude instances that behaves like a coordinated team, not a collision of solo contractors.

## Features

| | |
|---|---|
| 🧭 **Live TUI dashboard** | Ink + React. Dashboard, tasks, agents, activity, knowledge — all real-time. |
| 🔒 **File locks with TTL** | SQLite-backed, atomic acquire, auto-expire after 5 minutes. |
| 📋 **Atomic task queue** | `pending → claimed → in_progress → done/failed`. Exactly-one-winner claim semantics. |
| 🧠 **Shared knowledge** | Findings, decisions, warnings, snippets — searchable by every agent. |
| 💬 **Inter-agent messaging** | Direct messages + per-agent inbox. |
| 🫀 **Heartbeats** | Background loop every 10s; stale agents (30s) are flagged and reassignable. |
| 🪵 **Full audit log** | Every claim, lock, progress update, and completion is recorded. |
| 🪟 **tmux-native** | Each agent lives in its own tmux session — attach, detach, kill at will. |
| 📜 **Contract-driven** | A `CLAUDE.md` template tells every Claude instance exactly how to coordinate. |

## Architecture

```
                       ┌───────────────────────┐
                       │      Human user       │
                       └──────────┬────────────┘
                                  │ watches / spawns
                                  ▼
                       ┌───────────────────────┐
                       │   SwarmAgent TUI       │   Ink + React
                       │   (orchestrator)      │   read-mostly, polls ~750ms
                       └──────────┬────────────┘
                                  │
                ┌─────────────────┼─────────────────┐
                │                 │                 │
                ▼                 ▼                 ▼
        ┌──────────────┐  ┌──────────────┐  ┌──────────────┐
        │ tmux: cc-... │  │ tmux: cc-... │  │ tmux: cc-... │
        │ Claude Code  │  │ Claude Code  │  │ Claude Code  │
        │  + coord CLI │  │  + coord CLI │  │  + coord CLI │
        └──────┬───────┘  └──────┬───────┘  └──────┬───────┘
               │                 │                 │
               └─────────┬───────┴─────────┬───────┘
                         ▼                 ▼
                ┌─────────────────────────────────┐
                │  .swarmagent/state.db (SQLite)   │
                │  tasks · locks · knowledge ·    │
                │  messages · activity · agents   │
                └─────────────────────────────────┘
```

- **One TUI orchestrator** observes and configures — it does *not* feed commands into Claude sessions.
- **N Claude Code instances**, each in its own tmux session with a unique `agent_id`.
- **One shared SQLite DB** at `.swarmagent/state.db` — WAL mode, atomic transactions.
- **A `coord` CLI** is the only way agents touch shared state. Every command is atomic.
- **A `CLAUDE.md` contract** is installed into the workspace and tells each Claude instance how to coordinate.

## Prerequisites

- **Node.js** ≥ 20
- **tmux** — `brew install tmux` (macOS) or your distro's package manager
- **Claude Code CLI** in your `PATH` — verify with `which claude`

## Installation

### Recommended: one global install, init per project

```bash
# Option A: from a local clone (works right now)
git clone https://github.com/zurd46/AutoAgent.git swarmagent
cd swarmagent
npm install -g .

# Option B: directly from GitHub (works once the repo is pushed)
npm install -g github:zurd46/AutoAgent
```

Either route triggers `npm run prepare` which builds `dist/` and links two binaries: `swarmagent` (the TUI) and `coord` (the per-agent CLI). Verify with:

```bash
which swarmagent && swarmagent --version
which coord      && coord --version
```

To use SwarmAgent in any project:

```bash
cd /path/to/any/project
swarmagent init     # writes CLAUDE.md, .swarmagent/, .claude/settings.local.json, .gitignore
swarmagent          # launch TUI
```

What `swarmagent init` writes into the target project (idempotent — re-runs are safe):

| Path | Purpose |
|---|---|
| `CLAUDE.md` | The SwarmAgent contract every spawned Claude instance reads on startup |
| `.swarmagent/state.db` | Shared SQLite (tasks, locks, knowledge, messages, file changes) |
| `.swarmagent/config.json` | Project-local settings: concurrency cap, plan size, stagger |
| `.claude/settings.local.json` | Pre-approved tools so Claude doesn't show the Bypass-Permissions prompt |
| `.gitignore` | Adds `.swarmagent/` and `.claude/settings.local.json` |

### Alternative: per-project dev-dependency

```bash
cd /path/to/your/project
npm install --save-dev github:zurd46/AutoAgent
npx swarmagent init
npx swarmagent
```

Useful if each repo should pin its own SwarmAgent version. You can also add `"agents": "swarmagent"` to `scripts` and run `npm run agents`.

### From source (for development)

```bash
git clone https://github.com/zurd46/SwarmAgent.git
cd SwarmAgent
npm install
npm run build
npm link
```

## Quickstart

```bash
# 1. Go to the project you want a swarm to work on.
cd /path/to/your/project

# 2. Initialize SwarmAgent — creates .swarmagent/ and installs the CLAUDE.md contract.
swarmagent init

# 3. Launch the TUI.
swarmagent

# 4. Inside the TUI:
#    [p]  enter a high-level prompt — orchestrator decomposes it via `claude -p`
#         and dispatches subtasks to fresh agents (respecting your concurrency cap)
#    [s]  manually spawn a single Claude Code instance
#    [n]  manually create a single task
#    [6]  live stream of every agent's tmux pane
#    [7]  diffs of all files agents have changed
#    [a]  attach to selected agent (opens a new Terminal.app window)

# 5. Or attach manually:
tmux attach -t cc-a-xk29fn
```

Once attached, you have a normal Claude Code session — except `coord` is on `PATH` and `CLAUDE.md` tells Claude exactly how to coordinate with its peers.

## Respecting Claude Code's rate limits

Every spawned agent uses the same Claude auth as the orchestrator — so 5 agents = 5× the token rate of a single instance. To keep a swarm survivable on real Claude plans, SwarmAgent ships **plan presets** plus a hard cap.

### Pick your plan once

```bash
swarmagent config plan max5x      # sets sensible defaults for that plan
swarmagent config plans           # show all presets
swarmagent config show            # what's currently active
swarmagent config set max_concurrent_agents 6   # explicit override
```

| Plan preset | Recommended | Soft ceiling | Why |
|---|---|---|---|
| `pro` | **2** | 3 | Claude Pro · ~45 msg / 5h. A single agent burns its share in ~1h |
| `max5x` | **5** | 8 | Claude Max 5× · ~225 msg / 5h. The realistic default for serious work |
| `max20x` | **10** | 15 | Claude Max 20× · ~900 msg / 5h |
| `api` | **15** | 30 | Anthropic API key — limited by your tier + spend, not subscription |
| `custom` | 3 | 10 | No plan-aware safeguards — you're on your own |

The **absolute hard cap is 50** regardless of plan or config — above that, RAM per Claude instance (~200 MB each), tmux-pane polling cost, and lock contention dominate. Edit `ABSOLUTE_HARD_CAP` in [src/shared/config.ts](src/shared/config.ts) if you genuinely need more (and have the budget).

### What gets enforced

- **`max_concurrent_agents`**: hard ceiling. `[p]` dispatch and the auto-redispatcher never push more than this into `busy`. Excess tasks stay `pending` and are picked up as agents free.
- **`stagger_spawn_ms`**: delay between spawning successive agents in one dispatch (default 1500 ms) — prevents burst auth/rate-limit hits.
- **`default_plan_size`**: the planner system-prompt asks Claude to keep decomposed plans within this many tasks. Smaller plans → less rate-limit pressure.
- **`detect_rate_limits`** *(default true)*: every ~15 s the orchestrator scans each agent's tmux pane for strings like `429`, `rate limit`, `usage limit reached`, `too many requests`. On hit, an entry is written to the Activity feed so you see the limit *as it happens* rather than wondering why agents are stuck.

### Example `.swarmagent/config.json`

```json
{
  "plan": "max5x",
  "max_concurrent_agents": 5,
  "stagger_spawn_ms": 1500,
  "default_plan_size": 5,
  "default_max_new_agents": 5,
  "capture_diffs": true,
  "auto_confirm_prompts": true,
  "detect_rate_limits": true
}
```

Edit this file (or use `swarmagent config set …`) and restart the TUI — config is loaded on launch, no live-reload yet.

## TUI Reference

| Key | Action |
|---|---|
| `p` | **Prompt → dispatch**: enter a high-level prompt, the orchestrator decomposes it and assigns subtasks to agents |
| `s` | Spawn a new Claude Code instance |
| `n` | Create a new task |
| `Tab` | Switch focus between agents and tasks |
| `a` | Show the `tmux attach` command for the selected agent |
| `k` | Kill the selected agent |
| `r` | Release the selected task back to `pending` |
| `c` | Cancel a task |
| `d` | Delete a completed task |
| `1` … `5` | Views: dashboard · tasks · agents · activity · knowledge |
| `q` | Quit |

## The `coord` CLI

Every Claude instance uses `coord` for **everything** that touches shared state. All commands are atomic and safe to call frequently.

### Tasks

```bash
coord task next                            # atomically claim the next pending task
coord task claim <task_id>                 # claim a specific task
coord task start <task_id>                 # mark claimed → in_progress
coord task done <task_id> --result "..."   # finish (releases all your locks)
coord task fail <task_id> --reason "..."   # mark failed
coord task block <task_id> --reason "..."  # park as blocked
coord task list --status pending           # browse the queue
coord task show <task_id>                  # full task detail
```

### File locks

```bash
coord lock acquire src/foo.ts --task t-x --reason "refactor"
coord lock release src/foo.ts
coord lock check   src/foo.ts
```

Locks have a **5-minute TTL** and are auto-released when you complete the task.

### Progress, knowledge & messaging

```bash
coord progress "Now refactoring auth middleware in src/auth/"

coord knowledge add \
  --kind finding \
  --title "auth tokens are case-sensitive" \
  --content "src/auth.ts:42 uses === not .toLowerCase()" \
  --tags "auth,gotcha" \
  --task $TASK_ID

coord knowledge search "auth middleware"

coord msg send --to a-9g7hwm --content "I'm done with src/db.ts — releasing the lock."
coord msg inbox
```

### Situational awareness

```bash
coord status                            # overview of all agents + counts
coord agents                            # who is alive
coord activity                          # global event feed
coord task list --status in_progress    # what's actively being worked on
```

All commands support `SWARMAGENT_JSON=1` for machine-readable output.

## How agents coordinate

The `CLAUDE.md` contract (in [`templates/CLAUDE.md`](templates/CLAUDE.md)) is installed into every workspace by `swarmagent init`. It teaches each Claude instance the hard rules:

1. **Never edit a file you don't hold a lock on.**
2. **Never work on a task that isn't `claimed` or `in_progress` by you.**
3. **Never claim more than one task at a time.**
4. **Heartbeats are automatic** — but if you go silent for 30s you're marked `stale`.
5. **Read your inbox** at every natural pause.
6. **Search the knowledge base** before solving anything non-trivial.

Heartbeats are sent automatically by a background loop every 10 seconds. Agents that don't beat for 30s are marked `stale`; their file locks expire after their TTL.

## Safety guarantees

- **No two agents can claim the same task.** `claim` is a SQLite transaction guarded by `WHERE status='pending'` — exactly one transaction wins.
- **No two agents can hold the same file lock.** `acquire` runs in a transaction and throws `LockError` on conflict with the holder's identity.
- **No silent data loss.** WAL mode, atomic transactions, `synchronous=NORMAL`.
- **Stale agents don't deadlock the system.** Locks expire on TTL; stale agents are flagged and their tasks can be reassigned.
- **Everything is auditable.** Every claim / lock / progress / completion writes a row to `activity`, visible in the TUI and via `coord activity`.

## Project layout

```
src/
  shared/         paths, types, ids, db schema + migrations
  core/           orchestrator, registry, tasks, locks, knowledge,
                  messages, tmux, heartbeat
  coord/          the coord CLI (instance-side coordination)
  tui/            Ink TUI: App, components, hooks, spawn
templates/
  CLAUDE.md       the contract installed into each workspace
.swarmagent/       (created in your target workspace)
  state.db        shared SQLite database (WAL)
  agents/         identity files per agent
  logs/           reserved for future use
```

## Development

```bash
npm run dev                       # run the TUI from source (tsx, no build)
npm run coord -- task list        # run coord from source
npm run watch                     # tsc --watch
npm run typecheck                 # strict type check
npm run build                     # compile to dist/
```

## Caveats

- **Coordination layer, not a sandbox.** Agents that ignore the contract can still trample each other. The contract just makes it natural to do the right thing.
- **Single-TUI design.** The TUI polls SQLite at ~750ms. Multiple TUI processes against the same DB are not a tested configuration.
- **macOS / Linux only.** tmux is a hard dependency.
- **Requires Claude Code CLI.** SwarmAgent does not embed an LLM — it orchestrates instances of the official Claude Code CLI.

## Roadmap

- [ ] Web UI as an alternative to the Ink TUI
- [ ] Pluggable backends (Postgres for multi-host swarms)
- [ ] Hooks: pre-claim / post-done / on-fail
- [ ] Task dependencies and DAGs
- [ ] Native Windows support (WSL works today)
- [ ] Built-in templates for common workflows (review swarm, test-fix swarm, doc swarm)

## Contributing

PRs are welcome. For non-trivial changes please open an issue first to discuss the design.

Before submitting:

```bash
npm run typecheck
npm run build
```

Please follow the existing code style (strict TypeScript, no `any` without justification, atomic SQLite operations only).

## License

MIT — see [LICENSE](LICENSE).

---

<div align="center">

Built with [Ink](https://github.com/vadimdemedes/ink), [better-sqlite3](https://github.com/WiseLibs/better-sqlite3), and the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code).

</div>
