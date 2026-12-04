/*
 * Synthetic days for src/trips.ts. Coordinates are made up around a fixture
 * origin, not anybody's. Deterministic: the "noise" is a fixed sequence.
 */
export const T0 = 1_800_000_000_000;
export const LAT = 41.5, LON = -90.5;
const M_LAT = 111_194.9;
const M_LON = M_LAT * Math.cos((LAT * Math.PI) / 180);
/** A fix `east`/`north` metres from the origin at `sec` seconds. */
export const at = (sec, east, north, extra = {}) => ({
  ts: T0 + sec * 1000, lat: LAT + north / M_LAT, lon: LON + east / M_LON, accuracy: 8, speed: null, ...extra,
});
export const home = { id: 'home', name: 'Home', lat: LAT, lon: LON, radius_m: 150, icon: 'home', ha_zone: null };
export const work = { id: 'work', name: 'Work', lat: LAT, lon: LON + 20_000 / M_LON, radius_m: 150, icon: 'work', ha_zone: null };
export const PLACES = [home, work];

/* A fixed wobble, metres: GPS jitter while parked. */
const WOBBLE = [0, 14, -9, 22, -17, 6, -25, 11, 3, -12, 19, -4];

/** Parked at (e, n) from sec `from` for `mins` minutes, a fix a minute, jittering. */
export function parked(from, mins, e, n) {
  return Array.from({ length: mins }, (_, i) => at(from + i * 60, e + WOBBLE[i % 12], n + WOBBLE[(i + 5) % 12], { accuracy: 12 }));
}

/** Drive east from e0 to e1 at `mps`, a fix every `every` seconds, phone speed reported. */
export function drive(from, e0, e1, mps, every = 10, n = 0) {
  const out = [];
  const secs = Math.abs(e1 - e0) / mps;
  for (let s = every; s < secs; s += every) out.push(at(from + s, e0 + Math.sign(e1 - e0) * mps * s, n, { speed: mps }));
  return out;
}

/**
 * The commute: parked at home 30 min with jitter, a 20 km drive east at
 * 25 m/s with a 90-second red light in the middle and one teleporting bad
 * fix, then parked at work for 40 minutes.
 */
export function commute() {
  const a = parked(0, 30, 0, 0);                                    // 0 .. 29 min
  const leg1 = drive(30 * 60, 0, 10_000, 25);                        // 400 s
  const lightAt = 30 * 60 + 400;
  const light = [0, 30, 60, 90].map((s) => at(lightAt + s, 10_000 + (s % 20), 0, { speed: 0 }));
  const leg2 = drive(lightAt + 90, 10_000, 20_000, 25);              // 400 s
  const arrive = lightAt + 90 + 400;
  const b = parked(arrive, 40, 20_000, 0);
  const spike = at(30 * 60 + 205, 5_000, 40_000, { accuracy: 10 }); // 40 km north for one fix
  return { points: [...a, ...leg1, ...light, ...leg2, spike, ...b], leaveSec: 29 * 60, arriveSec: arrive };
}

/**
 * INCIDENT 2026-12-03 (docs/ops/incident-2026-12-03-trip-somewhere.md),
 * re-created with made-up geometry around the fixture origin: the real
 * timeline's distances, intervals and speeds, nobody's coordinates.
 *
 * Parked at work, a 28 m/s drive back toward a 100 m Home with a fix every
 * 11 s and phone-reported speeds; at one fix HA's device_tracker relays the
 * phone's EXACT position stamped 4 s late with no speed (the phantom
 * "105 mph"); the approach slows and the phone's first parked fix lands
 * 107 m from Home's centre (outside its radius), then it settles inside.
 */
export const home100 = { ...home, radius_m: 100 };
export function homecoming() {
  const W = 9_000; // work, metres east of Home
  const wk = { ...work, lon: LON + W / M_LON };
  const a = parked(0, 30, W, 0);
  const leave = 30 * 60;
  const run = [];
  let e = W; let t = leave;
  while (e > 400) { t += 11; e -= 28 * 11; run.push(at(t, e, 0, { speed: 28, accuracy: 2 })); }
  const k = 20; // the relayed fix: HA re-reports run[k] 4 s later
  const relay = { ...run[k], ts: run[k].ts + 4_000, speed: null };
  t = (run[run.length - 1].ts - T0) / 1000;
  const approach = [[247, 14], [163, 13], [154, 4], [107, null], [75, 8], [16, 3]].map(([m, v], i) => at(t + 11 * (i + 1), m, 0, { speed: v, accuracy: 5 }));
  const tp = t + 11 * 6;
  const settled = [7, 6, 4, 5, 3, 6, 4, 5].map((m, i) => at(tp + 200 + i * 300, m, 0, { accuracy: 10 }));
  return { points: [...a, ...run, relay, ...approach, ...settled], places: [home100, wk], edgeSec: t + 44 };
}
