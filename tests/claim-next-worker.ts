/**
 * Worker for claim-next-and-lock-cycle.test.ts (part 1).
 *
 * Calls `claimNextPending` in a loop until the queue returns null, recording
 * every task id it successfully claimed. Prints one JSON line.
 *
 * Env in: SWARMAGENT_WORKSPACE, AA_WORKER_IDX.
 */
import { registerAgent } from '../src/core/registry.js';
import { claimNextPending } from '../src/core/tasks.js';

const idx = process.env.AA_WORKER_IDX ?? '00';
const id = `a-next${idx.padStart(2, '0')}`;

registerAgent({ id, name: `next-${idx}`, workspace: process.env.SWARMAGENT_WORKSPACE ?? '' });

// Small random delay so we interleave with siblings, not all hit BEGIN at once.
await new Promise((r) => setTimeout(r, Math.random() * 25));

const claimed_ids: string[] = [];
const errors: string[] = [];

// Drain the queue: keep claiming until we see two consecutive nulls (gives
// other workers a chance to release their write lock between attempts).
let emptyStreak = 0;
while (emptyStreak < 3) {
  try {
    const t = claimNextPending(id);
    if (t) {
      claimed_ids.push(t.id);
      emptyStreak = 0;
    } else {
      emptyStreak++;
      await new Promise((r) => setTimeout(r, 5));
    }
  } catch (e) {
    errors.push((e as Error).message ?? String(e));
    emptyStreak++;
  }
}

console.log(JSON.stringify({ agent_id: id, claimed_ids, errors }));
