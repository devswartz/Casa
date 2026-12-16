/**
 * The runner's capacity forecast (runner/src/accounts.mjs AccountBook.forecast,
 * on the accounts summary as `forecast`), checked, and the one push it earns.
 * The runner already rate-limits `forecast.alert` (a new id at most once per
 * 12 h while the warning holds); casa pushes once per NEW id and remembers the
 * last id it saw per runner (ClaudeStore.note), so a restart never re-fires.
 */
export interface Forecast {
  warn: boolean; why: 'allowance' | 'rate' | null; text: string | null;
  alert: { id: string; at: number; text: string } | null;
  runs_out_at: number | null; relief: { name: string; at: number } | null;
  remaining: number | null; rate_per_day: number | null;
}

const num = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);

/** A runner's `forecast`, checked; null when absent or malformed (never a guess). */
export function forecastOf(x: any): Forecast | null {
  if (!x || typeof x !== 'object') return null;
  const a = x.alert;
  const alert = a && typeof a === 'object' && typeof a.id === 'string' && a.id ? { id: a.id.slice(0, 80), at: num(a.at) ?? 0, text: String(a.text ?? '').slice(0, 400) } : null;
  const r = x.relief;
  return {
    warn: x.warn === true, why: x.why === 'allowance' || x.why === 'rate' ? x.why : null, text: typeof x.text === 'string' ? x.text.slice(0, 400) : null, alert,
    runs_out_at: num(x.runs_out_at),
    relief: r && typeof r === 'object' && typeof r.name === 'string' ? { name: r.name.slice(0, 40), at: num(r.at) ?? 0 } : null,
    remaining: num(x.remaining), rate_per_day: num(x.rate_per_day),
  };
}

/** "~3 days" / "~10 hours" / "now" for the time until `at`. */
export function untilWords(at: number | null, now: number): string {
  if (at == null || at <= now) return 'now';
  const h = (at - now) / 3_600_000;
  if (h < 36) return `in ~${Math.max(1, Math.round(h))} ${Math.round(h) <= 1 ? 'hour' : 'hours'}`;
  const d = Math.round(h / 24);
  return `in ~${d} days`;
}

/** The push body: plain, short. */
export function forecastPush(f: Forecast, now: number): { title: string; body: string } {
  const acct = f.relief?.name ? ` (${f.relief.name} resets after)` : '';
  return {
    title: 'Claude usage forecast',
    body: `At this rate we run short ${untilWords(f.runs_out_at, now)}${acct}. Slow down or expect limits.`,
  };
}
