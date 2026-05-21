import { mkdirSync, existsSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function workspaceRoot(): string {
  return process.env.SWARMAGENT_WORKSPACE
    ? resolve(process.env.SWARMAGENT_WORKSPACE)
    : process.cwd();
}

// `.swarmagent/` holds the SQLite state file (with file snapshots and knowledge
// content), agent identity JSON, dispatch briefings, and config — none of it
// should be readable by other local users. Force-tighten to 0700 on both
// create and access in case an earlier run made it world-traversable.
function tightenDir(dir: string): void {
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best-effort
  }
}

export function swarmagentDir(workspace = workspaceRoot()): string {
  const dir = join(workspace, '.swarmagent');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  tightenDir(dir);
  return dir;
}

export function dbPath(workspace = workspaceRoot()): string {
  return join(swarmagentDir(workspace), 'state.db');
}

export function logsDir(workspace = workspaceRoot()): string {
  const dir = join(swarmagentDir(workspace), 'logs');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  tightenDir(dir);
  return dir;
}

export function templatesDir(): string {
  // dist/shared -> ../../templates (from compiled), src/shared -> ../../templates (from tsx)
  const here = new URL('.', import.meta.url).pathname;
  return resolve(here, '..', '..', 'templates');
}
