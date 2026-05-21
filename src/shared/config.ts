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

/**
 * Absolute hard cap on max_concurrent_agents — refuses to spawn more no matter
 * what the config says. Above this number, three things break in practice:
 *   1) Quota / rate limits on every realistic Claude plan are blown immediately
 *   2) Each Claude Code instance holds ~150–250 MB resident; >50 = OOM risk
 *   3) tmux capture-pane polling for the live-stream view becomes the
 *      dominant CPU cost in the orchestrator
 *
 * The operator can override by editing this constant in source if they truly
 * have the API budget + hardware — but for a config-file mistake the cap
 * stops the foot-gun.
 */
export const ABSOLUTE_HARD_CAP = 50;

/**
 * Plan presets that drive sensible defaults for concurrency and planner size.
 * All numbers come from Anthropic's published message/usage caps (5h windows)
 * plus the observation that each Claude Code instance does ~1 message per ~10s
 * of active work, so a single agent on Pro burns its share of the cap in
 * roughly an hour of continuous use.
 */
export type PlanName = 'pro' | 'max5x' | 'max20x' | 'api' | 'custom';

export interface PlanLimits {
  /** Sensible default for max_concurrent_agents when this plan is selected. */
  recommended_concurrent: number;
  /** Soft ceiling — warn loudly above this, but still allow. */
  soft_ceiling: number;
  /** Default planner target (tasks-per-decompose) for this plan. */
  recommended_plan_size: number;
  /** One-line human description shown in the TUI header / warnings. */
  description: string;
}

export const PLAN_LIMITS: Record<PlanName, PlanLimits> = {
  pro: {
    recommended_concurrent: 2,
    soft_ceiling: 3,
    recommended_plan_size: 3,
    description: 'Claude Pro · ~45 msg / 5h — 2–3 agents max',
  },
  max5x: {
    recommended_concurrent: 5,
    soft_ceiling: 8,
    recommended_plan_size: 5,
    description: 'Claude Max 5× · ~225 msg / 5h — 5–8 agents realistic',
  },
  max20x: {
    recommended_concurrent: 10,
    soft_ceiling: 15,
    recommended_plan_size: 6,
    description: 'Claude Max 20× · ~900 msg / 5h — 10–15 agents realistic',
  },
  api: {
    recommended_concurrent: 15,
    soft_ceiling: 30,
    recommended_plan_size: 8,
    description: 'Anthropic API key — limited by your tier + budget, not the subscription cap',
  },
  custom: {
    recommended_concurrent: 3,
    soft_ceiling: 10,
    recommended_plan_size: 4,
    description: 'Custom — using explicit numbers, no plan-aware safeguards',
  },
};

export interface SwarmAgentConfig {
  /**
   * Which Claude plan you're on. SwarmAgent uses this to:
   *   - pick a sensible default for max_concurrent_agents
   *   - warn loudly when you set a number above what your plan can sustain
   *   - shape the planner's target task count
   *
   * Set this once in .swarmagent/config.json; values below pull defaults from
   * PLAN_LIMITS. If you explicitly set max_concurrent_agents the plan only
   * controls warnings, not enforcement.
   */
  plan: PlanName;
  /**
   * Maximum number of agents that may be in 'busy' state at the same time.
   * Hard-clamped to ABSOLUTE_HARD_CAP and warned above PLAN_LIMITS[plan].soft_ceiling.
   */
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
  /**
   * Scan tmux panes periodically for rate-limit error strings from Claude
   * (e.g. "rate limit", "429", "Usage limit reached"). When detected, mark
   * that agent in the activity feed so the operator sees it instead of a
   * silently-stuck session.
   */
  detect_rate_limits: boolean;
}

export const DEFAULT_CONFIG: SwarmAgentConfig = {
  plan: 'max5x',
  max_concurrent_agents: PLAN_LIMITS.max5x.recommended_concurrent,
  stagger_spawn_ms: 1500,
  default_plan_size: PLAN_LIMITS.max5x.recommended_plan_size,
  default_max_new_agents: PLAN_LIMITS.max5x.recommended_concurrent,
  capture_diffs: true,
  auto_confirm_prompts: true,
  detect_rate_limits: true,
};

