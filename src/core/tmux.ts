import { execFileSync, spawnSync } from 'node:child_process';

export function tmuxAvailable(): boolean {
  const r = spawnSync('tmux', ['-V'], { stdio: 'ignore' });
  return r.status === 0;
}

export function sessionExists(name: string): boolean {
  const r = spawnSync('tmux', ['has-session', '-t', name], { stdio: 'ignore' });
  return r.status === 0;
}

export interface SpawnSessionOpts {
  name: string;
  cwd: string;
  command: string;
  env?: Record<string, string>;
}

export function spawnSession(opts: SpawnSessionOpts): void {
  if (sessionExists(opts.name)) {
    throw new Error(`tmux session "${opts.name}" already exists`);
  }
  const envArgs: string[] = [];
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      envArgs.push('-e', `${k}=${v}`);
    }
  }
  execFileSync(
    'tmux',
    ['new-session', '-d', '-s', opts.name, '-c', opts.cwd, ...envArgs, opts.command],
    { stdio: 'inherit' },
  );
}

export function killSession(name: string): void {
  if (!sessionExists(name)) return;
  spawnSync('tmux', ['kill-session', '-t', name], { stdio: 'ignore' });
}

export function listSessions(): string[] {
  const r = spawnSync('tmux', ['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' });
  if (r.status !== 0) return [];
  return r.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

export function capturePane(name: string, lines = 50): string {
  const r = spawnSync(
    'tmux',
    ['capture-pane', '-t', name, '-p', '-S', `-${lines}`],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) return '';
  return r.stdout;
}

export function sendKeys(name: string, keys: string): void {
  // Use -l (literal) so tmux types the text exactly as-is rather than
  // interpreting parts of it as key names (which it does for argv items
  // by default — e.g. spaces, backticks and brackets in our dispatch text
  // can otherwise mis-tokenize and silently drop characters).
  // We then send Enter as a separate, non-literal call.
  spawnSync('tmux', ['send-keys', '-t', name, '-l', keys], { stdio: 'ignore' });
  spawnSync('tmux', ['send-keys', '-t', name, 'Enter'], { stdio: 'ignore' });
}

/** Send raw key names (e.g. 'C-m', 'Enter', 'Escape') without an implicit Enter. */
export function sendKeyNames(name: string, ...keys: string[]): void {
  spawnSync('tmux', ['send-keys', '-t', name, ...keys], { stdio: 'ignore' });
}
