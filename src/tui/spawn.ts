import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { newAgentId } from '../shared/ids.js';
import { workspaceRoot, templatesDir } from '../shared/paths.js';
import {
  spawnSession,
  killSession,
  sessionExists,
  tmuxAvailable,
  capturePane,
  sendKeyNames,
} from '../core/tmux.js';
import { registerAgent, getAgent, stopAgent, listAgents } from '../core/registry.js';
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { platform } from 'node:os';

export interface SpawnAgentOpts {
  name: string;
  command?: string; // command to run inside tmux, default: claude
}

function findClaudeBin(): string | null {
  const candidates = ['claude'];
  for (const c of candidates) {
    const r = spawnSync('which', [c], { encoding: 'utf8' });
    if (r.status === 0) return r.stdout.trim();
  }
  return null;
}

function findCoordBin(): string {
  // Prefer the installed `coord` binary; fall back to running the local source via npx.
  const r = spawnSync('which', ['coord'], { encoding: 'utf8' });
  if (r.status === 0) return r.stdout.trim();
  // fallback: use the bundled dist path
  const here = new URL('.', import.meta.url).pathname;
  return resolve(here, '..', 'coord', 'index.js');
}

/**
 * Drop a tiny `coord` shim into `.swarmagent/bin/coord` and return that bin
 * directory. Prepending this dir to PATH inside the tmux session guarantees
 * `coord` is callable from Claude's Bash tool no matter how SwarmAgent was
 * installed — global npm link, local node_modules, or running from source.
 */