function configPath(workspace = workspaceRoot()): string {
  return join(swarmagentDir(workspace), 'config.json');
}

let cached: { workspace: string; config: SwarmAgentConfig } | null = null;

/**
 * Clamp a raw config to its hard caps + report what was changed. Called on
 * every load so a user editing config.json by hand can't accidentally set
 * max_concurrent_agents = 1000 and OOM their laptop.
 */
function clampConfig(c: SwarmAgentConfig): { config: SwarmAgentConfig; warnings: string[] } {
  const warnings: string[] = [];
  // Normalize plan: fall back to "custom" if someone wrote a bogus value.
  let plan: PlanName = c.plan;
  if (!Object.prototype.hasOwnProperty.call(PLAN_LIMITS, plan as string)) {
    warnings.push(
      `plan "${String(c.plan)}" is unknown; falling back to "custom". Valid: ${Object.keys(PLAN_LIMITS).join(', ')}`,
    );
    plan = 'custom';
  }
  const limits = PLAN_LIMITS[plan];

  let max = Number(c.max_concurrent_agents);
  if (!Number.isFinite(max) || max < 1) {
    warnings.push(`max_concurrent_agents was ${c.max_concurrent_agents}; clamped to ${limits.recommended_concurrent} (plan default)`);
    max = limits.recommended_concurrent;
  } else if (max > ABSOLUTE_HARD_CAP) {
    warnings.push(
      `max_concurrent_agents=${max} exceeds the absolute hard cap of ${ABSOLUTE_HARD_CAP}; clamped. ` +
        `Beyond that, RAM / rate limits / lock contention make the swarm unusable.`,
    );
    max = ABSOLUTE_HARD_CAP;
  } else if (max > limits.soft_ceiling) {
    warnings.push(
      `max_concurrent_agents=${max} exceeds the soft ceiling of ${limits.soft_ceiling} for plan "${plan}" (${limits.description}). ` +
        `Allowed — but expect rate-limit hits.`,
    );
  }
  const next: SwarmAgentConfig = {
    ...c,
    plan,
    max_concurrent_agents: Math.floor(max),
    stagger_spawn_ms: Math.max(0, Math.min(60_000, Math.floor(Number(c.stagger_spawn_ms)))),
    default_plan_size: Math.max(1, Math.min(20, Math.floor(Number(c.default_plan_size)))),
    default_max_new_agents: Math.max(0, Math.min(ABSOLUTE_HARD_CAP, Math.floor(Number(c.default_max_new_agents)))),
  };
  return { config: next, warnings };
}

let lastWarnings: string[] = [];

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
  const clamped = clampConfig(merged);
  cached = { workspace, config: clamped.config };
  lastWarnings = clamped.warnings;
  return clamped.config;
}

/** Returns any clamp warnings produced during the most recent getConfig() call. */
export function getConfigWarnings(): string[] {
  return lastWarnings;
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
  const clamped = clampConfig(next);
  writeConfigFile(configPath(workspace), JSON.stringify(clamped.config, null, 2));
  cached = { workspace, config: clamped.config };
  lastWarnings = clamped.warnings;
  return clamped.config;
}

/**
 * Parse a string value into the correct type for the named config key, so a
 * CLI surface (`swarmagent config set <key> <value>`) can stay typo-resistant.
 */
export function parseConfigValue<K extends keyof SwarmAgentConfig>(
  key: K,
  raw: string,
): SwarmAgentConfig[K] {
  const defaultValue = DEFAULT_CONFIG[key];
  if (typeof defaultValue === 'boolean') {
    const v = raw.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(v)) return true as SwarmAgentConfig[K];
    if (['false', '0', 'no', 'off'].includes(v)) return false as SwarmAgentConfig[K];
    throw new Error(`${key} expects a boolean (true/false), got "${raw}"`);
  }
  if (typeof defaultValue === 'number') {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`${key} expects a number, got "${raw}"`);
    return n as SwarmAgentConfig[K];
  }
  return raw as SwarmAgentConfig[K];
}
