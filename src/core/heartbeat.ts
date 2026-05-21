import { sweepStale } from './registry.js';
import { sweepExpiredLocks } from './locks.js';
import { dispatchReadyPending, redispatchStaleClaimed } from './orchestrator.js';
import { scanForRateLimits } from './rate_limit.js';
import { getConfig } from '../shared/config.js';

export interface SweeperHandle {
  stop(): void;
}

export function startSweeper(intervalMs = 5000, opts: { autoDispatch?: boolean } = {}): SweeperHandle {
  // Different sweepers care about very different time horizons:
  //   - dispatchReadyPending: responsive — every tick (5s)
  //   - sweepStale + redispatchStaleClaimed + rate-limit scan:
  //     stale threshold is 30s, so 15s detection still leaves a 30–45s window
  //   - sweepExpiredLocks: default lock TTL is 5min, 30s sweep is fine
  // Staggering avoids a write transaction + read scan every 5s when the swarm
  // is idle and nothing has actually changed.
  let tickCount = 0;
  const t = setInterval(() => {
    try {
      tickCount = (tickCount + 1) % 30;
      if (opts.autoDispatch) {
        dispatchReadyPending();
      }
      if (tickCount % 3 === 0) {
        sweepStale();
        if (opts.autoDispatch) {
          // Auto-recovery: if a task has been claimed for >30s without
          // progressing to in_progress, the initial dispatch likely landed
          // before Claude was ready. Re-send the briefing keystrokes.
          redispatchStaleClaimed(30_000);
        }
        if (getConfig().detect_rate_limits) {
          scanForRateLimits();
        }
      }
      if (tickCount % 6 === 0) {
        sweepExpiredLocks();
      }
    } catch {
      // best-effort
    }
  }, intervalMs);
  t.unref?.();
  return { stop: () => clearInterval(t) };
}
