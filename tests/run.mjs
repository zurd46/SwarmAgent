#!/usr/bin/env node
/**
 * Parallel test runner for SwarmAgent.
 *
 * Each `tests/*.test.ts` script is self-contained: it mkdtemps its own
 * SWARMAGENT_WORKSPACE, runs assertions inline, and exits with 0/1. There's no
 * mocha/jest layer to share state between them, so they're trivially safe to
 * run in parallel — we just spawn each as its own `tsx` subprocess and report
 * the aggregate result.
 *
 * The runner is deliberately tiny so it has zero dependencies of its own.
 */
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cpus } from 'node:os';

const TESTS_DIR = resolve(new URL('.', import.meta.url).pathname);
const TEST_PATTERN = /\.test\.ts$/;

const files = readdirSync(TESTS_DIR)
  .filter((f) => TEST_PATTERN.test(f))
  .map((f) => join(TESTS_DIR, f))
  .sort();

if (files.length === 0) {
  console.error('No *.test.ts files found in tests/');
  process.exit(1);
}

// Concurrency: default to ⌈cpu/2⌉ — enough to overlap I/O-bound SQLite work
// without overwhelming a laptop. Override with TEST_CONCURRENCY=<n>.
const cpuCount = cpus().length;
const concurrency = Math.max(
  1,
  Number(process.env.TEST_CONCURRENCY) || Math.ceil(cpuCount / 2),
);

function runOne(file) {
  return new Promise((resolveP) => {
    const started = Date.now();
    const child = spawn('npx', ['tsx', file], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b) => (stdout += b.toString()));
    child.stderr.on('data', (b) => (stderr += b.toString()));
    child.on('close', (code) => {
      resolveP({
        file,
        code: code ?? -1,
        ms: Date.now() - started,
        stdout,
        stderr,
      });
    });
    child.on('error', (err) => {
      resolveP({
        file,
        code: -1,
        ms: Date.now() - started,
        stdout,
        stderr: `${stderr}\n${err.message}`,
      });
    });
  });
}

async function main() {
  const queue = files.slice();
  const results = [];
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      if (!next) return;
      const r = await runOne(next);
      results.push(r);
      const tag = r.code === 0 ? 'PASS' : 'FAIL';
      const rel = r.file.replace(`${TESTS_DIR}/`, '');
      console.log(`${tag} ${rel} (${r.ms}ms)`);
      if (r.code !== 0) {
        // On failure, surface the test's own output so the caller can debug
        // without re-running. Tests print PASS/FAIL banners to stderr, so we
        // include both streams.
        if (r.stdout.trim()) console.log(r.stdout.trim());
        if (r.stderr.trim()) console.log(r.stderr.trim());
      }
    }
  });

  const t0 = Date.now();
  await Promise.all(workers);
  const elapsed = Date.now() - t0;

  const failed = results.filter((r) => r.code !== 0);
  console.log('');
  console.log(
    `${results.length} test(s), ${failed.length} failed · concurrency=${concurrency} · ${elapsed}ms total`,
  );
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
