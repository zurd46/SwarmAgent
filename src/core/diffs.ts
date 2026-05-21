import { createPatch } from 'diff';
import { readFileSync } from 'node:fs';
import { getDb, now } from '../shared/db.js';
import { newActivityId } from '../shared/ids.js';
import { logActivity } from './registry.js';

export interface FileChange {
  id: string;
  agent_id: string | null;
  task_id: string | null;
  path: string;
  kind: 'created' | 'modified' | 'deleted' | 'unchanged';
  lines_added: number;
  lines_removed: number;
  unified_diff: string | null;
  created_at: number;
}

const MAX_FILE_BYTES = 1_500_000;

function safeRead(path: string): { content: string | null; existed: boolean; binary: boolean } {
  // One syscall instead of existsSync + readFile: the lock acquire/release
  // hot paths call this for every snapshot, so cutting a stat per file
  // adds up when many files are touched in a session.
  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch (e) {
    // ENOENT is the common case for "lock a file that's about to be created".
    // Anything else (EACCES, EISDIR, …) — fall through to the same "no
    // snapshot" outcome rather than crashing the caller.
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { content: null, existed: false, binary: false };
    return { content: null, existed: false, binary: false };
  }
  if (buf.length > MAX_FILE_BYTES) {
    return { content: null, existed: true, binary: true };
  }
  // Treat as binary if it contains a NUL byte in the first 8 KB.
  const head = buf.subarray(0, Math.min(8192, buf.length));
  if (head.includes(0)) return { content: null, existed: true, binary: true };
  return { content: buf.toString('utf8'), existed: true, binary: false };
}

export function snapshotFile(path: string, agent_id: string): void {
  const db = getDb();
  const { content, existed } = safeRead(path);
  // Only insert when no snapshot exists for (path, agent_id); re-acquiring
  // (refreshing) a lock you already hold must NOT clobber the original
  // pre-edit snapshot — otherwise the diff captured on release would be empty.
  db.prepare(
    `INSERT INTO lock_snapshots (path, agent_id, content_before, existed_before, taken_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(path, agent_id) DO NOTHING`,
  ).run(path, agent_id, content, existed ? 1 : 0, now());
}

export function dropSnapshot(path: string, agent_id: string): void {
  getDb().prepare('DELETE FROM lock_snapshots WHERE path = ? AND agent_id = ?').run(path, agent_id);
}

/** Drop every snapshot for a path (used on takeover / expiry sweep). */
export function dropSnapshotsForPath(path: string): void {
  getDb().prepare('DELETE FROM lock_snapshots WHERE path = ?').run(path);
}

/**
 * Read-the-current-content side of diff capture. Called BEFORE releasing the
 * lock so the file can't be mutated by another agent between the read and the
 * lock row deletion. Returns the bytes (or null for binary/missing/oversize).
 */
export function readCurrentForDiff(path: string): { content: string | null; existed: boolean } {
  const r = safeRead(path);
  return { content: r.content, existed: r.existed };
}

export function captureChangeOnRelease(
  path: string,
  agent_id: string,
  task_id: string | null,
  after?: { content: string | null; existed: boolean },
): FileChange | null {
  const db = getDb();
  const snap = db
    .prepare('SELECT * FROM lock_snapshots WHERE path = ? AND agent_id = ?')
    .get(path, agent_id) as
    | { path: string; agent_id: string; content_before: string | null; existed_before: number }
    | undefined;
  if (!snap) return null;
  const before: string | null = snap.content_before;
  const existedBefore = snap.existed_before === 1;
  // Prefer a caller-supplied "after" reading captured while the lock was
  // still held; fall back to reading from disk for backwards compatibility.
  const cur = after ?? safeRead(path);
  const afterContent: string | null = cur.content;
  const existsAfter = cur.existed;

  // Drop the snapshot regardless of outcome.
  dropSnapshot(path, agent_id);

  let kind: FileChange['kind'];
  if (!existedBefore && !existsAfter) kind = 'unchanged';
  else if (!existedBefore && existsAfter) kind = 'created';
  else if (existedBefore && !existsAfter) kind = 'deleted';
  else kind = before === afterContent ? 'unchanged' : 'modified';

  if (kind === 'unchanged') return null;

  // Compute a unified diff with `diff` library. For binary or oversize files,
  // we still record a change with no diff body.
  let unified: string | null = null;
  if (before !== null || afterContent !== null) {
    try {
      unified = createPatch(path, before ?? '', afterContent ?? '', 'before', 'after');
    } catch {
      unified = null;
    }
  }

  // Count added/removed lines from the unified diff.
  let added = 0;
  let removed = 0;
  if (unified) {
    for (const line of unified.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) added++;
      else if (line.startsWith('-') && !line.startsWith('---')) removed++;
    }
  }

  const id = `fc-${newActivityId().slice(2)}`;
  db.prepare(
    `INSERT INTO file_changes (id, agent_id, task_id, path, kind, lines_added, lines_removed, unified_diff, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, agent_id, task_id, path, kind, added, removed, unified, now());

  logActivity(agent_id, task_id, 'change', `${kind} ${path} (+${added}/-${removed})`);

  return {
    id,
    agent_id,
    task_id,
    path,
    kind,
    lines_added: added,
    lines_removed: removed,
    unified_diff: unified,
    created_at: now(),
  };
}

export function listFileChanges(limit = 100): FileChange[] {
  return getDb()
    .prepare('SELECT * FROM file_changes ORDER BY created_at DESC LIMIT ?')
    .all(limit) as FileChange[];
}

export function changesForAgent(agent_id: string, limit = 50): FileChange[] {
  return getDb()
    .prepare('SELECT * FROM file_changes WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(agent_id, limit) as FileChange[];
}

export function changesForTask(task_id: string): FileChange[] {
  return getDb()
    .prepare('SELECT * FROM file_changes WHERE task_id = ? ORDER BY created_at ASC')
    .all(task_id) as FileChange[];
}
