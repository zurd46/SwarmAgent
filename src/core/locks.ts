import { resolve, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import { getDb, now } from '../shared/db.js';
import type { FileLock } from '../shared/types.js';
import { logActivity } from './registry.js';
import {
  snapshotFile,
  captureChangeOnRelease,
  dropSnapshot,
  dropSnapshotsForPath,
  readCurrentForDiff,
} from './diffs.js';
import { getConfig } from '../shared/config.js';
import { workspaceRoot } from '../shared/paths.js';

export const DEFAULT_LOCK_TTL_MS = 5 * 60_000;
const MAX_LOCK_PATH_LEN = 4096;

export class LockError extends Error {
  constructor(
    message: string,
    public readonly conflict: FileLock | null,
  ) {
    super(message);
    this.name = 'LockError';
  }
}

// Resolve `p` against the workspace root and reject anything that escapes it.
// Without this, `coord lock acquire /etc/passwd` would snapshot arbitrary
// file contents into the shared SQLite DB (file-disclosure across agents).
// Also canonicalizes through realpath so that two distinct path strings that
// resolve to the SAME underlying inode (via symlinks) collapse to the same
// lock row — otherwise two agents could each "lock" `/p/file` and `/p/link`
// and edit the same file concurrently.
function normPath(p: string): string {
  if (typeof p !== 'string' || p.length === 0) {
    throw new LockError('lock path must be a non-empty string', null);
  }
  if (p.length > MAX_LOCK_PATH_LEN) {
    throw new LockError(`lock path exceeds ${MAX_LOCK_PATH_LEN} chars`, null);
  }
  if (p.includes('\0')) {
    throw new LockError('lock path must not contain NUL bytes', null);
  }
  const root = canonicalize(resolve(workspaceRoot()));
  const resolved = canonicalize(resolve(root, p));
  if (resolved !== root && !resolved.startsWith(root + sep)) {
    throw new LockError(
      `lock path "${p}" is outside the workspace root (${root})`,
      null,
    );
  }
  return resolved;
}

// Canonicalize a path through realpath. If the leaf doesn't exist (a common
// case when locking a file that's about to be created), walk up to the
// nearest existing ancestor, realpath that, and re-append the tail.
function canonicalize(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    // path or some ancestor doesn't exist yet
  }
  const parts = p.split(sep);
  for (let i = parts.length - 1; i > 0; i--) {
    const head = parts.slice(0, i).join(sep) || sep;
    try {
      const real = realpathSync(head);
      const tail = parts.slice(i).join(sep);
      return tail ? real + (real.endsWith(sep) ? '' : sep) + tail : real;
    } catch {
      // keep walking up
    }
  }
  return p;
}

/**
 * Atomically acquire a lock. If the path is already locked by another agent
 * and the lock has not expired, throws LockError with the conflicting lock.
 * If the lock has expired, it is taken over (with an activity log entry).
 */
export function acquireLock(opts: {
  path: string;
  agent_id: string;
  task_id?: string | null;
  ttl_ms?: number;
  reason?: string;
}): FileLock {
  const db = getDb();
  const path = normPath(opts.path);
  const ts = now();
  const ttl = opts.ttl_ms ?? DEFAULT_LOCK_TTL_MS;
  const expires = ts + ttl;

  // IMMEDIATE transaction: acquire the SQLite write lock at BEGIN so
  // concurrent acquireLock calls from other processes serialize cleanly
  // instead of racing through a DEFERRED snapshot upgrade (which can fail
  // with SQLITE_BUSY_SNAPSHOT on contention).
  //
  // Internally we now use `INSERT ... RETURNING *` and `UPDATE ... RETURNING *`
  // to fold the previous trailing `SELECT * FROM file_locks WHERE path = ?`
  // into the same statement — saves a SQLite round-trip on every acquire
  // and shrinks the critical section the IMMEDIATE write lock is held for.
  const { result, refresh } = db.transaction((): { result: FileLock; refresh: boolean } => {
    const existing = db.prepare('SELECT * FROM file_locks WHERE path = ?').get(path) as
      | FileLock
      | undefined;
    if (existing) {
      if (existing.agent_id === opts.agent_id) {
        // refresh own lock — do NOT re-snapshot the file (would clobber the
        // pre-edit content with the half-edited current content).
        const refreshed = db
          .prepare(
            `UPDATE file_locks SET expires_at = ?, reason = ? WHERE path = ?
             RETURNING *`,
          )
          .get(expires, opts.reason ?? existing.reason, path) as FileLock;
        return { result: refreshed, refresh: true };
      }
      if (existing.expires_at > ts) {
        throw new LockError(
          `File "${path}" is locked by agent ${existing.agent_id} until ${new Date(existing.expires_at).toISOString()}`,
          existing,
        );
      }
      // expired -> take over. Drop the previous agent's snapshot so the
      // (path, agent_id) snapshot table doesn't leak orphan rows and so the
      // new holder starts from a clean slate.
      db.prepare('DELETE FROM file_locks WHERE path = ?').run(path);
      dropSnapshotsForPath(path);
      logActivity(opts.agent_id, opts.task_id ?? null, 'lock-takeover', `Took over expired lock on ${path} from ${existing.agent_id}`);
    }
    const fresh = db
      .prepare(
        `INSERT INTO file_locks (path, agent_id, task_id, acquired_at, expires_at, reason)
         VALUES (?, ?, ?, ?, ?, ?)
         RETURNING *`,
      )
      .get(path, opts.agent_id, opts.task_id ?? null, ts, expires, opts.reason ?? null) as FileLock;
    logActivity(opts.agent_id, opts.task_id ?? null, 'lock', `Locked ${path}`);
    return { result: fresh, refresh: false };
  }).immediate();

  // Snapshot file contents so we can compute a diff when the lock is released.
  // Skipped on refresh (snapshotFile is also idempotent via ON CONFLICT DO
  // NOTHING, but we avoid the work entirely when we know it's redundant).
  if (!refresh && getConfig().capture_diffs) {
    try {
      snapshotFile(path, opts.agent_id);
    } catch {
      // best-effort; never block lock acquisition on snapshot failure
    }
  }
  return result;
}

