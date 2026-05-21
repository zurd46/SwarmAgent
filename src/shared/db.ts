import Database from 'better-sqlite3';
import { chmodSync, existsSync } from 'node:fs';
import { dbPath } from './paths.js';

let cached: Database.Database | null = null;

// Tighten the SQLite state files to 0600. better-sqlite3 opens the underlying
// fd via the native sqlite3 open() with default mode 0644 — combined with a
// permissive umask, the DB (which holds file snapshots, knowledge content, and
// agent meta) would otherwise be world-readable, letting any other local user
// scrape arbitrary file contents that an agent had locked.
function tightenStateFiles(path: string): void {
  for (const f of [path, `${path}-wal`, `${path}-shm`]) {
    if (!existsSync(f)) continue;
    try {
      chmodSync(f, 0o600);
    } catch {
      // best-effort — never block startup on a chmod failure
    }
  }
}

export function getDb(): Database.Database {
  if (cached) return cached;
  const path = dbPath();
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  tightenStateFiles(path);
  cached = db;
  return db;
}

export function closeDb(): void {
  if (cached) {
    cached.close();
    cached = null;
  }
}

function migrate(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY
    );
  `);
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number | null };
  const current = row.v ?? 0;

  const migrations: Array<{ v: number; up: string }> = [
    {
      v: 1,
      up: `
        CREATE TABLE agents (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          tmux_session TEXT,
          workspace TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('idle','busy','stale','stopped')),
          current_task_id TEXT,
          started_at INTEGER NOT NULL,
          last_heartbeat INTEGER NOT NULL,
          pid INTEGER,
          meta TEXT
        );

        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL CHECK(status IN ('pending','claimed','in_progress','blocked','done','failed','cancelled')),
          claimed_by TEXT,
          parent_task_id TEXT,
          tags TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          completed_at INTEGER,
          result TEXT,
          FOREIGN KEY (claimed_by) REFERENCES agents(id) ON DELETE SET NULL,
          FOREIGN KEY (parent_task_id) REFERENCES tasks(id) ON DELETE SET NULL
        );

        CREATE INDEX idx_tasks_status ON tasks(status);
        CREATE INDEX idx_tasks_claimed_by ON tasks(claimed_by);

        CREATE TABLE file_locks (
          path TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          task_id TEXT,
          acquired_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          reason TEXT,
          FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE,
          FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL
        );

        CREATE INDEX idx_locks_agent ON file_locks(agent_id);

        CREATE TABLE knowledge (
          id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          task_id TEXT,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          tags TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE,
          FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL
        );

        CREATE VIRTUAL TABLE knowledge_fts USING fts5(
          title, content, tags, content='knowledge', content_rowid='rowid'
        );

        CREATE TRIGGER knowledge_ai AFTER INSERT ON knowledge BEGIN
          INSERT INTO knowledge_fts(rowid, title, content, tags)
          VALUES (new.rowid, new.title, new.content, new.tags);
        END;
        CREATE TRIGGER knowledge_ad AFTER DELETE ON knowledge BEGIN
          INSERT INTO knowledge_fts(knowledge_fts, rowid, title, content, tags)
          VALUES ('delete', old.rowid, old.title, old.content, old.tags);
        END;
        CREATE TRIGGER knowledge_au AFTER UPDATE ON knowledge BEGIN
          INSERT INTO knowledge_fts(knowledge_fts, rowid, title, content, tags)
          VALUES ('delete', old.rowid, old.title, old.content, old.tags);
          INSERT INTO knowledge_fts(rowid, title, content, tags)
          VALUES (new.rowid, new.title, new.content, new.tags);
        END;

        CREATE TABLE activity (
          id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          task_id TEXT,
          kind TEXT NOT NULL,
          message TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
        );

        CREATE INDEX idx_activity_created ON activity(created_at DESC);
        CREATE INDEX idx_activity_agent ON activity(agent_id);

        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          from_agent TEXT NOT NULL,
          to_agent TEXT,
          task_id TEXT,
          content TEXT NOT NULL,
          read INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          FOREIGN KEY (from_agent) REFERENCES agents(id) ON DELETE CASCADE
        );

        CREATE INDEX idx_messages_to ON messages(to_agent, read);
      `,
    },
    {
      v: 2,
      up: `
        CREATE TABLE IF NOT EXISTS lock_snapshots (
          path TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          content_before TEXT,
          existed_before INTEGER NOT NULL,
          taken_at INTEGER NOT NULL,
          PRIMARY KEY (path, agent_id)
        );

        CREATE TABLE IF NOT EXISTS file_changes (
          id TEXT PRIMARY KEY,
          agent_id TEXT,
          task_id TEXT,
          path TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('created','modified','deleted','unchanged')),
          lines_added INTEGER NOT NULL DEFAULT 0,
          lines_removed INTEGER NOT NULL DEFAULT 0,
          unified_diff TEXT,
          created_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_file_changes_created ON file_changes(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_file_changes_agent ON file_changes(agent_id);
        CREATE INDEX IF NOT EXISTS idx_file_changes_task ON file_changes(task_id);
      `,
    },
    {
      // Inbox + knowledge hot paths previously did full-table scans:
      //   - knowledge ORDER BY created_at DESC LIMIT N had no supporting index
      //   - messages inbox filtered by (to_agent, read) and ordered by
      //     created_at, but the old (to_agent, read) index did not cover the
      //     sort and forced SQLite to materialise + sort the entire result.
      // The two composite indexes below let the planner satisfy both the
      // recipient/unread filter and the chronological order with a single
      // index seek per branch of the OR (direct vs. broadcast).
      v: 3,
      up: `
        CREATE INDEX IF NOT EXISTS idx_knowledge_created
          ON knowledge(created_at DESC);

        DROP INDEX IF EXISTS idx_messages_to;
        CREATE INDEX IF NOT EXISTS idx_messages_recipient_unread_created
          ON messages(to_agent, read, created_at);
        CREATE INDEX IF NOT EXISTS idx_messages_created
          ON messages(created_at DESC);
      `,
    },
    {
      // Storage-layer hot paths still scanned full tables:
      //   - sweepExpiredLocks runs every ~5s and filters file_locks by
      //     expires_at; without an index it does a full table scan of every
      //     live lock on each tick. With many active locks this contends
      //     with concurrent acquireLock writers.
      //   - claimNextPending fetches the oldest pending task with
      //     `status='pending' ORDER BY created_at ASC LIMIT 1`. The existing
      //     idx_tasks_status only narrows the candidate set; SQLite still has
      //     to scan + sort those rows by created_at on every claim. A
      //     compound (status, created_at) index lets the planner satisfy
      //     both the filter and the order with a single index seek.
      v: 4,
      up: `
        CREATE INDEX IF NOT EXISTS idx_locks_expires
          ON file_locks(expires_at);
        CREATE INDEX IF NOT EXISTS idx_tasks_status_created
          ON tasks(status, created_at);
      `,
    },
  ];

  const apply = db.transaction((m: { v: number; up: string }) => {
    db.exec(m.up);
    db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(m.v);
  });

  for (const m of migrations) {
    if (m.v > current) apply(m);
  }
}

export function now(): number {
  return Date.now();
}
