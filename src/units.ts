/*
 * Server-side twin of web/assets/units.js: the ONE place metric becomes what
 * Devon reads (feet, miles, mph, ft²) in push text and server-built strings.
 * Storage and API payloads stay metric. Keep the two files in step; the
 * parity check lives in test/units.test.mjs. Bad input (null/NaN/negative)
 * gives '' — never an invented number.
 */
export const FT_PER_M = 3.28084;
export const M_PER_MI = 1609.344;
export const MPS_TO_MPH = 2.2369363;
export const SQFT_PER_SQM = 10.7639104;

const ok = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const commas = (n: number): string => n.toLocaleString('en-US');

/** "328 ft" under 1000 ft (whole feet), else "1.2 mi" (whole miles from 100). */
export function fmtDistance(m: unknown): string {
  const n = ok(m);
  if (n == null) return '';
  const ft = n * FT_PER_M;
  if (Math.round(ft) < 1000) return `${Math.round(ft)} ft`;
  const mi = Math.round((n / M_PER_MI) * 10) / 10;
  return mi >= 100 ? `${commas(Math.round(mi))} mi` : `${mi.toFixed(1)} mi`;
}

/** Feet to the nearest 10 under 0.1 mi, 1 decimal under 10 mi, then whole miles. */
export function fmtShortDistance(m: unknown): string {
  const n = ok(m);
  if (n == null) return '';
  const mi = n / M_PER_MI;
  if (mi < 0.1) return `${Math.max(10, Math.round((n * FT_PER_M) / 10) * 10)} ft`;
  if (mi < 10) return `${mi.toFixed(1)} mi`;
  return `${commas(Math.round(mi))} mi`;
}

export function fmtSpeed(mps: unknown): string {
  const n = ok(mps);
  return n == null ? '' : `${Math.round(n * MPS_TO_MPH)} mph`;
}

/** "± 12 ft"; zero is no reading. */
export function fmtAccuracy(m: unknown): string {
  const n = ok(m);
  return n == null || n === 0 ? '' : `± ${Math.max(1, Math.round(n * FT_PER_M))} ft`;
}

export function fmtArea(sqm: unknown): string {
  const n = ok(sqm);
  return n == null ? '' : `${commas(Math.round(n * SQFT_PER_SQM))} ft²`;
}
