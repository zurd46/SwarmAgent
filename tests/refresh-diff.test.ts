/**
 * Regression test: lock refresh must NOT clobber the original pre-edit
 * snapshot. Reproduces the bug where calling acquireLock twice for the same
 * (path, agent) overwrote `lock_snapshots.content_before`, so the diff
 * captured on release showed no changes.
 *
 * Run: npx tsx tests/refresh-diff.test.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WORKSPACE = mkdtempSync(join(tmpdir(), 'aa-refresh-'));
process.env.SWARMAGENT_WORKSPACE = WORKSPACE;

const target = join(WORKSPACE, 'file.txt');
writeFileSync(target, 'before\n');

const { registerAgent } = await import('../src/core/registry.js');
const { acquireLock, releaseLock } = await import('../src/core/locks.js');
const { changesForAgent } = await import('../src/core/diffs.js');

const id = 'a-refresh1';
registerAgent({ id, name: 'refresh-test', workspace: WORKSPACE });

acquireLock({ path: target, agent_id: id, task_id: null });
writeFileSync(target, 'after-1\n');
// Refresh — this previously overwrote the original snapshot
acquireLock({ path: target, agent_id: id, task_id: null });
writeFileSync(target, 'after-2\n');
releaseLock(target, id);

const changes = changesForAgent(id);
let pass = false;
if (changes.length === 1) {
  const c = changes[0]!;
  if (c.kind === 'modified' && c.lines_added >= 1 && c.lines_removed >= 1) pass = true;
}

if (pass) {
  console.error(`PASS: diff captured correctly across refresh (${JSON.stringify(changes[0])})`);
} else {
  console.error('FAIL: expected one modified change with added+removed lines, got:');
  console.error(JSON.stringify(changes, null, 2));
}

rmSync(WORKSPACE, { recursive: true, force: true });
process.exit(pass ? 0 : 1);
