/**
 * Worker process for concurrent-race.test.ts.
 * Env in: SWARMAGENT_WORKSPACE, AA_TASK_ID, AA_LOCK_PATH, AA_WORKER_IDX.
 * Prints one JSON line to stdout.
 */
import { registerAgent } from '../src/core/registry.js';
import { claimTask } from '../src/core/tasks.js';
import { acquireLock, LockError } from '../src/core/locks.js';

const idx = process.env.AA_WORKER_IDX ?? '00';
const id = `a-race${idx.padStart(2, '0')}`;
const taskId = process.env.AA_TASK_ID;
const lockPath = process.env.AA_LOCK_PATH;
if (!taskId || !lockPath) {
  console.error('missing env');
  process.exit(2);
}

registerAgent({ id, name: `race-${idx}`, workspace: process.env.SWARMAGENT_WORKSPACE ?? '' });

// Random small delay to encourage interleaving.
await new Promise((r) => setTimeout(r, Math.random() * 30));

let claim_won = false;
let lock_won = false;
let claim_error: string | undefined;
let lock_error: string | undefined;
try {
  const c = claimTask(taskId, id);
  claim_won = !!c;
} catch (e) {
  claim_error = (e as Error).message ?? String(e);
}
try {
  const l = acquireLock({ path: lockPath, agent_id: id, task_id: null });
  lock_won = !!l;
} catch (e) {
  if (e instanceof LockError) lock_error = 'conflict';
  else lock_error = (e as Error).message ?? String(e);
}

console.log(JSON.stringify({ agent_id: id, claim_won, lock_won, claim_error, lock_error }));
