# Per-Task Diffs in TaskBoard

Capture and display diffs of what each agent changed in the workspace.

## Plan
- [x] Capture infrastructure (already existed — done by parallel agent):
  - `src/core/diffs.ts` snapshot-on-lock-acquire + capture-on-lock-release
  - DB migration v2: `lock_snapshots`, `file_changes`
  - `coord diff list / mine / for-task` already in `src/coord/index.ts`
  - Global `DiffsView` tab "7 diffs" already in `App.tsx`
- [x] My addition: inline diff for the currently-selected task
  - `src/tui/components/DiffPanel.tsx` — header (file count, +/-) + per-file
    colored unified-diff (green +, red −, cyan @@, dim file-headers)
  - Wired into `App.tsx`:
    - **dashboard**: panel under AgentList|TaskBoard row, above ActivityFeed
    - **tasks** view: panel rendered side-by-side right of TaskBoard
  - Diff is loaded via `changesForTask(selectedTask.id)` with `useLiveQuery`
    so it auto-refreshes as agents release locks.
- [x] `tsc --noEmit` clean, `npm run build` clean

## Review

What the user sees now:
- Selecting a task on the dashboard or in the tasks view immediately shows
  the captured file-changes for that task (kind, path, +N/-N, age, plus the
  colorized unified-diff body).
- For an in-progress task whose agent has not yet released any locks, the
  panel says "no recorded changes yet". When the agent releases (or fails
  the task, which releases all locks), diffs appear within 1.5 s.
- Global `7 diffs` tab still lets you browse changes across all agents.

What was NOT done and why:
- I initially started to add a git-based capture (`base_sha` on claim +
  `git diff` on done/fail) but discovered the snapshot-based capture was
  already implemented by another instance. Adding mine would have created
  two parallel systems writing diff data. I deleted the unused `git.ts`.
- The orchestrator does not acquire file locks, so it currently produces no
  diff entries. If the orchestrator ever starts editing workspace files
  directly we'd need to plumb capture through whatever lock-equivalent it
  uses; for now agents do all editing.

## Files touched by me
- `src/tui/components/DiffPanel.tsx` (new)
- `src/tui/App.tsx` (import DiffPanel, compute selectedTask + live diff,
  render in dashboard + tasks views)
