/*
 * The ONE place metric becomes what Devon reads (US household: feet, miles,
 * mph, ft²). API payloads and storage stay metric (radius_m, distance_m, m/s);
 * convert here, at the edge, and nowhere else. The server twin is
 * src/units.ts — keep the two in step (test/units.test.mjs checks they agree).
 *
 * Bad input (null, NaN, negative) gives '' so a bar shows nothing rather than
 * a made-up number.
 */
export const FT_PER_M = 3.28084;
export const M_PER_MI = 1609.344;
export const MPS_TO_MPH = 2.2369363;
export const SQFT_PER_SQM = 10.7639104;

const ok = (v) => (v === null || v === undefined || v === '' ? null : (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null));
const commas = (n) => n.toLocaleString('en-US');

/** "328 ft" under 1000 ft (whole feet), else "1.2 mi" (whole miles from 100). */
export function fmtDistance(m) {
  const n = ok(m);
  if (n == null) return '';
  const ft = n * FT_PER_M;
  if (Math.round(ft) < 1000) return `${Math.round(ft)} ft`;
  const mi = Math.round((n / M_PER_MI) * 10) / 10;
  return mi >= 100 ? `${commas(Math.round(mi))} mi` : `${mi.toFixed(1)} mi`;
}

/** For "how far away" lines: feet to the nearest 10 under 0.1 mi, 1 decimal under 10 mi, then whole miles. */
export function fmtShortDistance(m) {
  const n = ok(m);
  if (n == null) return '';
  const mi = n / M_PER_MI;
  if (mi < 0.1) return `${Math.max(10, Math.round((n * FT_PER_M) / 10) * 10)} ft`;
  if (mi < 10) return `${mi.toFixed(1)} mi`;
  return `${commas(Math.round(mi))} mi`;
}

/** m/s -> "34 mph". */
export function fmtSpeed(mps) {
  const n = ok(mps);
  return n == null ? '' : `${Math.round(n * MPS_TO_MPH)} mph`;
}

/** GPS accuracy: "± 12 ft". Zero is no reading, so it shows nothing. */
export function fmtAccuracy(m) {
  const n = ok(m);
  return n == null || n === 0 ? '' : `± ${Math.max(1, Math.round(n * FT_PER_M))} ft`;
}

/** m² -> "1,076 ft²". */
export function fmtArea(sqm) {
  const n = ok(sqm);
  return n == null ? '' : `${commas(Math.round(n * SQFT_PER_SQM))} ft²`;
}
