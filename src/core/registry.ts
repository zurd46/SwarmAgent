import { getDb, now } from '../shared/db.js';
import { newAgentId, newActivityId } from '../shared/ids.js';
import { LIMITS, sanitizeAndCap } from '../shared/sanitize.js';
import type { Agent, AgentStatus } from '../shared/types.js';

export const STALE_AFTER_MS = 30_000;

export interface RegisterOptions {
  id?: string;
  name: string;
  workspace: string;
  tmux_session?: string | null;
  pid?: number | null;
  meta?: Record<string, unknown> | null;
}

export function registerAgent(opts: RegisterOptions): Agent {
  const db = getDb();
  const id = opts.id ?? newAgentId();
  const ts = now();
  const meta = opts.meta ? JSON.stringify(opts.meta) : null;
  // Names land in the TUI and in `coord activity` output — strip ANSI/control
  // bytes so a hostile name can't repaint other agents' terminals.
  const safeName = sanitizeAndCap(opts.name, 64);
  if (!safeName) {
    throw new Error('agent name is required and must contain printable characters');
  }

  db.prepare(
    `INSERT INTO agents (id, name, tmux_session, workspace, status, current_task_id, started_at, last_heartbeat, pid, meta)
     VALUES (?, ?, ?, ?, 'idle', NULL, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       tmux_session = excluded.tmux_session,
       workspace = excluded.workspace,
       status = 'idle',
       last_heartbeat = excluded.last_heartbeat,
       pid = excluded.pid,
       meta = excluded.meta`,
  ).run(id, safeName, opts.tmux_session ?? null, opts.workspace, ts, ts, opts.pid ?? null, meta);

  logActivity(id, null, 'register', `Agent ${safeName} registered`);
  return getAgent(id)!;
}

export function getAgent(id: string): Agent | null {
  return (getDb().prepare('SELECT * FROM agents WHERE id = ?').get(id) as Agent | undefined) ?? null;
}

export function listAgents(): Agent[] {
  return getDb()
    .prepare('SELECT * FROM agents ORDER BY started_at ASC')
    .all() as Agent[];
}

export function listActiveAgents(): Agent[] {
  return getDb()
    .prepare(`SELECT * FROM agents WHERE status != 'stopped' ORDER BY started_at ASC`)
    .all() as Agent[];
}

export function heartbeat(id: string, status?: AgentStatus): void {
  const db = getDb();
  if (status) {
    db.prepare('UPDATE agents SET last_heartbeat = ?, status = ? WHERE id = ?').run(now(), status, id);
  } else {
    db.prepare(
      `UPDATE agents
         SET last_heartbeat = ?,
             status = CASE WHEN status = 'stale' THEN 'idle' ELSE status END
       WHERE id = ?`,
    ).run(now(), id);
  }
}

export function setStatus(id: string, status: AgentStatus): void {
  getDb().prepare('UPDATE agents SET status = ?, last_heartbeat = ? WHERE id = ?').run(status, now(), id);
}

export function setCurrentTask(id: string, taskId: string | null): void {
  getDb()
    .prepare('UPDATE agents SET current_task_id = ?, last_heartbeat = ? WHERE id = ?')
    .run(taskId, now(), id);
}

/**
 * One-shot agent state transition — fewer fsyncs than separate setStatus +
 * setCurrentTask calls. Task transitions (claim/complete/fail/release) flip
 * both fields together; merging them into a single UPDATE shaves a write
 * round-trip off every task lifecycle event and keeps the resulting state
 * change atomic to outside observers.
 */
export function setStatusWithTask(
  id: string,
  status: AgentStatus,
  taskId: string | null,
): void {
  getDb()
    .prepare(
      'UPDATE agents SET status = ?, current_task_id = ?, last_heartbeat = ? WHERE id = ?',
    )
    .run(status, taskId, now(), id);
}

export function stopAgent(id: string): void {
  const db = getDb();
  // All three writes must land or none — otherwise a crash mid-stop leaves
  // the agent flagged 'stopped' while still holding locks (or claiming tasks)
  // that nobody else can clean up. IMMEDIATE acquires the write lock at BEGIN
  // so concurrent stopAgent calls from other processes serialize cleanly.
  db.transaction(() => {
    db.prepare(`UPDATE agents SET status = 'stopped', current_task_id = NULL WHERE id = ?`).run(id);
    db.prepare(`DELETE FROM file_locks WHERE agent_id = ?`).run(id);
    db.prepare(
      `UPDATE tasks SET status = 'pending', claimed_by = NULL, updated_at = ? WHERE claimed_by = ? AND status IN ('claimed','in_progress')`,
    ).run(now(), id);
  }).immediate();
  logActivity(id, null, 'stop', 'Agent stopped');
}

export function sweepStale(): number {
  const db = getDb();
  const cutoff = now() - STALE_AFTER_MS;
  // Fast path: if the oldest live heartbeat is still within the window, no
  // agent can possibly be stale — skip the UPDATE so we don't push a no-op
  // write transaction through WAL every sweep tick on a healthy swarm.
  const minRow = db
    .prepare(
      `SELECT MIN(last_heartbeat) AS min_hb FROM agents WHERE status IN ('idle','busy')`,
    )
    .get() as { min_hb: number | null };
  if (minRow.min_hb === null || minRow.min_hb >= cutoff) return 0;
  const info = db
    .prepare(
      `UPDATE agents SET status = 'stale' WHERE last_heartbeat < ? AND status IN ('idle','busy')`,
    )
    .run(cutoff);
  return info.changes;
}

// How long an identical "progress" message from the same agent is suppressed.
// Agents commonly loop `coord progress "still working on X"` while a step
// hangs; without dedupe the activity feed (and the TUI re-renders) get
// flooded with rows that carry zero new information.
export const PROGRESS_DEDUPE_WINDOW_MS = 60_000;

export function logActivity(
  agentId: string,
  taskId: string | null,
  kind: string,
  message: string,
): void {
  // Sanitize message at this single chokepoint: every activity row, including
  // `coord progress`, flows through here and is later replayed to other agents
  // via `coord activity` and rendered in the Ink TUI. ANSI escapes or stray
  // control bytes in the message would otherwise corrupt those readers.
  const safeKind = sanitizeAndCap(kind, 32);
  const safeMessage = sanitizeAndCap(message, LIMITS.activityMessage);
  const db = getDb();
  const ts = now();
  if (safeKind === 'progress') {
    const last = db
      .prepare(
        `SELECT message, created_at FROM activity
           WHERE agent_id = ? AND kind = 'progress'
           ORDER BY created_at DESC LIMIT 1`,
      )
      .get(agentId) as { message: string; created_at: number } | undefined;
    if (
      last &&
      last.message === safeMessage &&
      ts - last.created_at < PROGRESS_DEDUPE_WINDOW_MS
    ) {
      return;
    }
  }
  db.prepare(
    'INSERT INTO activity (id, agent_id, task_id, kind, message, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(newActivityId(), agentId, taskId, safeKind, safeMessage, ts);
}

export function recentActivity(limit = 100): Array<{
  id: string;
  agent_id: string;
  task_id: string | null;
  kind: string;
  message: string;
  created_at: number;
}> {
  return getDb()
    .prepare('SELECT * FROM activity ORDER BY created_at DESC LIMIT ?')
    .all(limit) as Array<{
    id: string;
    agent_id: string;
    task_id: string | null;
    kind: string;
    message: string;
    created_at: number;
  }>;
}