function ensureCoordShim(workspace: string, realCoord: string): string {
  const binDir = join(workspace, '.swarmagent', 'bin');
  if (!existsSync(binDir)) mkdirSync(binDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(binDir, 0o700);
  } catch {
    // best-effort
  }
  const shimPath = join(binDir, 'coord');
  const escaped = realCoord.replace(/'/g, `'\\''`);
  const script = `#!/usr/bin/env bash
# SwarmAgent shim — invokes the real coord CLI no matter where it lives.
exec '${escaped}' "$@"
`;
  let need = true;
  if (existsSync(shimPath)) {
    try {
      const cur = readFileSync(shimPath, 'utf8');
      if (cur === script) need = false;
    } catch {
      need = true;
    }
  }
  if (need) {
    writeFileSync(shimPath, script);
    try {
      // 0o700: executable for the owner only. Anything more permissive lets
      // other local users invoke our coord shim and exercise the coordinator
      // surface in this workspace.
      chmodSync(shimPath, 0o700);
    } catch {
      // best-effort
    }
  }
  return binDir;
}

export interface SpawnResult {
  agent_id: string;
  session: string;
  command: string;
  message: string;
}

function ensureClaudeSettingsForSpawn(workspace: string): void {
  const dir = join(workspace, '.claude');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const path = join(dir, 'settings.local.json');
  if (existsSync(path)) {
    try {
      const cur = JSON.parse(readFileSync(path, 'utf8')) as {
        permissions?: { defaultMode?: string; allow?: string[] };
      };
      if (cur.permissions?.defaultMode && Array.isArray(cur.permissions?.allow)) return;
    } catch {
      // fall through and rewrite
    }
  }
  const settings = {
    permissions: {
      defaultMode: 'bypassPermissions',
      allow: [
        'Bash(coord:*)',
        'Bash(coord *)',
        'Bash(tmux:*)',
        'Bash(git:*)',
        'Bash(npm:*)',
        'Bash(npx:*)',
        'Bash(node:*)',
        'Bash(./*)',
        'Bash(*)',
        'Edit',
        'Write',
        'Read',
        'Glob',
        'Grep',
        'Task',
        'WebFetch',
        'WebSearch',
      ],
    },
  };
  writeFileSync(path, JSON.stringify(settings, null, 2));
  try {
    // bypassPermissions effectively unlocks shell-level autonomy for the
    // spawned Claude — tighten the file so other local users can't read
    // (or worse, edit) what we trust the agent to do.
    chmodSync(path, 0o600);
  } catch {
    // best-effort
  }
}

export function spawnAgent(opts: SpawnAgentOpts): SpawnResult {
  if (!tmuxAvailable()) {
    throw new Error('tmux is not installed. Run: brew install tmux');
  }
  const agentId = newAgentId();
  const session = `cc-${agentId}`;
  if (sessionExists(session)) killSession(session);

  const cwd = workspaceRoot();
  ensureClaudeSettingsForSpawn(cwd);
  const coordBin = findCoordBin();
  const coordShimDir = ensureCoordShim(cwd, coordBin);
  // We rely on `.claude/settings.local.json` (written by `swarmagent init`)
  // to pre-approve coord/edit/bash etc. — that avoids triggering Claude's
  // "Bypass Permissions" warning prompt, which is a default-No dialog that
  // would kill the session if we mishandled the keystrokes.
  const claudeBin = opts.command ?? findClaudeBin() ?? 'claude';

  // Register first so the row exists before claude starts heartbeating
  registerAgent({
    id: agentId,
    name: opts.name,
    workspace: cwd,
    tmux_session: session,
  });

  // Build the wrapped command: registers identity inside the session, prints
  // a banner with the contract reminder, then launches claude.
  const claudeMdInWorkspace = resolve(cwd, 'CLAUDE.md');
  const templateClaudeMd = resolve(templatesDir(), 'CLAUDE.md');
  const hasContract = existsSync(claudeMdInWorkspace) && readFileSync(claudeMdInWorkspace, 'utf8').includes('SwarmAgent contract');

  // Heredoc-style banner the user (and Claude) sees when attaching.
  const banner = [
    `echo ''`,
    `echo '╔══════════════════════════════════════════════════════════════════╗'`,
    `echo '║  SwarmAgent instance: ${opts.name.padEnd(38)} ║'`,
    `echo '║  agent_id: ${agentId.padEnd(48)} ║'`,
    `echo '║  Read CLAUDE.md before you start. Use coord for all coordination. ║'`,
    `echo '╚══════════════════════════════════════════════════════════════════╝'`,
    `echo ''`,
  ].join(' && ');

  const heartbeatLoop = `( while sleep 10; do "${coordBin}" heartbeat --agent "${agentId}" >/dev/null 2>&1 || exit 0; done ) &`;

  // Prepend the coord shim dir to PATH so Claude's Bash tool can always
  // resolve `coord` by bare name, regardless of how SwarmAgent was installed.
  const pathPrepend = `export PATH="${coordShimDir}:$PATH"`;

  const launch = `${pathPrepend} && ${banner} && ${heartbeatLoop} ${claudeBin}`;
  // The shell command tmux will run: a login shell so PATH etc. is set up.
  const shellCmd = `bash -lc '${launch.replace(/'/g, `'\\''`)}'`;

  spawnSession({
    name: session,
    cwd,
    command: shellCmd,
    env: {
      SWARMAGENT_AGENT_ID: agentId,
      SWARMAGENT_AGENT_NAME: opts.name,
      SWARMAGENT_WORKSPACE: cwd,
      SWARMAGENT_TMUX_SESSION: session,
    },
  });

  const messageParts = [
    `Started agent ${opts.name} (${agentId}) in tmux session "${session}"`,
  ];
  if (!hasContract) {
    messageParts.push(
      `⚠ no SwarmAgent CLAUDE.md found in workspace — run "swarmagent install-contract" to write the multi-agent contract.`,
    );
  }
  return {
    agent_id: agentId,
    session,
    command: shellCmd,
    message: messageParts.join('\n'),
  };
}

export function attachAgent(agentId: string): { ok: boolean; message: string } {
  const a = getAgent(agentId);
  if (!a) return { ok: false, message: `unknown agent ${agentId}` };
  if (!a.tmux_session) return { ok: false, message: `agent ${agentId} has no tmux session` };
  if (!sessionExists(a.tmux_session)) {
    return { ok: false, message: `tmux session ${a.tmux_session} no longer exists` };
  }
  const cmd = `tmux attach -t ${a.tmux_session}`;
  if (platform() === 'darwin') {
    // Open a new Terminal.app window already attached. The user can detach
    // (Ctrl-b d) to return control without killing the session.
    const script = `tell application "Terminal" to do script "${cmd.replace(/"/g, '\\"')}"`;
    const r = spawnSync('osascript', ['-e', script], { stdio: 'ignore' });
    if (r.status === 0) {
      return { ok: true, message: `Opened a new Terminal window attached to ${a.tmux_session}` };
    }
  }
  return {
    ok: true,
    message: `To attach, run in another terminal:  ${cmd}`,
  };
}

