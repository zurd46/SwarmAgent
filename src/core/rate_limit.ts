import { capturePane } from './tmux.js';
import { listAgents, logActivity, setStatus } from './registry.js';

// Patterns Claude Code surfaces when the API rejects a request. We match
// conservatively against the visible pane text — false positives are cheap
// (one extra warning in the activity feed); false negatives let the user
// silently burn through their quota.
const RATE_LIMIT_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\b429\b/, reason: 'HTTP 429 returned by Anthropic' },
  { pattern: /rate[- ]?limit(?:ed)?/i, reason: 'rate-limit notice in pane' },
  { pattern: /usage limit reached/i, reason: 'subscription usage limit reached' },
  { pattern: /too many requests/i, reason: 'too-many-requests error' },
  { pattern: /quota (?:exceeded|exhausted)/i, reason: 'quota exhausted' },
  { pattern: /your messages? (?:will|are) reset/i, reason: 'cooldown notice' },
  { pattern: /retrying after/i, reason: 'retry-backoff notice' },
];

// Per-agent debounce so a single rate-limit notice in a pane (which lingers
// for many capture passes) doesn't spam the activity feed.
const lastReportAt = new Map<string, number>();
const COOLDOWN_MS = 60_000;

export interface RateLimitDetection {
  agent_id: string;
  agent_name: string;
  reason: string;
  excerpt: string;
}

/**
 * Run one detection pass across every live agent. Returns the list of agents
 * that appear rate-limited THIS PASS (debounced). For each, an activity event
 * is logged so it surfaces in the TUI's activity feed and the [4] view.
 */
export function scanForRateLimits(): RateLimitDetection[] {
  const hits: RateLimitDetection[] = [];
  const ts = Date.now();
  for (const a of listAgents()) {
    if (!a.tmux_session || a.status === 'stopped') continue;
    const lastTs = lastReportAt.get(a.id) ?? 0;
    if (ts - lastTs < COOLDOWN_MS) continue;
    let pane: string;
    try {
      pane = capturePane(a.tmux_session, 30);
    } catch {
      continue;
    }
    for (const { pattern, reason } of RATE_LIMIT_PATTERNS) {
      const match = pane.match(pattern);
      if (!match) continue;
      // Surrounding context for the excerpt — useful in the activity feed.
      const idx = match.index ?? 0;
      const excerpt = pane.slice(Math.max(0, idx - 40), Math.min(pane.length, idx + 120))
        .replace(/\s+/g, ' ')
        .trim();
      lastReportAt.set(a.id, ts);
      logActivity(a.id, a.current_task_id ?? null, 'rate-limit', `${reason} — "${excerpt.slice(0, 200)}"`);
      // Soft-mark the agent so the operator sees it but the row isn't lost.
      // We leave 'busy' alone — the agent might recover. Status 'stale' would
      // re-trigger our auto-redispatch, which is exactly the wrong thing here.
      hits.push({ agent_id: a.id, agent_name: a.name, reason, excerpt });
      break;
    }
  }
  return hits;
}
