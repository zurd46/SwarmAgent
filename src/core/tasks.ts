import { getDb, now } from '../shared/db.js';
import { newTaskId } from '../shared/ids.js';
import { LIMITS, sanitizeAndCap, sanitizeTagList } from '../shared/sanitize.js';
import type { Task, TaskStatus } from '../shared/types.js';
import { logActivity, setStatusWithTask } from './registry.js';

export interface CreateTaskInput {
  title: string;
  description?: string;
  tags?: string[];
  parent_task_id?: string | null;
}

export function createTask(input: CreateTaskInput): Task {
  const db = getDb();
  const id = newTaskId();
  const ts = now();
  const title = sanitizeAndCap(input.title, LIMITS.taskTitle);
  if (!title) throw new Error('task title is required and must contain printable characters');
  const description = sanitizeAndCap(input.description ?? '', LIMITS.taskDescription);
  const tags = sanitizeTagList(input.tags, LIMITS.taskTagItem, LIMITS.taskTagCount);
  db.prepare(
    `INSERT INTO tasks (id, title, description, status, claimed_by, parent_task_id, tags, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', NULL, ?, ?, ?, ?)`,
  ).run(id, title, description, input.parent_task_id ?? null, tags.join(','), ts, ts);
  return getTask(id)!;
}

export function getTask(id: string): Task | null {
  return (getDb().prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Task | undefined) ?? null;
}

export function listTasks(filter?: { status?: TaskStatus; claimed_by?: string }): Task[] {
  const db = getDb();
  if (filter?.status && filter?.claimed_by) {
    return db
      .prepare('SELECT * FROM tasks WHERE status = ? AND claimed_by = ? ORDER BY created_at ASC')
      .all(filter.status, filter.claimed_by) as Task[];
  }
  if (filter?.status) {
    return db
      .prepare('SELECT * FROM tasks WHERE status = ? ORDER BY created_at ASC')
      .all(filter.status) as Task[];
  }
  if (filter?.claimed_by) {
    return db
      .prepare('SELECT * FROM tasks WHERE claimed_by = ? ORDER BY created_at ASC')
      .all(filter.claimed_by) as Task[];
  }
  return db.prepare('SELECT * FROM tasks ORDER BY created_at ASC').all() as Task[];
}

/**
 * Atomically claim a pending task. Returns the claimed task, or null if it
 * was already taken by another agent (race-condition-safe).
 *
 * Implemented as a single `UPDATE ... WHERE status = 'pending' RETURNING *`:
 * SQLite serializes UPDATEs naturally, so there is no read-then-write race
 * and we don't need an IMMEDIATE transaction wrapper. The previous version
 * issued SELECT → UPDATE → SELECT (3 round-trips) inside a write-locked
 * transaction; this issues 1 statement and never blocks readers.
 */
export function claimTask(taskId: string, agentId: string): Task | null {
  const db = getDb();
  const result = db
    .prepare(
      `UPDATE tasks SET status = 'claimed', claimed_by = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'
       RETURNING *`,
    )
    .get(agentId, now(), taskId) as Task | undefined;
  if (result) {
    // Bundle the three post-claim writes into one transaction so SQLite
    // does one WAL fsync at commit, not three.
    db.transaction(() => {
      setStatusWithTask(agentId, 'busy', taskId);
      logActivity(agentId, taskId, 'claim', `Claimed task: ${result.title}`);
    })();
  }
  return result ?? null;
}

/**
 * Atomic "claim next pending task" — used by hungry agents pulling work.
 *
 * Inlines the SELECT-the-oldest-pending + UPDATE...RETURNING into a single
 * IMMEDIATE transaction. The IMMEDIATE acquires the write lock at BEGIN so
 * two concurrent callers can't both observe the same `LIMIT 1` row before
 * either has updated it (which would otherwise force one caller to retry
 * via SQLITE_BUSY_SNAPSHOT). The earlier implementation nested an outer
 * transaction around an inner `claimTask` call, doing 4 SELECTs total —
 * this collapses to 1 SELECT + 1 UPDATE-RETURNING.
 */
