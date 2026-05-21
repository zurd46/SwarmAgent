/**
 * Concurrent race test for claim + lock.
 *
 * Spawns N tsx worker processes that all try to (a) claim the same pending
 * task and (b) acquire the same file lock, against a shared SQLite DB.
 *
 * Run:
 *   npx tsx tests/concurrent-race.test.ts
 *
 * Asserts exactly one worker wins each race.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const WORKERS = 16;
const WORKSPACE = mkdtempSync(join(tmpdir(), 'aa-race-'));
const LOCKED_FILE = join(WORKSPACE, 'target.txt');
writeFileSync(LOCKED_FILE, 'initial');

const REPO = resolve(new URL('.', import.meta.url).pathname, '..');
const WORKER_SCRIPT = join(REPO, 'tests', 'race-worker.ts');
const SEED_SCRIPT = join(REPO, 'tests', 'race-seed.ts');

interface WorkerResult {
  agent_id: string;
  claim_won: boolean;
  lock_won: boolean;
  claim_error?: string;
  lock_error?: string;
}

function runScript(script: string, env: Record<string, string>): Promise<string> {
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
      resolveP(line);
    });
  });
}

async function main(): Promise<void> {
  console.error(`[race] workspace=${WORKSPACE} workers=${WORKERS}`);
  const seedJson = await runScript(SEED_SCRIPT, { SWARMAGENT_WORKSPACE: WORKSPACE });
  const taskId = (JSON.parse(seedJson) as { id: string }).id;
  console.error(`[race] seeded task ${taskId}`);

  const workerEnv = {
    SWARMAGENT_WORKSPACE: WORKSPACE,
    AA_TASK_ID: taskId,
    AA_LOCK_PATH: LOCKED_FILE,
  };
  const results = await Promise.all(
    Array.from({ length: WORKERS }, (_, i) =>
      runScript(WORKER_SCRIPT, { ...workerEnv, AA_WORKER_IDX: String(i).padStart(2, '0') }).then(
        (l) => JSON.parse(l) as WorkerResult,
      ),
    ),
  );
  for (const r of results) console.error(JSON.stringify(r));
  const claimWinners = results.filter((r) => r.claim_won).length;
  const lockWinners = results.filter((r) => r.lock_won).length;
  let pass = true;
  if (claimWinners !== 1) {
    console.error(`FAIL: expected exactly 1 claim winner, got ${claimWinners}`);
    pass = false;
  }
  if (lockWinners !== 1) {
    console.error(`FAIL: expected exactly 1 lock winner, got ${lockWinners}`);
    pass = false;
  }
  if (pass) console.error(`PASS: 1 claim winner, 1 lock winner across ${WORKERS} processes`);
  rmSync(WORKSPACE, { recursive: true, force: true });
  process.exit(pass ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  rmSync(WORKSPACE, { recursive: true, force: true });
  process.exit(2);
});
