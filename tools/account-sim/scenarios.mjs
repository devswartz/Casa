/**
 * Workloads and accounts for the simulator, calibrated from casa.db
 * (claude_ratelimits + claude_usage, 2026-11-18 .. 2026-12-04; see
 * docs/account-balancing.md "Calibration").
 *
 * Minute 0 is a Monday 00:00 UTC. The household is in America/Chicago (UTC-6
 * in December), so local hour = UTC hour - 6.
 */
import { WEEK } from './sim.mjs';

/** Household demand, wu/h, by local weekday (Mon..Sun) x 4-hour block (00-04 .. 20-24). From profile.mjs --json. */
export const PROFILE = [
  [4.6, 12.1, 12.6, 10.2, 10.2, 7.4],
  [5.5, 10.3, 17.7, 13.7, 11, 9.5],
  [8.1, 14.8, 12.2, 13.2, 10.3, 9.2],
  [3.6, 11.8, 10.9, 10.4, 7.7, 4.4],
  [6.8, 13.2, 15.1, 11.7, 5.8, 7.4],
  [9.3, 12.8, 13.6, 16.2, 12.9, 7.9],
  [4.6, 15.4, 9.9, 13.3, 6.9, 6.1],
];
export const UTC_OFFSET_MIN = -360;
export const profileAt = (t, scale = 1) => {
  const l = (((t + UTC_OFFSET_MIN) % WEEK) + WEEK) % WEEK;
  return PROFILE[Math.floor(l / 1440)][Math.floor((l % 1440) / 240)] * scale;
};

/** Calibrated accounts: 5 h capacity F and weekly W in wu, weekly reset minute (UTC) within the week. */
export const ACCOUNTS = {
  work: { F: 115, W: 1100, resetAt: 2 * 1440 + 16 * 60 },       // Wed 16:00 UTC = Wed 10:00 Chicago
  personal: { F: 90, W: 900, resetAt: 4 * 1440 + 10 * 60 },     // Fri 10:00 UTC = Fri 04:00 Chicago
  extra: { F: 115, W: 1100, resetAt: 6 * 1440 + 20 * 60 },      // hypothetical third: Sun 20:00 UTC
};

/** mulberry32: a small seeded PRNG, so every run is identical. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/**
 * Sessions whose demand follows the profile, but BURSTY the way real coding is:
 * each day gets a multiplier, each 4-hour block is either quiet (35%) or busy,
 * and busy blocks hold several concurrent workers at 4-8 wu/h each for 40-150 min.
 * Arrival times are fixed in advance, so every policy faces the same demand.
 */
export function profileSessions({ start, end, scale = 1, seed = 1, extra = [] }) {
  const R = rng(seed);
  const out = [];
  let id = 0;
  let dayMult = 1;
  for (let b = Math.floor(start / 240) * 240; b < end; b += 240) {
    if ((b + UTC_OFFSET_MIN) % 1440 === 0 || b === Math.floor(start / 240) * 240) dayMult = 0.4 + 1.2 * R();   // mean 1.0
    const busy = R() >= 0.35;
    const mult = busy ? (1.4 + 0.8 * R()) / (0.65 * 1.8 + 0.35 * 0.15) : 0.15 / (0.65 * 1.8 + 0.35 * 0.15);
    let target = profileAt(b, scale) * 4 * dayMult * mult;     // wu in this block
    while (target > 0.5) {
      const rate = 4 + 4 * R();
      const dur = 40 + 110 * R();
      const work = Math.min(target, (rate * dur) / 60);
      const s = b + Math.floor(R() * 240);
      if (s >= start && s < end) out.push({ id: `s${seed}-${id++}`, start: s, rate, work });
      target -= work;
    }
  }
  for (const e of extra) out.push(...e);
  return out;
}

/** A heavy coding session: n workers back to back for `hours`, starting at minute t0. */
export function burst({ t0, hours, n, rate = 6.5, seed = 7, tag = 'b' }) {
  const R = rng(seed);
  const out = [];
  let id = 0;
  for (let k = 0; k < n; k += 1) {
    let t = t0 + Math.floor(R() * 15);
    while (t < t0 + hours * 60) {
      const dur = 50 + 70 * R();
      out.push({ id: `${tag}${seed}-${id++}`, start: t, rate, work: (rate * dur) / 60 });
      t += Math.round(dur + 2 + 5 * R());
    }
  }
  return out;
}

/** Accounts as they stand at minute `start`, each `onPace` x its elapsed share used (or explicit u7). */
export function accountsAt(start, names, { onPace = 0.9, u7 = {} } = {}) {
  return names.map((n) => {
    const A = ACCOUNTS[n];
    let r = A.resetAt;
    while (r <= start) r += WEEK;
    const el = 1 - (r - start) / WEEK;
    return { name: n, F: A.F, W: A.W, reset7: r, used7: (u7[n] ?? Math.min(0.95, onPace * el)) * A.W };
  });
}

const DAY = 1440;
/** The scenario table. Each: accounts, sessions(seed), start, end, and the forecast the +fc policies may use. */
export const SCENARIOS = [
  {
    key: 'light', title: 'Light fortnight (0.4 x profile)',
    start: 0, end: 14 * DAY, names: ['work', 'personal'], scale: 0.4,
  },
  {
    key: 'heavy-days', title: 'Light background + two heavy days (6 workers x 6 h)',
    start: 0, end: 14 * DAY, names: ['work', 'personal'], scale: 0.35,
    extra: (seed) => [burst({ t0: 1 * DAY + 15 * 60, hours: 6, n: 6, seed }), burst({ t0: 3 * DAY + 15 * 60, hours: 6, n: 6, seed: seed + 1 }),
      burst({ t0: 8 * DAY + 15 * 60, hours: 6, n: 6, seed: seed + 2 }), burst({ t0: 10 * DAY + 15 * 60, hours: 6, n: 6, seed: seed + 3 })],
  },
  {
    key: 'mixed', title: 'Mixed weeks at the measured profile (1.0 x)',
    start: 0, end: 14 * DAY, names: ['work', 'personal'], scale: 1.0,
  },
  {
    key: 'recent', title: 'Last week\'s level (1.35 x profile: overload)',
    start: 0, end: 14 * DAY, names: ['work', 'personal'], scale: 1.35,
  },
  {
    key: 'work-behind', title: 'Work starts far ahead of pace (u7 66%, 30% of week gone) - the live state of Dec 4',
    start: 4 * DAY + 18 * 60, end: 18 * DAY + 18 * 60, names: ['work', 'personal'], scale: 1.0,
    u7: { work: 0.66, personal: 0.09 }, burn5: { work: 1.0 },
  },
  {
    key: 'three', title: 'Three accounts (third resets Sun), 1.6 x profile',
    start: 0, end: 14 * DAY, names: ['work', 'personal', 'extra'], scale: 1.6,
  },
];

export function build(sc, seed) {
  const accounts = accountsAt(sc.start, sc.names, { u7: sc.u7 ?? {} });
  if (sc.burn5) for (const a of accounts) if (sc.burn5[a.name] != null) { a.used5 = sc.burn5[a.name] * a.F; a.win5End = sc.start + 88; }
  // the live state's 5 h window is spent: the router must not count it as room
  for (const a of accounts) if (a.used5 != null) a.used7 = Math.max(a.used7, a.used5);
  const sessions = profileSessions({ start: sc.start, end: sc.end, scale: sc.scale, seed, extra: sc.extra ? [sc.extra(seed).flat()] : [] });
  const forecast = (t) => profileAt(t, sc.scale);
  return { accounts, sessions, forecast };
}