export function claimNextPending(agentId: string, tagFilter?: string): Task | null {
  const db = getDb();
  const result = db.transaction((): Task | null => {
    const row = tagFilter
      ? (db
          .prepare(
            `SELECT id FROM tasks
              WHERE status = 'pending' AND ',' || tags || ',' LIKE ?
              ORDER BY created_at ASC LIMIT 1`,
          )
          .get(`%,${tagFilter},%`) as { id: string } | undefined)
      : (db
          .prepare(
            `SELECT id FROM tasks WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1`,
          )
          .get() as { id: string } | undefined);
    if (!row) return null;
    const claimed = db
      .prepare(
        `UPDATE tasks SET status = 'claimed', claimed_by = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'
         RETURNING *`,
      )
      .get(agentId, now(), row.id) as Task | undefined;
    return claimed ?? null;
  }).immediate();
  if (result) {
    db.transaction(() => {
      setStatusWithTask(agentId, 'busy', result.id);
      logActivity(agentId, result.id, 'claim', `Claimed task: ${result.title}`);
    })();
  }
  return result;
}

export function startTask(taskId: string, agentId: string): void {
  const db = getDb();
  db.prepare(
    `UPDATE tasks SET status = 'in_progress', updated_at = ? WHERE id = ? AND claimed_by = ?`,
  ).run(now(), taskId, agentId);
  logActivity(agentId, taskId, 'start', 'Started working');
}

export function blockTask(taskId: string, agentId: string, reason: string): void {
  const safeReason = sanitizeAndCap(reason, LIMITS.taskResult);
  getDb()
    .prepare(`UPDATE tasks SET status = 'blocked', updated_at = ? WHERE id = ? AND claimed_by = ?`)
    .run(now(), taskId, agentId);
  logActivity(agentId, taskId, 'block', `Blocked: ${safeReason}`);
}

export function completeTask(taskId: string, agentId: string, result?: string): void {
  const db = getDb();
  const safeResult = result == null ? null : sanitizeAndCap(result, LIMITS.taskResult);
  // One transaction = one WAL fsync for the task UPDATE + agent UPDATE +
  // activity INSERT. Previously these were three separate commits.
  db.transaction(() => {
    const ts = now();
    db.prepare(
      `UPDATE tasks SET status = 'done', completed_at = ?, updated_at = ?, result = ? WHERE id = ? AND claimed_by = ?`,
    ).run(ts, ts, safeResult, taskId, agentId);
    setStatusWithTask(agentId, 'idle', null);
    logActivity(agentId, taskId, 'complete', 'Completed task');
  })();
}

export function failTask(taskId: string, agentId: string, reason: string): void {
  const db = getDb();
  const safeReason = sanitizeAndCap(reason, LIMITS.taskResult);
  db.transaction(() => {
    const ts = now();
    db.prepare(
      `UPDATE tasks SET status = 'failed', completed_at = ?, updated_at = ?, result = ? WHERE id = ? AND claimed_by = ?`,
    ).run(ts, ts, safeReason, taskId, agentId);
    setStatusWithTask(agentId, 'idle', null);
    logActivity(agentId, taskId, 'fail', `Failed: ${safeReason}`);
  })();
}

export function releaseTask(taskId: string, agentId: string): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare(
      `UPDATE tasks SET status = 'pending', claimed_by = NULL, updated_at = ? WHERE id = ? AND claimed_by = ?`,
    ).run(now(), taskId, agentId);
    setStatusWithTask(agentId, 'idle', null);
    logActivity(agentId, taskId, 'release', 'Released task back to pool');
  })();
}

export function cancelTask(taskId: string): void {
  const db = getDb();
  db.transaction(() => {
    const t = getTask(taskId);
    db.prepare(`UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = ?`).run(now(), taskId);
    if (t?.claimed_by) {
      setStatusWithTask(t.claimed_by, 'idle', null);
    }
  })();
}

export function deleteTask(taskId: string): void {
  getDb().prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
}
