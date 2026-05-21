import { sweepStale } from './registry.js';
import { sweepExpiredLocks } from './locks.js';
import { dispatchReadyPending, redispatchStaleClaimed } from './orchestrator.js';

export interface SweeperHandle {
  stop(): void;
}

export function startSweeper(intervalMs = 5000, opts: { autoDispatch?: boolean } = {}): SweeperHandle {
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
    } catch {
      // best-effort
    }
  }, intervalMs);
  t.unref?.();
  return { stop: () => clearInterval(t) };
}
