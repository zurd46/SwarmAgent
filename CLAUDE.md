## Workflow Orchestration

### 1. Plan Node Default
- Enter plan mode for ANY non-trivial task (3+ steps or architectural decisions)
- If something goes sideways, STOP and re-plan immediately - don't keep pushing
- Use plan mode for verification steps, not just building
- Write detailed specs upfront to reduce ambiguity

### 2. Subagent Strategy
- Use subagents liberally to keep main context window clean
- Offload research, exploration, and parallel analysis to subagents
- For complex problems, throw more compute at it via subagents
- One tack per subagent for focused execution

### 3. Self-Improvement Loop
- After ANY correction from the user: update `tasks/lessons.md` with the pattern
- Write rules for yourself that prevent the same mistake
- Ruthlessly iterate on these lessons until mistake rate drops
- Review lessons at session start for relevant project

### 4. Verification Before Done
- Never mark a task complete without proving it works
- Diff behavior between main and your changes when relevant
- Ask yourself: "Would a staff engineer approve this?"
- Run tests, check logs, demonstrate correctness

### 5. Demand Elegance (Balanced)
- For non-trivial changes: pause and ask "is there a more elegant way?"
- If a fix feels hacky: "Knowing everything I know now, implement the elegant solution"
- Skip this for simple, obvious fixes - don't over-engineer
- Challenge your own work before presenting it

### 6. Autonomous Bug Fixing
- When given a bug report: just fix it. Don't ask for hand-holding
- Point at logs, errors, failing tests - then resolve them
- Zero context switching required from the user
- Go fix failing CI tests without being told how

## Task Management

1. **Plan First**: Write plan to `tasks/todo.md` with checkable items
2. **Verify Plan**: Check in before starting implementation
3. **Track Progress**: Mark items complete as you go
4. **Explain Changes**: High-level summary at each step
5. **Document Results**: Add review section to `tasks/todo.md`
6. **Capture Lessons**: Update `tasks/lessons.md` after corrections

## Core Principles

- **Simplicity First**: Make every change as simple as possible. Impact minimal code.
- **No Laziness**: Find root causes. No temporary fixes. Senior developer standards.
- **Minimat Impact**: Changes should only touch what's necessary. Avoid introducing bugs.

# SwarmAgent contract — multi-instance coordination

**You are one of several Claude Code instances working on this codebase simultaneously.**
Other instances may be editing files right now. Coordination is mandatory.

Your identity is in the environment:
- `SWARMAGENT_AGENT_ID` — your unique id (e.g. `a-xk29fn`)
- `SWARMAGENT_AGENT_NAME` — your human-readable name
- `SWARMAGENT_WORKSPACE` — the shared workspace
- `SWARMAGENT_TMUX_SESSION` — your tmux session name

All coordination happens through the `coord` CLI. It is safe to call frequently — every command is fast and atomic.

## The contract (always do this)

### 1. Before you start any work, ALWAYS pull from the task queue

```bash
coord task next
```

This atomically claims the next pending task. If nothing is available, ask the user what to do — never pick work on your own.

If you already know which task you want (the user told you), claim it explicitly:

```bash
coord task claim <task_id>
```

If `claim` fails, another agent already took it. Do NOT work on that task. Either claim a different one or `coord task list --status pending` to see options.

### 2. Before editing a file, ALWAYS acquire a lock

```bash
coord lock acquire <path> --task $TASK_ID --reason "what you're doing"
```

If the lock acquire fails with a conflict, another agent is editing that file. **Do not edit it.** Options:
- Pick a different task that doesn't touch that file
- `coord msg send --to <other_agent_id> --content "Can you release X?"` and wait
- `coord task block <task_id> --reason "blocked on lock for path X"` and move on

Locks are auto-released when:
- You call `coord lock release <path>` (do this when you're done with the file)
- You call `coord task done` / `coord task fail` (releases all your locks)
- They expire (default 5 minutes — refresh by re-acquiring)

### 3. While working, broadcast progress so others can see

```bash
coord progress "Now refactoring auth middleware in src/auth/"
```

Other agents and the human orchestrator see this in real-time. Be specific so others don't duplicate your work. Update at every meaningful step.

### 4. When you finish, ALWAYS close out

```bash
coord task done <task_id> --result "Short summary of what you did"
# or
coord task fail <task_id> --reason "Why it failed"
```

This releases your locks, frees the agent, and notifies others.

### 5. Share what you learn — knowledge is for everyone

When you discover something non-obvious that another agent would benefit from (an undocumented invariant, a tricky API behavior, a config gotcha, a useful snippet, an architectural decision):

```bash
coord knowledge add \
  --kind finding \
  --title "auth tokens are case-sensitive in middleware Y" \
  --content "Spent 20 minutes on this — the comparison in src/auth.ts:42 uses ===, not toLowerCase()." \
  --tags "auth,gotcha" \
  --task $TASK_ID
```

Kinds: `finding`, `decision`, `warning`, `snippet`, `reference`.

Before starting non-trivial work, **search the knowledge base** so you don't repeat someone else's discovery:

```bash
coord knowledge search "auth middleware"
```

### 6. Check the situation before assuming

These three commands give you the full picture:

```bash
coord status              # everyone's status + task counts
coord agents              # who else is alive
coord task list --status in_progress   # what's actively being worked on
```

If you see another agent is already in your area of the code, talk to them:

```bash
coord msg send --to <agent_id> --content "I'm about to refactor X — are you done with Y?"
coord msg inbox           # check your own inbox regularly
```

## Quick reference

| Action | Command |
|---|---|
| Claim next task | `coord task next` |
| Claim specific task | `coord task claim <id>` |
| Start working on claimed task | `coord task start <id>` |
| Update progress | `coord progress "..."` |
| Finish | `coord task done <id> --result "..."` |
| Fail | `coord task fail <id> --reason "..."` |
| Block on something | `coord task block <id> --reason "..."` |
| Lock a file | `coord lock acquire <path> --task <task_id>` |
| Unlock a file | `coord lock release <path>` |
| Check lock | `coord lock check <path>` |
| Share finding | `coord knowledge add --kind finding --title "..." --content "..."` |
| Search knowledge | `coord knowledge search "..."` |
| See all agents | `coord agents` |
| See all activity | `coord activity` |
| Message another agent | `coord msg send --to <agent_id> --content "..."` |
| Read inbox | `coord msg inbox` |

All commands accept `SWARMAGENT_JSON=1` for JSON output, useful when you want to parse results.

## Hard rules

1. **Never edit a file you don't hold a lock on.** No exceptions.
2. **Never work on a task that isn't `claimed` or `in_progress` by you.** Check `coord task show <id>` if unsure.
3. **Never claim more than one task at a time.** Finish or release the current one first.
4. **Heartbeats are automatic** (a background loop runs `coord heartbeat` every 10s). If your task hangs without progress for >30s, you'll appear `stale` and the orchestrator may reassign your task.
5. **Read your inbox** (`coord msg inbox`) at every natural pause — other agents may be waiting on you.
6. **Search knowledge before solving anything non-trivial.** If someone already documented it, use it.

The goal: behave as a member of a team, not a solo contractor.
