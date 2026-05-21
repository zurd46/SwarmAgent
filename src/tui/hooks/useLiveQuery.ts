import { useEffect, useState } from 'react';

/**
 * Lightweight polling subscription for SQLite reads. SQLite has no built-in
 * change-notification, so we re-run the query on a tight interval. better-sqlite3
 * is synchronous and fast enough that polling at 500ms is essentially free.
 */
export function useLiveQuery<T>(query: () => T, intervalMs = 500): T {
  const [data, setData] = useState<T>(() => query());
  useEffect(() => {
    let cancelled = false;
    const tick = () => {
      if (cancelled) return;
      try {
        const next = query();
        setData(next);
      } catch {
        // ignore transient DB errors during writes
      }
    };
    tick();
    const t = setInterval(tick, intervalMs);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs]);
  return data;
}
