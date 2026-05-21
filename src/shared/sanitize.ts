// Shared input-sanitization helpers for fields that cross the IPC boundary
// between agents. Two threats we mitigate:
//   1) "terminal-XSS": one agent stores ANSI escape sequences or other control
//      bytes in a message/knowledge entry, and another agent reads it back
//      through `coord msg inbox` / `coord knowledge search`. The bytes hit the
//      reader's terminal verbatim and can hide content, move the cursor, set
//      window titles, or seed a prompt-injection. Strip them at the boundary.
//   2) Unbounded payloads: the SQLite DB and the FTS index are shared. A buggy
//      or hostile agent could otherwise write multi-MB blobs into messages /
//      knowledge / activity and exhaust disk.

// Hard byte caps. Generous enough for legitimate use, small enough that the
// shared DB can't be filled by a single misbehaving agent in one call.
export const LIMITS = {
  messageContent: 8_192,
  knowledgeTitle: 200,
  knowledgeContent: 32_768,
  knowledgeTagItem: 40,
  knowledgeTagCount: 20,
  taskTitle: 200,
  taskDescription: 8_192,
  taskResult: 4_096,
  taskTagItem: 40,
  taskTagCount: 20,
  activityMessage: 1_024,
  searchQueryTokens: 16,
} as const;

// Matches the bulk of ANSI / VT100 escape sequences (CSI, OSC, single-shift
// SS2/SS3, plus the standalone ESC byte). We intentionally match conservatively;
// some valid text containing an isolated 0x1B will lose that byte, which is the
// right trade-off here because nothing inside SwarmAgent legitimately needs to
// store raw escapes.
const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_]|.)/g;

// All C0/C1 control bytes except \t, \n, \r — these would otherwise corrupt
// terminal rendering or be interpreted as control sequences by readers.
// eslint-disable-next-line no-control-regex
const CONTROL_BYTES_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;

/**
 * Strip ANSI escape sequences and stray control bytes (keeping \t \n \r),
 * normalise line endings, and replace lone NULs with the unicode replacement
 * character. Input that is not a string is coerced via `String(...)`.
 */
export function sanitizeText(input: unknown): string {
  if (input == null) return '';
  const s = typeof input === 'string' ? input : String(input);
  return s
    .replace(ANSI_ESCAPE_RE, '')
    .replace(CONTROL_BYTES_RE, '')
    .replace(/\r\n?/g, '\n');
}

/** Truncate to `max` characters (not bytes) and append an ellipsis if cut. */
export function cap(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '…';
}

/** Sanitize and cap in one step. The common case for cross-agent text fields. */
export function sanitizeAndCap(input: unknown, max: number): string {
  return cap(sanitizeText(input), max);
}

/**
 * Validate an agent or task id. Ids are produced by `src/shared/ids.ts` using
 * a known alphabet, so the surface for legitimate values is small. We accept
 * a permissive superset (a-zA-Z0-9 plus `-_`) up to 64 chars so external tools
 * or test fixtures can mint ids too, but reject anything that could later be
 * mis-rendered or used as a shell argument. Returns null when the candidate
 * is unusable.
 */
export function sanitizeId(input: unknown, maxLen = 64): string | null {
  if (input == null) return null;
  const s = String(input).trim();
  if (s.length === 0 || s.length > maxLen) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  return s;
}

/** Normalize a comma-separated tag list: sanitize each, drop empties, cap. */
export function sanitizeTagList(
  input: readonly unknown[] | undefined,
  itemMax: number,
  countMax: number,
): string[] {
  if (!input) return [];
  const out: string[] = [];
  for (const raw of input) {
    const t = sanitizeText(raw).trim();
    if (!t) continue;
    // Tags must not contain commas — they're stored joined by ',' in SQLite.
    const cleaned = t.replace(/,/g, '').slice(0, itemMax);
    if (!cleaned) continue;
    out.push(cleaned);
    if (out.length >= countMax) break;
  }
  return out;
}
