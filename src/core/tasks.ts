import { getDb, now } from '../shared/db.js';
import { newTaskId } from '../shared/ids.js';
import { LIMITS, sanitizeAndCap, sanitizeTagList } from '../shared/sanitize.js';
import type { Task, TaskStatus } from '../shared/types.js';
import { logActivity, setCurrentTask, setStatus } from './registry.js';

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
 */
export function claimTask(taskId: string, agentId: string): Task | null {
  const db = getDb();
  const ts = now();
  // IMMEDIATE transaction: take the SQLite write lock at BEGIN so two
  // processes can't both proceed past the "is it pending?" SELECT before
  // either has UPDATEd. Without this, a DEFERRED transaction can fail with
  // SQLITE_BUSY_SNAPSHOT when escalating from read to write, which the
  // caller would see as an exception rather than a clean "already claimed".
  const result = db.transaction((): Task | null => {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as Task | undefined;
    if (!row) return null;
    if (row.status !== 'pending') return null;
    db.prepare(
      `UPDATE tasks SET status = 'claimed', claimed_by = ?, updated_at = ? WHERE id = ? AND status = 'pending'`,
    ).run(agentId, ts, taskId);
    const updated = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as Task;
    if (updated.claimed_by !== agentId) return null;
    return updated;
  }).immediate();
  if (result) {
    setCurrentTask(agentId, taskId);
    setStatus(agentId, 'busy');
    logActivity(agentId, taskId, 'claim', `Claimed task: ${result.title}`);
  }
  return result;
}

/** Atomic "claim next pending task" — used by hungry agents pulling work. */
export function claimNextPending(agentId: string, tagFilter?: string): Task | null {
  const db = getDb();
  // IMMEDIATE because the inner claimTask wants to write; without it the
  // outer DEFERRED transaction's SELECT runs under a snapshot that may
  // disagree with the writer's view by the time claimTask UPDATEs.
  return db.transaction((): Task | null => {
    let row: Task | undefined;
    if (tagFilter) {
      row = db
        .prepare(
          `SELECT * FROM tasks WHERE status = 'pending' AND ',' || tags || ',' LIKE ? ORDER BY created_at ASC LIMIT 1`,
        )
        .get(`%,${tagFilter},%`) as Task | undefined;
    } else {
      row = db
        .prepare(`SELECT * FROM tasks WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1`)
        .get() as Task | undefined;
    }
    if (!row) return null;
    const claimed = claimTask(row.id, agentId);
    return claimed;
  }).immediate();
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
  const ts = now();
  const safeResult = result == null ? null : sanitizeAndCap(result, LIMITS.taskResult);
  db.prepare(
    `UPDATE tasks SET status = 'done', completed_at = ?, updated_at = ?, result = ? WHERE id = ? AND claimed_by = ?`,
  ).run(ts, ts, safeResult, taskId, agentId);
  setCurrentTask(agentId, null);
  setStatus(agentId, 'idle');
  logActivity(agentId, taskId, 'complete', 'Completed task');
}

export function failTask(taskId: string, agentId: string, reason: string): void {
  const db = getDb();
  const ts = now();
  const safeReason = sanitizeAndCap(reason, LIMITS.taskResult);
  db.prepare(
    `UPDATE tasks SET status = 'failed', completed_at = ?, updated_at = ?, result = ? WHERE id = ? AND claimed_by = ?`,
  ).run(ts, ts, safeReason, taskId, agentId);
  setCurrentTask(agentId, null);
  setStatus(agentId, 'idle');
  logActivity(agentId, taskId, 'fail', `Failed: ${safeReason}`);
}

export function releaseTask(taskId: string, agentId: string): void {
  const db = getDb();
  db.prepare(
    `UPDATE tasks SET status = 'pending', claimed_by = NULL, updated_at = ? WHERE id = ? AND claimed_by = ?`,
  ).run(now(), taskId, agentId);
  setCurrentTask(agentId, null);
  setStatus(agentId, 'idle');
  logActivity(agentId, taskId, 'release', 'Released task back to pool');
}

export function cancelTask(taskId: string): void {
  const db = getDb();
  const t = getTask(taskId);
  db.prepare(`UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = ?`).run(now(), taskId);
  if (t?.claimed_by) {
    setCurrentTask(t.claimed_by, null);
    setStatus(t.claimed_by, 'idle');
  }
}

export function deleteTask(taskId: string): void {
  getDb().prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
}
