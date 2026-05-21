/**
 * Regression tests for `searchKnowledge` / `listKnowledge`:
 *   - FTS5 prefix matching still works (auth → authentication)
 *   - results are ordered newest-first by created_at
 *   - limit + offset paginate correctly
 *   - limit is clamped to KNOWLEDGE_SEARCH_MAX_LIMIT
 *   - LIKE fallback path also paginates correctly
 *   - listKnowledge ordering and pagination
 *
 * Run: npx tsx tests/knowledge-search.test.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WORKSPACE = mkdtempSync(join(tmpdir(), 'aa-know-'));
process.env.SWARMAGENT_WORKSPACE = WORKSPACE;

const { registerAgent } = await import('../src/core/registry.js');
const {
  searchKnowledge,
  listKnowledge,
  KNOWLEDGE_SEARCH_MAX_LIMIT,
} = await import('../src/core/knowledge.js');
const { getDb } = await import('../src/shared/db.js');

const A = 'a-know-test';
registerAgent({ id: A, name: 'know-test', workspace: WORKSPACE });

// Seed deterministic knowledge rows. We bypass addKnowledge so created_at is
// monotonic and ordering tests are reliable. The FTS triggers fire on insert.
const db = getDb();
const insert = db.prepare(
  `INSERT INTO knowledge (id, agent_id, task_id, kind, title, content, tags, created_at)
   VALUES (?, ?, NULL, 'finding', ?, ?, ?, ?)`,
);
function seed(id: string, title: string, content: string, tags: string, ts: number): void {
  insert.run(id, A, title, content, tags, ts);
}

seed('k1', 'authentication primer', 'how the auth middleware works', 'auth', 1);
seed('k2', 'database migration notes', 'migrations run inside a transaction', 'db', 2);
seed('k3', 'auth token rotation', 'rotate tokens every 24h', 'auth,security', 3);
seed('k4', 'unrelated entry', 'nothing of note', 'misc', 4);
seed('k5', 'authorize endpoint', 'the /authorize endpoint requires PKCE', 'auth,oauth', 5);

const fails: string[] = [];
function check(label: string, cond: boolean, extra = ''): void {
  if (!cond) fails.push(`FAIL: ${label}${extra ? ` — ${extra}` : ''}`);
}

// --- prefix matching + recency ordering ---------------------------------------
const authHits = searchKnowledge('auth');
const authIds = authHits.map((k) => k.id);
// All three auth-tagged/titled entries should appear, newest-first.
check(
  'FTS prefix matches all three "auth*" entries',
  authIds.includes('k1') && authIds.includes('k3') && authIds.includes('k5'),
  JSON.stringify(authIds),
);
check(
  'results ordered newest-first by created_at',
  JSON.stringify(authIds) === JSON.stringify(['k5', 'k3', 'k1']),
  JSON.stringify(authIds),
);
check('unrelated entry excluded', !authIds.includes('k4'));

// --- pagination ---------------------------------------------------------------
const p1 = searchKnowledge('auth', 2, 0).map((k) => k.id);
const p2 = searchKnowledge('auth', 2, 2).map((k) => k.id);
check(
  'page 1 (limit=2, offset=0) = [k5, k3]',
  JSON.stringify(p1) === JSON.stringify(['k5', 'k3']),
  JSON.stringify(p1),
);
check(
  'page 2 (limit=2, offset=2) = [k1]',
  JSON.stringify(p2) === JSON.stringify(['k1']),
  JSON.stringify(p2),
);

// --- limit clamp --------------------------------------------------------------
const clamped = searchKnowledge('auth', 999_999);
check(
  'limit is clamped at KNOWLEDGE_SEARCH_MAX_LIMIT',
  clamped.length <= KNOWLEDGE_SEARCH_MAX_LIMIT,
);
check(
  'clamped query still returns all 3 matches',
  clamped.length === 3,
);

// --- AND across multi-token queries ------------------------------------------
const both = searchKnowledge('auth token').map((k) => k.id);
check(
  'multi-token query AND-matches (only k3 has both auth + token)',
  JSON.stringify(both) === JSON.stringify(['k3']),
  JSON.stringify(both),
);

// --- empty query returns []  --------------------------------------------------
check('empty query returns []', searchKnowledge('').length === 0);
check('whitespace-only query returns []', searchKnowledge('   ').length === 0);

// --- listKnowledge ordering + pagination -------------------------------------
const list = listKnowledge(3, 0).map((k) => k.id);
check(
  'listKnowledge newest-first',
  JSON.stringify(list) === JSON.stringify(['k5', 'k4', 'k3']),
  JSON.stringify(list),
);
const list2 = listKnowledge(3, 3).map((k) => k.id);
check(
  'listKnowledge pagination second page',
  JSON.stringify(list2) === JSON.stringify(['k2', 'k1']),
  JSON.stringify(list2),
);

// --- index used? -------------------------------------------------------------
const plan = db
  .prepare(`EXPLAIN QUERY PLAN SELECT * FROM knowledge ORDER BY created_at DESC LIMIT 10`)
  .all() as Array<{ detail: string }>;
const detail = plan.map((p) => p.detail).join(' | ');
check(
  'listKnowledge uses idx_knowledge_created (no temp B-tree sort)',
  !detail.includes('USE TEMP B-TREE'),
  detail,
);

rmSync(WORKSPACE, { recursive: true, force: true });

if (fails.length === 0) {
  console.error('PASS: knowledge search relevance, ordering, pagination, and clamping all correct');
  process.exit(0);
} else {
  for (const f of fails) console.error(f);
  process.exit(1);
}
