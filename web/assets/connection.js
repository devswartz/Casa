/**
 * PHONE OFFLINE, in the one plain line the server already wrote.
 *
 * The Map has exactly two looks for a person (Devon, 2026-12-04): normal, or
 * disconnected. Disconnected is decided on the SERVER from evidence
 * (src/phone-health.ts, docs/heartbeat.md) and arrives as
 * `connection: { offline, line, since_ms }` on each /api/v1/people row. A
 * resting or parked phone is normal and never reaches here. Nothing technical
 * (probes, health, causes) is ever shown on the Map.
 */

/** The line ("Vida's phone is offline since yesterday at 3:12 PM"), or null when normal. */
export function offlineLine(p) {
  if (!p || p.paused || p.is_me) return null;
  const c = p.connection;
  return c && c.offline === true && typeof c.line === 'string' && c.line ? c.line : null;
}

/** True only on the server's evidence. */
export const isOffline = (p) => offlineLine(p) !== null;
