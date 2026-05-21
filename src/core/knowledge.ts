import { getDb, now } from '../shared/db.js';
import { newKnowledgeId } from '../shared/ids.js';
import {
  LIMITS,
  sanitizeAndCap,
  sanitizeId,
  sanitizeTagList,
  sanitizeText,
} from '../shared/sanitize.js';
import type { Knowledge, KnowledgeKind } from '../shared/types.js';
import { logActivity } from './registry.js';

export class KnowledgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnowledgeError';
  }
}

export interface AddKnowledgeInput {
  agent_id: string;
  task_id?: string | null;
  kind: KnowledgeKind;
  title: string;
  content: string;
  tags?: string[];
}

const VALID_KINDS: ReadonlySet<KnowledgeKind> = new Set([
  'finding',
  'decision',
  'warning',
  'snippet',
  'reference',
]);

export function addKnowledge(input: AddKnowledgeInput): Knowledge {
  const agentId = sanitizeId(input.agent_id);
  if (!agentId) throw new KnowledgeError('agent_id is required and must be a valid id');
  const taskId = input.task_id == null || input.task_id === '' ? null : sanitizeId(input.task_id);
  if (input.task_id != null && input.task_id !== '' && !taskId) {
    throw new KnowledgeError('task_id must be a valid id');
  }
  if (!VALID_KINDS.has(input.kind)) {
    throw new KnowledgeError(
      `kind must be one of: ${Array.from(VALID_KINDS).join(', ')} (got "${String(input.kind)}")`,
    );
  }
  const title = sanitizeAndCap(input.title, LIMITS.knowledgeTitle);
  if (!title) throw new KnowledgeError('title is empty after sanitization');
  const content = sanitizeAndCap(input.content, LIMITS.knowledgeContent);
  if (!content) throw new KnowledgeError('content is empty after sanitization');
  const tags = sanitizeTagList(input.tags, LIMITS.knowledgeTagItem, LIMITS.knowledgeTagCount);

  const db = getDb();
  const id = newKnowledgeId();
  db.prepare(
    `INSERT INTO knowledge (id, agent_id, task_id, kind, title, content, tags, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, agentId, taskId, input.kind, title, content, tags.join(','), now());
  logActivity(agentId, taskId, 'knowledge', `[${input.kind}] ${title}`);
  return getDb().prepare('SELECT * FROM knowledge WHERE id = ?').get(id) as Knowledge;
}

// Hard caps protect the shared DB from a runaway caller streaming the whole
// table back. Defaults match historical CLI behaviour; pagination is opt-in.
export const KNOWLEDGE_LIST_DEFAULT_LIMIT = 200;
export const KNOWLEDGE_LIST_MAX_LIMIT = 1_000;
export const KNOWLEDGE_SEARCH_DEFAULT_LIMIT = 50;
export const KNOWLEDGE_SEARCH_MAX_LIMIT = 200;

function clampLimit(value: number | undefined, defaultValue: number, maxValue: number): number {
  if (value == null || !Number.isFinite(value) || value <= 0) return defaultValue;
  return Math.min(Math.floor(value), maxValue);
}

function clampOffset(value: number | undefined): number {
  if (value == null || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

export function listKnowledge(limit = KNOWLEDGE_LIST_DEFAULT_LIMIT, offset = 0): Knowledge[] {
  const lim = clampLimit(limit, KNOWLEDGE_LIST_DEFAULT_LIMIT, KNOWLEDGE_LIST_MAX_LIMIT);
  const off = clampOffset(offset);
  return getDb()
    .prepare('SELECT * FROM knowledge ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?')
    .all(lim, off) as Knowledge[];
}

export function searchKnowledge(
  query: string,
  limit: number = KNOWLEDGE_SEARCH_DEFAULT_LIMIT,
  offset: number = 0,
): Knowledge[] {
  const db = getDb();
  const lim = clampLimit(limit, KNOWLEDGE_SEARCH_DEFAULT_LIMIT, KNOWLEDGE_SEARCH_MAX_LIMIT);
  const off = clampOffset(offset);
  // Sanitize, tokenize on whitespace, escape FTS5 specials, and apply prefix
  // matching to each term so "token" matches "tokens", "auth" matches
  // "authentication", etc. We cap the token count so a query like
  // "a b c d e f g ..." can't blow up the FTS engine or the prepared statement.
  const sanitized = sanitizeText(query);
  const terms = sanitized
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, LIMITS.searchQueryTokens)
    .map((t) => `"${t.replace(/"/g, '""')}"*`);
  const fts = terms.join(' AND ');
  try {
    if (!fts) return [];
    return db
      .prepare(
        `SELECT k.* FROM knowledge k
           JOIN knowledge_fts f ON f.rowid = k.rowid
          WHERE knowledge_fts MATCH ?
          ORDER BY k.created_at DESC, k.id DESC
          LIMIT ? OFFSET ?`,
      )
      .all(fts, lim, off) as Knowledge[];
  } catch {
    // FTS5 can still reject pathological inputs (e.g. only-punctuation). Fall
    // back to a parameterized LIKE search against the sanitized query.
    const like = `%${sanitized.replace(/[%_]/g, (m) => `\\${m}`)}%`;
    return db
      .prepare(
        `SELECT * FROM knowledge
            WHERE title LIKE ? ESCAPE '\\'
               OR content LIKE ? ESCAPE '\\'
               OR tags LIKE ? ESCAPE '\\'
            ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(like, like, like, lim, off) as Knowledge[];
  }
}

export function getKnowledge(id: string): Knowledge | null {
  return (getDb().prepare('SELECT * FROM knowledge WHERE id = ?').get(id) as Knowledge | undefined) ?? null;
}
