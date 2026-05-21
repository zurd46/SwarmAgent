/**
 * Regression tests for `inboxFor`:
 *   - direct + broadcast messages both surface
 *   - sender's own messages never show in their own inbox
 *   - ordering is ASCending by created_at (oldest first)
 *   - limit + offset paginate correctly across the merged set
 *   - unreadOnly filter excludes read messages
 *   - back-compat: passing a bare boolean still works
 *
 * Run: npx tsx tests/inbox-pagination.test.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WORKSPACE = mkdtempSync(join(tmpdir(), 'aa-inbox-'));
process.env.SWARMAGENT_WORKSPACE = WORKSPACE;

const { registerAgent } = await import('../src/core/registry.js');
const { sendMessage, inboxFor, markRead, INBOX_MAX_LIMIT } = await import(
  '../src/core/messages.js'
);
const { getDb } = await import('../src/shared/db.js');

const A = 'a-inbox-alice';
const B = 'a-inbox-bob';
const C = 'a-inbox-carol';
registerAgent({ id: A, name: 'alice', workspace: WORKSPACE });
registerAgent({ id: B, name: 'bob', workspace: WORKSPACE });
registerAgent({ id: C, name: 'carol', workspace: WORKSPACE });

const sent: string[] = [];

// Send 6 messages in a controlled order with monotonic timestamps.
// We use the raw DB rather than sendMessage because the API uses Date.now()
// and we want deterministic created_at values to test ordering precisely.
const db = getDb();
const insert = db.prepare(
  `INSERT INTO messages (id, from_agent, to_agent, task_id, content, read, created_at)
   VALUES (?, ?, ?, NULL, ?, 0, ?)`,
);
function seed(id: string, from: string, to: string | null, content: string, ts: number): void {
  insert.run(id, from, to, content, ts);
  sent.push(id);
}

// Timeline (oldest -> newest):
//  t=1  bob   -> alice  "1: direct"
//  t=2  bob   -> NULL   "2: broadcast"
//  t=3  carol -> alice  "3: direct"
//  t=4  alice -> NULL   "4: alice's own broadcast (must not show in alice inbox)"
//  t=5  carol -> NULL   "5: broadcast"
//  t=6  bob   -> alice  "6: direct"
seed('m1', B, A, '1: direct', 1);
seed('m2', B, null, '2: broadcast', 2);
seed('m3', C, A, '3: direct', 3);
seed('m4', A, null, '4: own broadcast', 4);
seed('m5', C, null, '5: broadcast', 5);
seed('m6', B, A, '6: direct', 6);

const fails: string[] = [];
function check(label: string, cond: boolean, extra = ''): void {
  if (!cond) fails.push(`FAIL: ${label}${extra ? ` — ${extra}` : ''}`);
}

// --- ordering + sender exclusion ---------------------------------------------
const inboxAll = inboxFor(A, { unreadOnly: false, limit: 100 });
const ids = inboxAll.map((m) => m.id);
check(
  'ordering ASC by created_at',
  JSON.stringify(ids) === JSON.stringify(['m1', 'm2', 'm3', 'm5', 'm6']),
  `got ${JSON.stringify(ids)}`,
);
check(
  "alice's own broadcast (m4) excluded from her inbox",
  !ids.includes('m4'),
);
check(
  'broadcasts addressed to all (m2, m5) included',
  ids.includes('m2') && ids.includes('m5'),
);

// --- pagination across merged direct+broadcast set ---------------------------
const page1 = inboxFor(A, { unreadOnly: false, limit: 2, offset: 0 });
const page2 = inboxFor(A, { unreadOnly: false, limit: 2, offset: 2 });
const page3 = inboxFor(A, { unreadOnly: false, limit: 2, offset: 4 });
check(
  'page1 = [m1, m2]',
  JSON.stringify(page1.map((m) => m.id)) === JSON.stringify(['m1', 'm2']),
  JSON.stringify(page1.map((m) => m.id)),
);
check(
  'page2 = [m3, m5]',
  JSON.stringify(page2.map((m) => m.id)) === JSON.stringify(['m3', 'm5']),
  JSON.stringify(page2.map((m) => m.id)),
);
check(
  'page3 = [m6]',
  JSON.stringify(page3.map((m) => m.id)) === JSON.stringify(['m6']),
  JSON.stringify(page3.map((m) => m.id)),
);

// --- unreadOnly filter -------------------------------------------------------
markRead('m1');
markRead('m2');
const unread = inboxFor(A, { unreadOnly: true, limit: 100 });
check(
  'after marking m1+m2 read, unread inbox = [m3, m5, m6]',
  JSON.stringify(unread.map((m) => m.id)) === JSON.stringify(['m3', 'm5', 'm6']),
  JSON.stringify(unread.map((m) => m.id)),
);

// --- back-compat: bare boolean argument -------------------------------------
const compatUnread = inboxFor(A, true);
const compatAll = inboxFor(A, false);
check(
  'bare-boolean call (true) returns same unread set',
  JSON.stringify(compatUnread.map((m) => m.id)) === JSON.stringify(['m3', 'm5', 'm6']),
);
check(
  'bare-boolean call (false) returns all 5 messages',
  compatAll.length === 5,
);

// --- limit clamp -------------------------------------------------------------
// Asking for a huge limit must not throw and must not exceed the hard cap.
const huge = inboxFor(A, { unreadOnly: false, limit: 999_999 });
check('huge limit clamps to INBOX_MAX_LIMIT', huge.length <= INBOX_MAX_LIMIT);
check('huge limit still returns all 5 visible rows', huge.length === 5);

// --- index used? -------------------------------------------------------------
// EXPLAIN QUERY PLAN should mention the new composite index for at least one
// branch of the UNION. We do a soft check — if it ever falls back to SCAN
// messages, that's a regression worth surfacing.
const plan = db
  .prepare(
    `EXPLAIN QUERY PLAN
       SELECT * FROM messages
        WHERE to_agent = ? AND from_agent != ? AND read = 0
        ORDER BY created_at ASC LIMIT 10`,
  )
  .all(A, A) as Array<{ detail: string }>;
const detail = plan.map((p) => p.detail).join(' | ');
check(
  'inbox direct branch uses idx_messages_recipient_unread_created',
  detail.includes('idx_messages_recipient_unread_created'),
  detail,
);

rmSync(WORKSPACE, { recursive: true, force: true });

if (fails.length === 0) {
  console.error('PASS: inbox pagination, ordering, and indexing all correct');
  process.exit(0);
} else {
  for (const f of fails) console.error(f);
  process.exit(1);
}
