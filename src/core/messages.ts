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

export function inboxFor(agent_id: string, unreadOnly = true): AgentMessage[] {
  const db = getDb();
  if (unreadOnly) {
    return db
      .prepare(
        `SELECT * FROM messages WHERE (to_agent = ? OR to_agent IS NULL) AND from_agent != ? AND read = 0 ORDER BY created_at ASC`,
      )
      .all(agent_id, agent_id) as AgentMessage[];
  }
  return db
    .prepare(
      `SELECT * FROM messages WHERE (to_agent = ? OR to_agent IS NULL) AND from_agent != ? ORDER BY created_at ASC`,
    )
    .all(agent_id, agent_id) as AgentMessage[];
}

export function markRead(messageId: string): void {
  getDb().prepare('UPDATE messages SET read = 1 WHERE id = ?').run(messageId);
}

export function listAllMessages(limit = 200): AgentMessage[] {
  return getDb()
    .prepare('SELECT * FROM messages ORDER BY created_at DESC LIMIT ?')
    .all(limit) as AgentMessage[];
}
