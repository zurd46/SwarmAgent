export function fmtAge(ts: number): string {
  const diff = Date.now() - ts;
  const s = Math.floor(diff / 1000);
  if (s < 1) return 'now';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return `${d}d`;
}

export function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, Math.max(0, n - 1)) + '…';
}

export function statusColor(status: string): string {
  switch (status) {
    case 'idle':
      return 'green';
    case 'busy':
      return 'yellow';
    case 'stale':
      return 'red';
    case 'stopped':
      return 'gray';
    case 'pending':
      return 'cyan';
    case 'claimed':
      return 'yellow';
    case 'in_progress':
      return 'magenta';
    case 'blocked':
      return 'red';
    case 'done':
      return 'green';
    case 'failed':
      return 'red';
    case 'cancelled':
      return 'gray';
    default:
      return 'white';
  }
}
