#!/usr/bin/env node
import React from 'react';
import { render } from 'ink';
import { Command } from 'commander';
import { writeFileSync, existsSync, readFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { App } from './App.js';
import { startSweeper } from '../core/heartbeat.js';
import { getDb } from '../shared/db.js';
import { workspaceRoot, templatesDir, swarmagentDir } from '../shared/paths.js';
import { writeDefaultConfig } from '../shared/config.js';

// Force a tight umask before any file/dir is touched: 0o077 means new files
// land 0600 and new dirs 0700, even when the underlying writer (better-sqlite3
// native open(2), JSON state dumps, etc.) doesn't pass an explicit mode.
process.umask(0o077);

const program = new Command();
program
  .name('swarmagent')
  .description('TUI orchestrator for multiple coordinated Claude Code instances')
  .version('0.1.0');

program
  .command('install-contract')
  .description('Write the SwarmAgent CLAUDE.md contract to the current workspace')
  .option('--force', 'overwrite an existing CLAUDE.md')
  .action((opts) => {
    const src = resolve(templatesDir(), 'CLAUDE.md');
    if (!existsSync(src)) {
      console.error(`template not found at ${src}`);
      process.exit(1);
    }
    const dest = join(workspaceRoot(), 'CLAUDE.md');
    if (existsSync(dest) && !opts.force) {
      const existing = readFileSync(dest, 'utf8');
      if (existing.includes('SwarmAgent contract')) {
        console.log(`CLAUDE.md already contains the SwarmAgent contract — nothing to do.`);
        return;
      }
      const merged = `${existing.trim()}\n\n${readFileSync(src, 'utf8')}`;
      writeFileSync(dest, merged);
      console.log(`Appended SwarmAgent contract to existing CLAUDE.md`);
      return;
    }
    writeFileSync(dest, readFileSync(src, 'utf8'));
    console.log(`Wrote SwarmAgent contract to ${dest}`);
  });

function ensureClaudeSettings(): { wrote: boolean; path: string } {
  const dir = join(workspaceRoot(), '.claude');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const settingsPath = join(dir, 'settings.local.json');
  let current: { permissions?: Record<string, unknown> } = {};
  if (existsSync(settingsPath)) {
    try {
      current = JSON.parse(readFileSync(settingsPath, 'utf8'));
    } catch {
      current = {};
    }
  }
  const before = JSON.stringify(current);
  current.permissions = (current.permissions as Record<string, unknown>) ?? {};
  // Pre-approve every tool an autonomous agent needs so Claude Code starts
  // without showing the "Bypass Permissions" warning prompt. We intentionally
  // include the coord CLI patterns first so coordination always works even
  // if the user later trims the rest.
  const existingAllow = Array.isArray((current.permissions as { allow?: unknown }).allow)
    ? ((current.permissions as { allow: string[] }).allow as string[])
    : [];
  const needAllow = [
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
  ];
  const allow = Array.from(new Set([...existingAllow, ...needAllow]));
  (current.permissions as { allow: string[] }).allow = allow;
  // Bypass permission prompts entirely (still enforced via the allow list above).
  if (!(current.permissions as { defaultMode?: string }).defaultMode) {
    (current.permissions as { defaultMode: string }).defaultMode = 'bypassPermissions';
  }
  const after = JSON.stringify(current, null, 2);
  if (after !== before) {
    writeFileSync(settingsPath, after);
    try {
      chmodSync(settingsPath, 0o600);
    } catch {
      // best-effort
    }
    return { wrote: true, path: settingsPath };
  }
  return { wrote: false, path: settingsPath };
}

program
  .command('init')
  .description('Initialize .swarmagent/ in the current workspace and install the contract')
  .action(() => {
    const dir = swarmagentDir();
    const agentsDir = join(dir, 'agents');
    if (!existsSync(agentsDir)) mkdirSync(agentsDir, { recursive: true });
    getDb(); // creates db + runs migrations
    const dest = join(workspaceRoot(), 'CLAUDE.md');
    if (!existsSync(dest)) {
      writeFileSync(dest, readFileSync(resolve(templatesDir(), 'CLAUDE.md'), 'utf8'));
      console.log(`Wrote CLAUDE.md`);
    } else {
      const existing = readFileSync(dest, 'utf8');
      if (!existing.includes('SwarmAgent contract')) {
        writeFileSync(dest, `${existing.trim()}\n\n${readFileSync(resolve(templatesDir(), 'CLAUDE.md'), 'utf8')}`);
        console.log(`Appended SwarmAgent contract to CLAUDE.md`);
      }
    }
    const claude = ensureClaudeSettings();
    if (claude.wrote) console.log(`Wrote ${claude.path} (pre-approved tools + bypassPermissions)`);
    const cfg = writeDefaultConfig();
    if (cfg.wrote) console.log(`Wrote ${cfg.path} (max_concurrent_agents, stagger, plan size, …)`);
    const gitignoreUpdated = ensureGitignore();
    if (gitignoreUpdated.wrote) console.log(`Updated .gitignore (.swarmagent/ + .claude/settings.local.json)`);
    console.log(`Initialized SwarmAgent in ${workspaceRoot()}`);
  });

function ensureGitignore(): { wrote: boolean } {
  const path = join(workspaceRoot(), '.gitignore');
  const needed = ['.swarmagent/', '.claude/settings.local.json'];
  let body = existsSync(path) ? readFileSync(path, 'utf8') : '';
  let changed = false;
  for (const entry of needed) {
    const re = new RegExp(`^${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm');
    if (!re.test(body)) {
      if (body && !body.endsWith('\n')) body += '\n';
      body += `${entry}\n`;
      changed = true;
    }
  }
  if (changed) writeFileSync(path, body);
  return { wrote: changed };
}

program
  .command('tui', { isDefault: true })
  .description('Launch the orchestrator TUI (default)')
  .action(() => {
    // Ensure DB exists and sweeper runs while the TUI is open.
    getDb();
    const sweeper = startSweeper(5000, { autoDispatch: true });
    const inst = render(<App />);
    inst.waitUntilExit().then(() => {
      sweeper.stop();
      process.exit(0);
    });
  });

program.parseAsync(process.argv).catch((e) => {
  console.error((e as Error).message ?? e);
  process.exit(1);
});
