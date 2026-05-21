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

## In the TUI, narrower is fine; vertical space is precious

Adding panels to `App.tsx`: prefer placing them in an existing row
(`flexDirection="row"`) so they share horizontal space, rather than stacking
new panels vertically. Dashboard now has Header → row(AgentList|TaskBoard) →
DiffPanel → ActivityFeed(slim) → Footer; pushing ActivityFeed to slice(0,6)
keeps everything visible on a typical terminal.
