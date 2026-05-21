/**
 * Worker for claim-next-and-lock-cycle.test.ts (part 2).
 *
 * Repeatedly acquires + releases the same file lock. A LockError with a
 * conflict (someone else currently holds it) is expected and counted; any
 * other error is reported back to the test harness as a failure.
 *
 * Env in: SWARMAGENT_WORKSPACE, AA_LOCK_PATH, AA_WORKER_IDX, AA_ITERS.
 */
import { registerAgent } from '../src/core/registry.js';
import { acquireLock, releaseLock, LockError } from '../src/core/locks.js';

const idx = process.env.AA_WORKER_IDX ?? '00';
const id = `a-cycle${idx.padStart(2, '0')}`;
const path = process.env.AA_LOCK_PATH;
const iters = Number(process.env.AA_ITERS ?? '5');
if (!path) {
  console.error('missing AA_LOCK_PATH');
  process.exit(2);
}

registerAgent({ id, name: `cycle-${idx}`, workspace: process.env.SWARMAGENT_WORKSPACE ?? '' });

await new Promise((r) => setTimeout(r, Math.random() * 25));

let successes = 0;
let conflicts = 0;
const errors: string[] = [];

for (let i = 0; i < iters; i++) {
  try {
    acquireLock({ path, agent_id: id, task_id: null });
    successes++;
    // Hold the lock for a tiny window so other workers actually contend.
    await new Promise((r) => setTimeout(r, 1 + Math.floor(Math.random() * 4)));
    const released = releaseLock(path, id);
    if (!released) {
      // Should never happen: we just acquired with this agent_id.
      errors.push(`releaseLock returned false for agent_id=${id}`);
    }
  } catch (e) {
    if (e instanceof LockError && e.conflict) {
      conflicts++;
      // Back off a touch before retrying so we don't hammer the busy_timeout.
      await new Promise((r) => setTimeout(r, 2));
    } else {
      errors.push((e as Error).message ?? String(e));
    }
  }
}

console.log(JSON.stringify({ agent_id: id, successes, conflicts, errors }));
