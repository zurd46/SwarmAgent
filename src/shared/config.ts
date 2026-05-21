import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { swarmagentDir, workspaceRoot } from './paths.js';

// Config can include knobs the operator might prefer to keep private. The DB
// next door is 0600, so match it here for consistency rather than relying on
// the user's umask.
function writeConfigFile(path: string, body: string): void {
  writeFileSync(path, body);
  try {
    chmodSync(path, 0o600);
  } catch {
    // best-effort
  }
}

export interface SwarmAgentConfig {
  /** Maximum number of agents that may be in 'busy' state at the same time. */
  max_concurrent_agents: number;
  /** Milliseconds to wait between launching new agents in one dispatch. */
  stagger_spawn_ms: number;
  /** Default planner target: try to keep decomposed plans within this many tasks. */
  default_plan_size: number;
  /** Default for the Compose modal "max new agents to spawn" field. */
  default_max_new_agents: number;
  /** Track file snapshots on lock-acquire so we can compute diffs on release. */
  capture_diffs: boolean;
  /** Auto-confirm Claude Code startup safety prompts (trust-folder / bypass). */
  auto_confirm_prompts: boolean;
}

export const DEFAULT_CONFIG: SwarmAgentConfig = {
  max_concurrent_agents: 3,
  stagger_spawn_ms: 1500,
  default_plan_size: 4,
  default_max_new_agents: 3,
  capture_diffs: true,
  auto_confirm_prompts: true,
};

function configPath(workspace = workspaceRoot()): string {
  return join(swarmagentDir(workspace), 'config.json');
}

let cached: { workspace: string; config: SwarmAgentConfig } | null = null;

export function getConfig(workspace = workspaceRoot()): SwarmAgentConfig {
  if (cached && cached.workspace === workspace) return cached.config;
  const path = configPath(workspace);
  let loaded: Partial<SwarmAgentConfig> = {};
  if (existsSync(path)) {
    try {
      loaded = JSON.parse(readFileSync(path, 'utf8')) as Partial<SwarmAgentConfig>;
    } catch {
      loaded = {};
    }
  }
  const merged: SwarmAgentConfig = { ...DEFAULT_CONFIG, ...loaded };
  cached = { workspace, config: merged };
  return merged;
}

export function writeDefaultConfig(workspace = workspaceRoot()): { wrote: boolean; path: string } {
  const dir = swarmagentDir(workspace);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = configPath(workspace);
  if (existsSync(path)) return { wrote: false, path };
  writeConfigFile(path, JSON.stringify(DEFAULT_CONFIG, null, 2));
  cached = null;
  return { wrote: true, path };
}

export function setConfig(partial: Partial<SwarmAgentConfig>, workspace = workspaceRoot()): SwarmAgentConfig {
  const current = getConfig(workspace);
  const next: SwarmAgentConfig = { ...current, ...partial };
  writeConfigFile(configPath(workspace), JSON.stringify(next, null, 2));
  cached = { workspace, config: next };
  return next;
}
