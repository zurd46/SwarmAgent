/**
 * Regression test for the heartbeat / progress loop efficiency improvements:
 *
 *   1. sweepStale() must short-circuit (return 0, no UPDATE) when every
 *      live agent's last_heartbeat is still inside the stale window.
 *   2. sweepExpiredLocks() must short-circuit when no lock is yet expired.
 *   3. logActivity('progress', ...) must dedupe identical consecutive
 *      messages from the same agent within PROGRESS_DEDUPE_WINDOW_MS, but
 *      still record a row when the message text changes.
 *
 * Run: npx tsx tests/heartbeat-efficiency.test.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WORKSPACE = mkdtempSync(join(tmpdir(), 'aa-hbeff-'));
process.env.SWARMAGENT_WORKSPACE = WORKSPACE;

const { registerAgent, sweepStale, logActivity, recentActivity, STALE_AFTER_MS } = await import(
  '../src/core/registry.js'
);
const { acquireLock, sweepExpiredLocks } = await import('../src/core/locks.js');
const { getDb } = await import('../src/shared/db.js');

const failures: string[] = [];
function assert(cond: boolean, msg: string): void {
  if (!cond) failures.push(msg);
}

// ---------- sweepStale short-circuit ----------

registerAgent({ id: 'a-hb1', name: 'hb1', workspace: WORKSPACE });
registerAgent({ id: 'a-hb2', name: 'hb2', workspace: WORKSPACE });

// Healthy swarm: no agent is stale. Should return 0 and not flip any status.
assert(sweepStale() === 0, 'sweepStale on healthy swarm should return 0');

// Backdate one agent's heartbeat past the stale cutoff and re-run.
const db = getDb();
db.prepare('UPDATE agents SET last_heartbeat = ? WHERE id = ?').run(
  Date.now() - STALE_AFTER_MS - 5_000,
  'a-hb1',
);
const flipped = sweepStale();
assert(flipped === 1, `sweepStale on stale agent should flip 1, got ${flipped}`);
const after = db.prepare("SELECT status FROM agents WHERE id = 'a-hb1'").get() as { status: string };
assert(after.status === 'stale', `expected status=stale, got ${after.status}`);

// Re-run: now there are no more idle/busy stragglers, fast path again.
assert(sweepStale() === 0, 'second sweepStale should return 0 (already flipped)');

// ---------- sweepExpiredLocks short-circuit ----------

assert(sweepExpiredLocks() === 0, 'sweepExpiredLocks on empty table should return 0');

// Acquire a lock with a long TTL — sweep should still be a no-op.
acquireLock({ path: 'will-not-expire.txt', agent_id: 'a-hb2', task_id: null, ttl_ms: 60_000 });
assert(sweepExpiredLocks() === 0, 'sweepExpiredLocks with only live locks should return 0');

// Backdate the lock's expires_at and re-run; it should actually clean up.
db.prepare('UPDATE file_locks SET expires_at = ?').run(Date.now() - 1_000);
const swept = sweepExpiredLocks();
assert(swept === 1, `sweepExpiredLocks should clean 1 expired row, got ${swept}`);

// ---------- progress dedupe ----------

const before = recentActivity(50).filter((r) => r.kind === 'progress').length;
logActivity('a-hb2', null, 'progress', 'still working on foo');
logActivity('a-hb2', null, 'progress', 'still working on foo'); // duplicate — should be dropped
logActivity('a-hb2', null, 'progress', 'still working on foo'); // duplicate — should be dropped
logActivity('a-hb2', null, 'progress', 'now doing bar'); // new message — should land
const afterRows = recentActivity(50).filter((r) => r.kind === 'progress' && r.agent_id === 'a-hb2');
const newCount = afterRows.length - before;
assert(
  newCount === 2,
  `progress dedupe: expected 2 new rows (1st + change), got ${newCount}`,
);

// Different agent emitting the same text MUST still land — dedupe is per-agent.
logActivity('a-hb1', null, 'progress', 'still working on foo');
const fromOther = recentActivity(50).filter(
  (r) => r.kind === 'progress' && r.agent_id === 'a-hb1' && r.message === 'still working on foo',
);
assert(fromOther.length === 1, `cross-agent dedupe leak: expected 1 row, got ${fromOther.length}`);

// Non-progress kinds must NOT be deduped (dispatch, lock, etc. carry distinct
// semantics even when their message text repeats).
logActivity('a-hb2', null, 'dispatch', 'duplicate dispatch line');
logActivity('a-hb2', null, 'dispatch', 'duplicate dispatch line');
const dispatchRows = recentActivity(50).filter(
  (r) => r.kind === 'dispatch' && r.agent_id === 'a-hb2',
);
assert(
  dispatchRows.length === 2,
  `non-progress dedupe leak: expected 2 dispatch rows, got ${dispatchRows.length}`,
);

// ---------- report ----------

rmSync(WORKSPACE, { recursive: true, force: true });
if (failures.length === 0) {
  console.error('PASS: heartbeat / progress efficiency invariants hold');
  process.exit(0);
}
console.error('FAIL:');
for (const f of failures) console.error(`  - ${f}`);
process.exit(1);
