import { sweepStale } from './registry.js';
import { sweepExpiredLocks } from './locks.js';
import { dispatchReadyPending, redispatchStaleClaimed } from './orchestrator.js';
import { scanForRateLimits } from './rate_limit.js';
import { getConfig } from '../shared/config.js';

export interface SweeperHandle {
  stop(): void;
}

export function startSweeper(intervalMs = 5000, opts: { autoDispatch?: boolean } = {}): SweeperHandle {
  let tickCount = 0;
  const t = setInterval(() => {
    try {
      sweepStale();
      sweepExpiredLocks();
      if (opts.autoDispatch) {
        dispatchReadyPending();
        // Auto-recovery: if a task has been claimed for >30s without
        // progressing to in_progress, the initial dispatch likely landed
        // before Claude was ready. Re-send the briefing keystrokes.
        redispatchStaleClaimed(30_000);
      }
      // Rate-limit scan: every 3rd tick (~15s) so we don't hammer tmux
      // capture-pane for every sweep. Cheap, but no need to do it constantly.
      tickCount = (tickCount + 1) % 3;
      if (tickCount === 0 && getConfig().detect_rate_limits) {
        scanForRateLimits();
      }
    } catch {
      // best-effort
    }
  }, intervalMs);
  t.unref?.();
  return { stop: () => clearInterval(t) };
}