export function releaseLock(path: string, agent_id: string): boolean {
  const db = getDb();
  const norm = normPath(path);
  const capture = getConfig().capture_diffs;
  // Read the "after" contents while we still hold the lock — otherwise a
  // racing agent could acquire the lock and modify the file between our
  // DELETE and the disk read, producing a misattributed diff.
  const after = capture ? readCurrentForDiff(norm) : null;

  // Single-statement release: `DELETE ... RETURNING task_id` is atomic on its
  // own, so we drop the previous IMMEDIATE-wrapped (SELECT + DELETE) pair —
  // shrinks the write window and removes one prepared-statement step.
  const released = db
    .prepare('DELETE FROM file_locks WHERE path = ? AND agent_id = ? RETURNING task_id')
    .get(norm, agent_id) as { task_id: string | null } | undefined;

  if (!released) return false;

  if (capture) {
    try {
      captureChangeOnRelease(norm, agent_id, released.task_id, after ?? undefined);
    } catch {
      // best-effort
    }
  } else {
    dropSnapshot(norm, agent_id);
  }
  logActivity(agent_id, null, 'unlock', `Released ${norm}`);
  return true;
}

export function releaseAllLocksForAgent(agent_id: string): number {
  const db = getDb();
  const capture = getConfig().capture_diffs;

  // Phase 1: snapshot list + read "after" contents while locks are still held.
  const all = db
    .prepare('SELECT path, task_id FROM file_locks WHERE agent_id = ?')
    .all(agent_id) as Array<{ path: string; task_id: string | null }>;
  const afters = capture
    ? new Map(all.map((l) => [l.path, readCurrentForDiff(l.path)] as const))
    : null;

  // Phase 2: atomic delete.
  const changes = db.transaction((): number => {
    const info = db.prepare('DELETE FROM file_locks WHERE agent_id = ?').run(agent_id);
    return info.changes;
  }).immediate();

  // Phase 3: capture diffs / drop snapshots using the values we read pre-delete.
  if (capture) {
    for (const l of all) {
      try {
        captureChangeOnRelease(l.path, agent_id, l.task_id, afters?.get(l.path));
      } catch {
        // best-effort
      }
    }
  } else {
    for (const l of all) dropSnapshot(l.path, agent_id);
  }
  return changes;
}

export function listLocks(): FileLock[] {
  return getDb()
    .prepare('SELECT * FROM file_locks ORDER BY acquired_at ASC')
    .all() as FileLock[];
}

export function findLock(path: string): FileLock | null {
  const norm = normPath(path);
  return (getDb().prepare('SELECT * FROM file_locks WHERE path = ?').get(norm) as FileLock | undefined) ?? null;
}

export function sweepExpiredLocks(): number {
  const db = getDb();
  const ts = now();
  // Fast path: if the earliest-expiring lock is still alive, skip the write
  // transaction. With default 5-minute TTLs the common case is "nothing
  // expired", so blindly opening an IMMEDIATE transaction every sweep wastes
  // WAL writes and contends with real lock acquires.
  const minRow = db
    .prepare('SELECT MIN(expires_at) AS min_exp FROM file_locks')
    .get() as { min_exp: number | null };
  if (minRow.min_exp === null || minRow.min_exp >= ts) return 0;
  // Single-statement sweep: `DELETE ... RETURNING path, agent_id` does the
  // delete and gives us the rows that went away in one shot — replaces the
  // earlier (SELECT, then DELETE) pair that doubled the prepared statements.
  // The implicit transaction around a single DML statement is enough; we
  // drop the explicit IMMEDIATE wrapper so we don't hold the write lock
  // while computing JS-side snapshot cleanups.
  const expired = db
    .prepare('DELETE FROM file_locks WHERE expires_at < ? RETURNING path, agent_id')
    .all(ts) as Array<{ path: string; agent_id: string }>;
  for (const e of expired) dropSnapshot(e.path, e.agent_id);
  return expired.length;
}
