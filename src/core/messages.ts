import { getDb, now } from '../shared/db.js';
import { newMessageId } from '../shared/ids.js';
import { LIMITS, sanitizeAndCap, sanitizeId } from '../shared/sanitize.js';
import type { AgentMessage } from '../shared/types.js';
import { logActivity } from './registry.js';

export class MessageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MessageError';
  }
}

export function sendMessage(opts: {
  from_agent: string;
  to_agent?: string | null;
  task_id?: string | null;
  content: string;
}): AgentMessage {
  const from = sanitizeId(opts.from_agent);
  if (!from) throw new MessageError('from_agent is required and must be a valid id');
  const to = opts.to_agent == null || opts.to_agent === '' ? null : sanitizeId(opts.to_agent);
  if (opts.to_agent != null && opts.to_agent !== '' && !to) {
    throw new MessageError('to_agent must be a valid id (or omitted for broadcast)');
  }
  const taskId = opts.task_id == null || opts.task_id === '' ? null : sanitizeId(opts.task_id);
  if (opts.task_id != null && opts.task_id !== '' && !taskId) {
    throw new MessageError('task_id must be a valid id');
  }
  const content = sanitizeAndCap(opts.content, LIMITS.messageContent);
  if (!content) throw new MessageError('message content is empty after sanitization');

  const db = getDb();
  const id = newMessageId();
  db.prepare(
    `INSERT INTO messages (id, from_agent, to_agent, task_id, content, read, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?)`,
  ).run(id, from, to, taskId, content, now());
  logActivity(
    from,
    taskId,
    'message',
    `→ ${to ?? 'broadcast'}: ${content.slice(0, 80)}`,
  );
  return db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as AgentMessage;
}

// Hard caps protect the shared DB from a runaway caller pulling the entire
// table in one request. Defaults match the historical UX (everything fits on
// one screen); callers that genuinely need more must paginate.
export const INBOX_DEFAULT_LIMIT = 100;
export const INBOX_MAX_LIMIT = 500;
export const MESSAGES_DEFAULT_LIMIT = 200;
export const MESSAGES_MAX_LIMIT = 1_000;

function clampLimit(value: number | undefined, defaultValue: number, maxValue: number): number {
  if (value == null || !Number.isFinite(value) || value <= 0) return defaultValue;
  return Math.min(Math.floor(value), maxValue);
}

function clampOffset(value: number | undefined): number {
  if (value == null || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

export interface InboxOptions {
  unreadOnly?: boolean;
  limit?: number;
  offset?: number;
}

export function inboxFor(agent_id: string, opts: InboxOptions | boolean = true): AgentMessage[] {
  // Back-compat: callers historically passed a bare `unreadOnly` boolean.
  const options: InboxOptions =
    typeof opts === 'boolean' ? { unreadOnly: opts } : opts;
  const unreadOnly = options.unreadOnly ?? true;
  const limit = clampLimit(options.limit, INBOX_DEFAULT_LIMIT, INBOX_MAX_LIMIT);
  const offset = clampOffset(options.offset);

  // The recipient filter is (to_agent = ? OR to_agent IS NULL). SQLite can
  // serve each branch from idx_messages_recipient_unread_created cheaply, but
  // an OR over an indexed and NULL-tested column often defeats the optimizer
  // and forces a full scan + sort. UNION ALL forces two index seeks and keeps
  // the per-branch ordering, which we re-sort once at the outer query — but
  // that final sort is on a tiny bounded set (at most 2 * LIMIT rows), not on
  // the entire messages table.
  const db = getDb();
  const readClause = unreadOnly ? 'AND read = 0' : '';
  // SQLite forbids ORDER BY / LIMIT directly on compound-select arms unless
  // wrapped in a subquery — hence the SELECT * FROM (...) wrapper around each
  // branch. The outer query sorts the merged (small, bounded) set and
  // applies the final pagination.
  const sql = `
    SELECT * FROM (
      SELECT * FROM (
        SELECT * FROM messages
          WHERE to_agent = ? AND from_agent != ? ${readClause}
          ORDER BY created_at ASC LIMIT ? OFFSET ?
      )
      UNION ALL
      SELECT * FROM (
        SELECT * FROM messages
          WHERE to_agent IS NULL AND from_agent != ? ${readClause}
          ORDER BY created_at ASC LIMIT ? OFFSET ?
      )
    )
    ORDER BY created_at ASC, id ASC
    LIMIT ? OFFSET ?
  `;
  // Per-branch we fetch (limit + offset) rows so the outer ORDER BY + OFFSET
  // can still produce a correctly-paginated merged view.
  const perBranch = limit + offset;
  return db
    .prepare(sql)
    .all(
      agent_id,
      agent_id,
      perBranch,
      0,
      agent_id,
      perBranch,
      0,
      limit,
      offset,
    ) as AgentMessage[];
}

export function markRead(messageId: string): void {
  getDb().prepare('UPDATE messages SET read = 1 WHERE id = ?').run(messageId);
}

export function listAllMessages(limit = MESSAGES_DEFAULT_LIMIT, offset = 0): AgentMessage[] {
  const lim = clampLimit(limit, MESSAGES_DEFAULT_LIMIT, MESSAGES_MAX_LIMIT);
  const off = clampOffset(offset);
  return getDb()
    .prepare('SELECT * FROM messages ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?')
    .all(lim, off) as AgentMessage[];
}
