/**
 * Coord CLI latency benchmark.
 *
 * Spawns the compiled `coord` binary repeatedly to measure end-to-end wall
 * time for the commands that show up most in a live agent session
 * (heartbeat, progress, task next, lock acquire/release). Each command runs
 * against a fresh temporary SWARMAGENT_WORKSPACE so the numbers are
 * reproducible and don't depend on a shared DB.
 *
 * Run:
 *   npm run build && npx tsx tests/perf-coord.ts
 *
 * Optional env:
 *   RUNS=N           samples per command (default 15)
 *   COORD=/path      override the binary path (default ./dist/coord/index.js)
 *
 * The script does not assert latency budgets; it just prints a table and
 * exits 0. Use it as a before/after harness when changing the CLI surface.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const RUNS = Number(process.env.RUNS || 15);
const REPO = resolve(new URL('.', import.meta.url).pathname, '..');
const COORD = process.env.COORD ?? join(REPO, 'dist', 'coord', 'index.js');
const WORKSPACE = mkdtempSync(join(tmpdir(), 'perf-coord-'));
const TARGET_FILE = join(WORKSPACE, 'target.txt');
writeFileSync(TARGET_FILE, 'baseline\n');

const ENV = {
  ...process.env,
  SWARMAGENT_WORKSPACE: WORKSPACE,
  SWARMAGENT_AGENT_ID: 'a-perf01',
  SWARMAGENT_JSON: '1',
};

function coord(args: string[]): { ms: number; code: number; stderr: string } {
  const t0 = process.hrtime.bigint();
  const res = spawnSync(process.execPath, [COORD, ...args], {
    env: ENV,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const t1 = process.hrtime.bigint();
  return {
    ms: Number(t1 - t0) / 1e6,
    code: res.status ?? -1,
    stderr: res.stderr?.toString() ?? '',
  };
}

interface Sample {
  label: string;
  setup?: () => void;
  args: () => string[];
  /** Run after each iteration (e.g. to release a lock acquired in args). */
  cleanup?: () => void;
}

const cases: Sample[] = [
  { label: 'coord --help', args: () => ['--help'] },
  { label: 'coord heartbeat', args: () => ['heartbeat'] },
  { label: 'coord progress', args: () => ['progress', 'tick'] },
  { label: 'coord status', args: () => ['status'] },
  { label: 'coord agents', args: () => ['agents'] },
  { label: 'coord activity', args: () => ['activity', '--limit', '10'] },
  { label: 'coord task list', args: () => ['task', 'list'] },
  { label: 'coord lock list', args: () => ['lock', 'list'] },
  { label: 'coord knowledge list', args: () => ['knowledge', 'list', '--limit', '5'] },
  {
    label: 'coord lock acquire+release',
    args: () => ['lock', 'acquire', TARGET_FILE, '--reason', 'perf'],
    cleanup: () => {
      coord(['lock', 'release', TARGET_FILE]);
    },
  },
  {
    // Use a brand-new task each iteration so claim doesn't fail.
    label: 'coord task next',
    args: () => {
      const create = coord(['task', 'create', '--title', `perf-${Math.random().toString(36).slice(2)}`]);
      if (create.code !== 0) throw new Error('failed to seed task: ' + create.stderr);
      return ['task', 'next'];
    },
  },
];

// Register the synthetic agent so the registry-touching commands succeed.
{
  const r = coord(['register', '--id', 'a-perf01', '--name', 'perf']);
  if (r.code !== 0) {
    console.error('failed to register agent:', r.stderr);
    process.exit(1);
  }
}

function summarize(label: string, samples: number[]): string {
  samples.sort((a, b) => a - b);
  const n = samples.length;
  const sum = samples.reduce((a, b) => a + b, 0);
  const avg = sum / n;
  const median = samples[Math.floor(n / 2)] ?? 0;
  const p95 = samples[Math.min(n - 1, Math.floor(n * 0.95))] ?? 0;
  const min = samples[0] ?? 0;
  const max = samples[n - 1] ?? 0;
  return [
    label.padEnd(34),
    `avg=${avg.toFixed(1)}ms`,
    `med=${median.toFixed(1)}ms`,
    `p95=${p95.toFixed(1)}ms`,
    `min=${min.toFixed(1)}ms`,
    `max=${max.toFixed(1)}ms`,
    `n=${n}`,
  ].join('  ');
}

console.log(`# coord CLI perf — RUNS=${RUNS}, workspace=${WORKSPACE}`);
console.log();
try {
  for (const c of cases) {
    c.setup?.();
    // Warm-up — discard first sample so any one-shot setup work
    // (e.g. DB migration) doesn't skew the average.
    {
      const r = coord(c.args());
      if (r.code !== 0 && c.label !== 'coord --help') {
        console.error(`${c.label}: warmup failed code=${r.code} ${r.stderr.slice(0, 200)}`);
      }
      c.cleanup?.();
    }
    const samples: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const r = coord(c.args());
      samples.push(r.ms);
      c.cleanup?.();
    }
    console.log(summarize(c.label, samples));
  }
} finally {
  rmSync(WORKSPACE, { recursive: true, force: true });
}
