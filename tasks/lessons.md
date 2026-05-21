# Lessons

## In a multi-agent repo, ALWAYS grep before designing

When a feature gets requested in this codebase, another agent may already be
mid-implementation. Before writing a new file or migration, search the source
tree for the obvious names:

```bash
grep -rn "<feature_keyword>\|<table_name>\|<function_name>" src/
```

If something is half-built, extend it instead of building a parallel system.

**Concrete example (2026-05-21):** I started implementing per-task git diffs.
After writing `src/core/git.ts` and beginning a migration v2 (`task_diffs`),
I discovered another agent had already shipped a snapshot-based diff capture
(`src/core/diffs.ts`, `lock_snapshots`, `file_changes`, `coord diff` CLI, and
a global `DiffsView` tab). I had to delete my dead code. Cost: ~5 minutes of
wasted work. If I had grepped for `diff`, `snapshot`, or `file_changes`
**before** writing any code, I would have found it immediately.

## Multi-process SQLite needs BEGIN IMMEDIATE on write transactions

`coord` is invoked as a separate Node process per call, so the same DB is hit
by many processes concurrently. `better-sqlite3`'s default `db.transaction(fn)()`
uses `BEGIN DEFERRED` — a SELECT runs against a read snapshot, then the UPDATE
upgrades to a write transaction. Under contention, the upgrade can fail with
`SQLITE_BUSY_SNAPSHOT` (another writer committed in between), surfacing as an
unhandled error in callers that expected a clean `null`.

Rule: **any `db.transaction(...)` that writes must be invoked with `.immediate()`**.
This forces `BEGIN IMMEDIATE`, taking the write lock at BEGIN and serializing
writers cleanly. `busy_timeout` then handles the wait.

Files now using `.immediate()`: `claimTask`, `claimNextPending`, `acquireLock`,
`releaseLock`, `releaseAllLocksForAgent`, `sweepExpiredLocks`, `stopAgent`.

## When releasing a lock, snapshot the file BEFORE deleting the lock row

Anything done after deleting the lock row but before reading the post-edit
file from disk is a TOCTOU window: a racing agent can grab the lock and
modify the file in between, and your "diff captured on release" will record
their changes as yours. Pattern: read the current bytes while you still
hold the lock, then atomically delete the lock row, then build the diff
using the bytes you cached. Same applies whenever you compute "what
changed" by re-reading the filesystem.

## In the TUI, narrower is fine; vertical space is precious

Adding panels to `App.tsx`: prefer placing them in an existing row
(`flexDirection="row"`) so they share horizontal space, rather than stacking
new panels vertically. Dashboard now has Header → row(AgentList|TaskBoard) →
DiffPanel → ActivityFeed(slim) → Footer; pushing ActivityFeed to slice(0,6)
keeps everything visible on a typical terminal.
