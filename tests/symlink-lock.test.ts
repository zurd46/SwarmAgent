/**
 * Regression test: locking /workspace/file.txt and /workspace/link.txt
 * (where link.txt is a symlink to file.txt) must collide — they refer to
 * the same underlying inode and only one agent should be allowed to edit
 * at a time.
 *
 * Run: npx tsx tests/symlink-lock.test.ts
 */
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WORKSPACE = mkdtempSync(join(tmpdir(), 'aa-symlink-'));
process.env.SWARMAGENT_WORKSPACE = WORKSPACE;

const target = join(WORKSPACE, 'file.txt');
const link = join(WORKSPACE, 'link.txt');
writeFileSync(target, 'hello');
symlinkSync(target, link);

const { registerAgent } = await import('../src/core/registry.js');
const { acquireLock, LockError } = await import('../src/core/locks.js');

registerAgent({ id: 'a-sym1', name: 'sym1', workspace: WORKSPACE });
registerAgent({ id: 'a-sym2', name: 'sym2', workspace: WORKSPACE });

acquireLock({ path: target, agent_id: 'a-sym1', task_id: null });

let conflicted = false;
try {
  acquireLock({ path: link, agent_id: 'a-sym2', task_id: null });
} catch (e) {
  if (e instanceof LockError) conflicted = true;
}

if (conflicted) {
  console.error('PASS: lock on file.txt blocks lock on link.txt (same inode)');
} else {
  console.error('FAIL: a-sym2 acquired lock on the symlink while a-sym1 held the target');
}

rmSync(WORKSPACE, { recursive: true, force: true });
process.exit(conflicted ? 0 : 1);
