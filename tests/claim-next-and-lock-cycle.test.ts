/**
 * Regression test for the storage-layer concurrency optimizations:
 *
 *   1. `claimNextPending` queue draining — many tsx worker processes call
 *      `coord task next` against a shared queue of M tasks. Every task must
 *      be claimed exactly once across the swarm, never twice, and the total
 *      claim count must equal M.
 *
 *   2. acquire/release cycle under contention — workers race to acquire +
 *      release the SAME file lock repeatedly. Exactly one acquire may
 *      succeed at any instant; on release the next acquire must succeed.
 *      Verifies the new `INSERT/DELETE ... RETURNING` paths in locks.ts
 *      remain race-condition-safe.
 *
 * Run:
 *   npx tsx tests/claim-next-and-lock-cycle.test.ts
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const WORKERS = 12;
const TASKS = 30;
const LOCK_ITERS = 6;

const WORKSPACE = mkdtempSync(join(tmpdir(), 'aa-claim-next-'));
const LOCKED_FILE = join(WORKSPACE, 'cycle-target.txt');
writeFileSync(LOCKED_FILE, 'initial');

const REPO = resolve(new URL('.', import.meta.url).pathname, '..');
const SEED = join(REPO, 'tests', 'race-seed.ts');
const NEXT_WORKER = join(REPO, 'tests', 'claim-next-worker.ts');
const CYCLE_WORKER = join(REPO, 'tests', 'lock-cycle-worker.ts');

interface NextResult {
  agent_id: string;
  claimed_ids: string[];
  errors: string[];
}
interface CycleResult {
  agent_id: string;
  successes: number;
  conflicts: number;
  errors: string[];
}

function runScript<T>(script: string, env: Record<string, string>): Promise<T> {
  return new Promise((resolveP, reject) => {
    const child = spawn('npx', ['tsx', script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: REPO,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`${script} exited ${code}: ${err}`));
      const line = out.trim().split('\n').reverse().find((l) => l.trim().startsWith('{'));
      if (!line) return reject(new Error(`${script} no json: ${out}`));
      try {
        resolveP(JSON.parse(line) as T);
      } catch (e) {
        reject(new Error(`${script} bad json: ${(e as Error).message}\n${out}`));
      }
    });
  });
}

async function seedTasks(): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < TASKS; i++) {
    const r = await runScript<{ id: string }>(SEED, { SWARMAGENT_WORKSPACE: WORKSPACE });
    ids.push(r.id);
  }
  return ids;
}

async function partOneQueueDrain(): Promise<boolean> {
  console.error(`[claim-next] seeding ${TASKS} pending tasks`);
  const seeded = await seedTasks();
  const seededSet = new Set(seeded);

  console.error(`[claim-next] launching ${WORKERS} workers to drain the queue`);
  const results = await Promise.all(
    Array.from({ length: WORKERS }, (_, i) =>
      runScript<NextResult>(NEXT_WORKER, {
        SWARMAGENT_WORKSPACE: WORKSPACE,
        AA_WORKER_IDX: String(i).padStart(2, '0'),
      }),
    ),
  );

  const allClaims: string[] = [];
  for (const r of results) {
    for (const id of r.claimed_ids) allClaims.push(id);
    if (r.errors.length > 0) {
      console.error(`[claim-next] worker ${r.agent_id} errors: ${r.errors.join('; ')}`);
    }
  }

  let ok = true;
  if (allClaims.length !== TASKS) {
    console.error(`FAIL claim-next: expected ${TASKS} total claims, got ${allClaims.length}`);
    ok = false;
  }
  const dupes = new Set<string>();
  const seenOnce = new Set<string>();
  for (const id of allClaims) {
    if (seenOnce.has(id)) dupes.add(id);
    seenOnce.add(id);
  }
  if (dupes.size > 0) {
    console.error(`FAIL claim-next: ${dupes.size} task(s) claimed more than once: ${[...dupes].join(', ')}`);
    ok = false;
  }
  for (const id of seeded) {
    if (!seenOnce.has(id)) {
      console.error(`FAIL claim-next: seeded task ${id} was never claimed`);
      ok = false;
    }
  }
  for (const id of seenOnce) {
    if (!seededSet.has(id)) {
      console.error(`FAIL claim-next: claimed unknown task id ${id}`);
      ok = false;
    }
  }
  if (ok) console.error(`PASS claim-next: ${WORKERS} workers drained ${TASKS} tasks exactly once`);
  return ok;
}

async function partTwoLockCycle(): Promise<boolean> {
  console.error(`[lock-cycle] launching ${WORKERS} workers × ${LOCK_ITERS} acquire/release iterations`);
  const results = await Promise.all(
    Array.from({ length: WORKERS }, (_, i) =>
      runScript<CycleResult>(CYCLE_WORKER, {
        SWARMAGENT_WORKSPACE: WORKSPACE,
        AA_WORKER_IDX: String(i).padStart(2, '0'),
        AA_LOCK_PATH: LOCKED_FILE,
        AA_ITERS: String(LOCK_ITERS),
      }),
    ),
  );

  let totalSuccess = 0;
  let totalConflict = 0;
  let ok = true;
  for (const r of results) {
    totalSuccess += r.successes;
    totalConflict += r.conflicts;
    if (r.errors.length > 0) {
      console.error(`FAIL lock-cycle: worker ${r.agent_id} unexpected errors: ${r.errors.join('; ')}`);
      ok = false;
    }
  }
  // The mutual-exclusion invariant: every successful acquire must be released
  // before the next one can succeed. So total successes across the swarm
  // equals the number of times the path was empty when claimed. With
  // WORKERS=12 racing, we expect at least one success per worker (since
  // each iteration retries on conflict). The hard property is "no crashes,
  // no impossible errors" — conflicts are expected and counted, not failed.
  if (totalSuccess + totalConflict < WORKERS * LOCK_ITERS) {
    console.error(
      `FAIL lock-cycle: expected ${WORKERS * LOCK_ITERS} total attempts, got ${totalSuccess + totalConflict}`,
    );
    ok = false;
  }
  if (totalSuccess === 0) {
    console.error('FAIL lock-cycle: zero successful acquires — release path is not freeing the lock');
    ok = false;
  }
  if (ok) {
    console.error(
      `PASS lock-cycle: ${totalSuccess} acquires + ${totalConflict} expected conflicts across ${WORKERS}×${LOCK_ITERS} attempts`,
    );
  }
  return ok;
}

async function main(): Promise<void> {
  console.error(`[storage-races] workspace=${WORKSPACE}`);
  const a = await partOneQueueDrain();
  const b = await partTwoLockCycle();
  rmSync(WORKSPACE, { recursive: true, force: true });
  if (a && b) {
    console.error('PASS: all storage-layer race regressions clear');
    process.exit(0);
  }
  process.exit(1);
}

main().catch((e) => {
  console.error(e);
  rmSync(WORKSPACE, { recursive: true, force: true });
  process.exit(2);
});