function stripAnsi(s: string): string {
  return s
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B[@-Z\\-_]/g, '');
}

type PromptKind = 'trust-folder' | 'bypass-permissions' | null;

/**
 * Detect Claude Code's startup safety prompts. Returns the kind of prompt
 * visible, or null if we're past them.
 */
function detectStartupPrompt(paneText: string): PromptKind {
  const cleaned = stripAnsi(paneText);
  if (/trust this folder|trust the files in this folder/i.test(cleaned)) return 'trust-folder';
  if (/Bypass Permissions mode|in Bypass Permissions/i.test(cleaned)) return 'bypass-permissions';
  return null;
}

async function confirmPrompt(session: string, kind: PromptKind): Promise<void> {
  if (kind === 'trust-folder') {
    // Default selection is "Yes, I trust this folder" — Enter accepts.
    sendKeyNames(session, 'Enter');
  } else if (kind === 'bypass-permissions') {
    // Default selection is "No, exit" — pressing Enter alone would kill the
    // session. Send the Down arrow and Enter as SEPARATE tmux calls with a
    // delay between them: if we batch them, tmux fires both keys faster
    // than Claude's TUI can re-render, so Enter applies to the unchanged
    // selection ("No, exit") and the session terminates itself.
    sendKeyNames(session, 'Down');
    await sleep(200);
    sendKeyNames(session, 'Enter');
  }
}

/**
 * After spawning, Claude Code shows up to two safety prompts:
 *   1) "Do you trust this folder?" — Enter accepts the highlighted Yes.
 *   2) "Bypass Permissions mode — Yes, I accept" — default is No/exit,
 *      so we must move down before pressing Enter.
 *
 * We poll the pane every 250ms, auto-confirm whichever prompt is visible,
 * and resolve once neither prompt is showing (or the timeout hits).
 */
export async function waitForAgentReady(
  session: string,
  opts: { timeoutMs?: number } = {},
): Promise<{ confirmed: PromptKind[] }> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const start = Date.now();
  const confirmed: PromptKind[] = [];
  let lastKindHandledAt = 0;
  while (Date.now() - start < timeoutMs) {
    if (!sessionExists(session)) return { confirmed };
    const pane = capturePane(session, 40);
    const kind = detectStartupPrompt(pane);
    if (kind) {
      // Debounce: don't hammer the same prompt repeatedly within 1s.
      if (Date.now() - lastKindHandledAt > 1000) {
        confirmPrompt(session, kind);
        confirmed.push(kind);
        lastKindHandledAt = Date.now();
      }
      await sleep(600);
      continue;
    }
    // No safety prompt visible — give Claude a beat to render the input box.
    await sleep(500);
    // Re-check once more; if still clean, we're ready.
    const second = capturePane(session, 40);
    if (!detectStartupPrompt(second)) return { confirmed };
  }
  return { confirmed };
}

/**
 * One-shot "unstick" pass over every live agent: detect either safety prompt
 * and confirm it. Safe to spam — debounced via prompt-state inspection.
 */
export function unstickAllAgents(): { confirmed: number; checked: number } {
  let confirmed = 0;
  let checked = 0;
  for (const a of listAgents()) {
    if (!a.tmux_session || a.status === 'stopped') continue;
    if (!sessionExists(a.tmux_session)) continue;
    checked++;
    const pane = capturePane(a.tmux_session, 40);
    const kind = detectStartupPrompt(pane);
    if (kind) {
      confirmPrompt(a.tmux_session, kind);
      confirmed++;
    }
  }
  return { confirmed, checked };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function killAgent(agentId: string): { ok: boolean; message: string } {
  const a = getAgent(agentId);
  if (!a) return { ok: false, message: `unknown agent ${agentId}` };
  if (a.tmux_session && sessionExists(a.tmux_session)) {
    killSession(a.tmux_session);
  }
  stopAgent(agentId);
  return { ok: true, message: `Killed agent ${agentId} (session ${a.tmux_session ?? '—'})` };
}
