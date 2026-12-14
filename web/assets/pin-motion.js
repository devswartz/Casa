/*
 * LIVE MOTION: how a moving person's pin glides instead of jumping.
 *
 * Design and the measurements behind it: docs/live-tracking.md. In one breath:
 * the phone takes a fix about every 11 s while driving but UPLOADS them in
 * batches about every 30 s, so the Map used to receive two or three fixes at
 * once and jump the pin 400–600 m straight to the newest. This file turns the
 * fixes into motion the way a video player turns packets into frames:
 *
 *   PLAYBACK  The pin is drawn at a "display time" `vt` that runs a little
 *             behind the newest fix (the lag), and its position is the real
 *             path interpolated at `vt`. The lag follows the measured upload
 *             period, so the pin reaches the newest fix at about the moment
 *             the next batch lands: continuous motion along the real road,
 *             at the real speed, with no guessing.
 *   RATE      `vt` never runs backwards. It runs at 1× when the lag is right,
 *             a bit faster when it has fallen behind (a backlog), a bit
 *             slower when it is getting ahead.
 *   DEAD RECKONING  If the next batch is late, `vt` passes the newest fix and
 *             the pin coasts on along the last direction of travel with a
 *             decaying speed: at most DR_TAU_MS worth of travel, never more
 *             than DR_MAX_MS of it, and not at all when the fix is coarse or
 *             the person was not moving. Then it stops and waits. It never
 *             invents a route.
 *   CORRECTION When new fixes change where the path says the pin should be,
 *             the difference becomes an offset that decays over CORRECT_MS,
 *             so the pin slides onto the true path. Nothing ever teleports,
 *             except a genuinely new place (SNAP_M away) after a long silence.
 *   STEADY    A person standing still produces a cloud of fixes metres apart.
 *             Those are collapsed onto the first one (no drifting dot), and a
 *             moving fix with poor accuracy is low-passed toward the path.
 *
 * Pure functions plus one small stateful tracker; no DOM, no Leaflet. Tests:
 * test/pin-motion.test.mjs. Render check: tools/map-render/drive-motion.mjs.
 */

export const MOTION = Object.freeze({
  /** Lag bounds and the starting guess (one fix interval). */
  LAG_MIN_MS: 2_000,
  LAG_MAX_MS: 40_000,
  LAG_DEFAULT_MS: 12_000,
  /** Slack on top of period + arrival age, so the buffer does not run dry on jitter. */
  LAG_MARGIN_MS: 1_000,
  /** Lag control: how hard a lag error bends the playback rate. */
  RATE_GAIN_MS: 8_000,
  RATE_MIN: 0.6,
  RATE_MAX: 1.8,
  /** Dead reckoning: time constant of the decaying speed, and the hard stop. */
  DR_TAU_MS: 3_000,
  DR_MAX_MS: 8_000,
  /** No dead reckoning from a fix coarser than this. */
  DR_MAX_ACC_M: 65,
  /** Correction offset time constant, and the fastest it may be paid off (m/s). */
  CORRECT_MS: 1_200,
  CORRECT_MAX_MPS: 25,
  /** While the pin is moving the correction is paid off no faster than this
      share of its own speed (so it can never carry it backwards along the
      road), but always at least CORRECT_MIN_MPS. */
  CORRECT_SHARE: 0.5,
  CORRECT_MIN_MPS: 6,
  /** Until a real arrival delay has been seen, assume this much. */
  START_AGE_MS: 3_000,
  /** Back from a hidden tab further behind than this: jump the clock (nobody was watching). */
  RESYNC_SNAP_MS: 10_000,
  /** Stationary jitter radius floor, and the speed that counts as moving. */
  JITTER_M: 10,
  MOVING_MPS: 1,
  /** Fixes coarser than this are low-passed while moving. */
  POOR_ACC_M: 25,
  /** A jump this far after a silence this long is a new place: snap, do not slide. */
  SNAP_M: 3_000,
  SNAP_GAP_MS: 180_000,
  /** How much path a tracker keeps. */
  KEEP_MS: 180_000,
  /** The upload period estimate's smoothing (0..1, weight of the newest sample). */
  PERIOD_ALPHA: 0.35,
  /** A frame gap longer than this (tab was hidden) re-syncs instead of fast-forwarding. */
  RESYNC_MS: 2_000,
  /** The most one frame may advance, however late it is. */
  FRAME_MAX_MS: 100,
});

const R = 6_371_000;
const rad = (d) => (d * Math.PI) / 180;
const finite = (n) => typeof n === 'number' && Number.isFinite(n);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Metres east/north of `o`. Equirectangular: exact enough over a few km. */
export function toXY(o, p) {
  return { x: rad(p.lon - o.lon) * R * Math.cos(rad(o.lat)), y: rad(p.lat - o.lat) * R };
}
export function fromXY(o, xy) {
  return { lat: o.lat + (xy.y / R) * (180 / Math.PI), lon: o.lon + (xy.x / (R * Math.cos(rad(o.lat)))) * (180 / Math.PI) };
}
export function distM(a, b) {
  const { x, y } = toXY(a, b);
  return Math.hypot(x, y);
}

/** A fix from the server, normalised; null when it is not one. */
export function normFix(f) {
  if (!f || !finite(f.ts) || !finite(f.lat) || !finite(f.lon)) return null;
  return {
    ts: f.ts, lat: f.lat, lon: f.lon,
    accuracy: finite(f.accuracy) && f.accuracy >= 0 ? f.accuracy : null,
    speed: finite(f.speed) && f.speed >= 0 ? f.speed : null,
    course: finite(f.course) && f.course >= 0 && f.course < 360 ? f.course : null,
  };
}

/**
 * STEADY one fix against the previous kept one (append-only, so a fix's drawn
 * position never changes once placed — a re-filter of a sliding window would
 * shift the past under the pin).
 *
 *  - Not moving (no reported speed of MOVING_MPS or more) and inside the larger
 *    of the two error radii (floor JITTER_M): it is the same spot. Drawn at the
 *    previous position, so a parked phone never drifts.
 *  - Moving with accuracy worse than POOR_ACC_M: pulled toward the previous
 *    position by a factor that shrinks as accuracy worsens (never below 0.35,
 *    so real movement always shows; the next good fix lands exactly).
 *  - Otherwise exactly where the phone said.
 */
export function steadyFix(prev, cur, o = MOTION) {
  if (!prev) return { ...cur, still: !(cur.speed !== null && cur.speed >= o.MOVING_MPS) };
  const d = distM(prev, cur);
  const r = Math.max(o.JITTER_M, prev.accuracy ?? 0, cur.accuracy ?? 0);
  const moving = cur.speed !== null ? cur.speed >= o.MOVING_MPS : d > r;
  if (!moving && d <= r) return { ...cur, lat: prev.lat, lon: prev.lon, still: true };
  if (cur.accuracy !== null && cur.accuracy > o.POOR_ACC_M) {
    const k = clamp(o.POOR_ACC_M / cur.accuracy, 0.35, 1);
    return { ...cur, lat: prev.lat + (cur.lat - prev.lat) * k, lon: prev.lon + (cur.lon - prev.lon) * k, still: false };
  }
  return { ...cur, still: false };
}

/**
 * Velocity (m/s east, north) to coast on after the newest fix, or null.
 * The newest real displacement wins (it follows the road the phone was on);
 * the phone's own speed and course are the fallback for a lone fix.
 */
export function velocityOf(fixes, o = MOTION) {
  const n = fixes.length;
  const cur = fixes[n - 1];
  if (!cur || cur.still) return null;
  if (cur.accuracy !== null && cur.accuracy > o.DR_MAX_ACC_M) return null;
  if (cur.speed !== null && cur.speed < o.MOVING_MPS) return null;
  const prev = fixes[n - 2];
  if (prev && cur.ts > prev.ts && cur.ts - prev.ts <= 60_000) {
    const { x, y } = toXY(prev, cur);
    const dt = (cur.ts - prev.ts) / 1000;
    const v = { x: x / dt, y: y / dt };
    /* The segment gives the direction; the phone's own speed, when it has one,
       gives the magnitude (the segment averages over a slowing car). */
    const m = Math.hypot(v.x, v.y);
    if (m >= o.MOVING_MPS) {
      const s = cur.speed !== null ? cur.speed : m;
      return { x: (v.x / m) * s, y: (v.y / m) * s };
    }
  }
  if (cur.speed !== null && cur.course !== null) {
    return { x: Math.sin(rad(cur.course)) * cur.speed, y: Math.cos(rad(cur.course)) * cur.speed };
  }
  return null;
}

/**
 * Metres travelled `dtMs` after the newest fix at speed `v` (m/s): the speed
 * decays with time constant DR_TAU_MS and the clock stops at DR_MAX_MS, so the
 * coast is at most v·τ however late the next fix is.
 */
export function coastM(v, dtMs, o = MOTION) {
  if (!(dtMs > 0) || !(v > 0)) return 0;
  const t = Math.min(dtMs, o.DR_MAX_MS);
  return v * (o.DR_TAU_MS / 1000) * (1 - Math.exp(-t / o.DR_TAU_MS));
}

/**
 * Where the path puts the person at fix-clock time `t`: linear along the
 * fixes, the first fix before them, and a clamped coast after the last.
 */
export function positionAt(fixes, t, o = MOTION) {
  const n = fixes.length;
  if (!n) return null;
  if (t <= fixes[0].ts) return { lat: fixes[0].lat, lon: fixes[0].lon };
  for (let i = 1; i < n; i++) {
    const b = fixes[i];
    if (t <= b.ts) {
      const a = fixes[i - 1];
      const u = b.ts > a.ts ? (t - a.ts) / (b.ts - a.ts) : 1;
      return { lat: a.lat + (b.lat - a.lat) * u, lon: a.lon + (b.lon - a.lon) * u };
    }
  }
  const last = fixes[n - 1];
  const v = velocityOf(fixes, o);
  if (!v) return { lat: last.lat, lon: last.lon };
  const s = Math.hypot(v.x, v.y);
  const m = coastM(s, t - last.ts, o);
  return fromXY(last, { x: (v.x / s) * m, y: (v.y / s) * m });
}

/**
 * Re-timing after new fixes: the time on the path, at or after `fromTs`,
 * whose point is nearest `pos`, and how far off the path `pos` is. The pin
 * was coasting past the old newest fix; rather than drag it back along an
 * offset, find where on the now-known road it already is and carry on from
 * there. Only segments from `fromTs` on are searched, so the answer is never
 * behind where the pin already was.
 */
export function projectTime(fixes, pos, fromTs) {
  let best = null;
  for (let i = 1; i < fixes.length; i++) {
    const a = fixes[i - 1], b = fixes[i];
    if (b.ts < fromTs) continue;
    const ab = toXY(a, b), ap = toXY(a, pos);
    const L2 = ab.x * ab.x + ab.y * ab.y;
    let u = L2 > 0 ? (ap.x * ab.x + ap.y * ab.y) / L2 : 0;
    const uMin = b.ts > a.ts && fromTs > a.ts ? (fromTs - a.ts) / (b.ts - a.ts) : 0;
    u = clamp(u, uMin, 1);
    const d = Math.hypot(ap.x - ab.x * u, ap.y - ab.y * u);
    if (!best || d < best.d - 1e-9) best = { t: a.ts + (b.ts - a.ts) * u, d };
  }
  return best;
}

/** The correction offset after `dtMs`: exponential, but paid off no faster than CORRECT_MAX_MPS. */
export function decayOffset(off, dtMs, o = MOTION, maxStepM = Infinity) {
  const m = Math.hypot(off.x, off.y);
  if (m < 0.05) return { x: 0, y: 0 };
  const exp = m * Math.exp(-dtMs / o.CORRECT_MS);
  const next = Math.max(exp, m - (o.CORRECT_MAX_MPS * dtMs) / 1000, m - maxStepM);
  return next < 0.05 ? { x: 0, y: 0 } : { x: (off.x / m) * next, y: (off.y / m) * next };
}

/** Playback rate for a lag error (ms; positive = behind where it should be). */
export function rateFor(errMs, o = MOTION) {
  return clamp(1 + errMs / o.RATE_GAIN_MS, o.RATE_MIN, o.RATE_MAX);
}

/**
 * One person's pin. `push()` takes the server's live fixes (any overlap with
 * what it already has is fine); `frame()` advances the display clock and
 * says where to draw. All times are epoch ms; `skew` = server − browser clock.
 */
export class MotionTrack {
  constructor(o = MOTION) {
    this.o = o;
    this.fixes = [];        // steadied, ascending, append-only
    this.vt = null;         // display time, fix clock
    this.off = { x: 0, y: 0 }; // correction offset (m) around the shown spot
    this.shown = null;      // last drawn {lat, lon}
    this.lastFrame = null;  // browser ms
    this.lastBatch = null;  // browser ms a batch with a new fix landed
    this.period = null;     // EMA of the upload period, ms
    this.age = null;        // EMA of how old the newest fix is when it lands, ms
    this.skew = 0;
    this.reduced = false;
  }

  get newest() { return this.fixes[this.fixes.length - 1] || null; }

  /**
   * Lag the playback aims for: the upload period plus how late a fix
   * typically lands (the push or poll delay) plus a little slack, bounded.
   * With that much in hand the pin reaches the newest fix just as the next
   * one arrives, so it never has to guess.
   */
  lag() {
    const o = this.o;
    return clamp((this.period ?? o.LAG_DEFAULT_MS) + (this.age ?? 0) + o.LAG_MARGIN_MS, o.LAG_MIN_MS, o.LAG_MAX_MS);
  }

  /** Whether frames still change anything (false = the loop may sleep). */
  active(now) {
    if (this.reduced || !this.newest) return false;
    if (Math.hypot(this.off.x, this.off.y) > 0.3) return true;
    if (this.vt === null) return false;
    /* Still path ahead (a parked phone's collapsed fixes) moves nothing. */
    if (this.fixes.some((f) => f.ts > this.vt && !f.still)) return true;
    return !!velocityOf(this.fixes, this.o) && this.vt < this.newest.ts + this.o.DR_MAX_MS;
  }

  /**
   * New fixes arrived. `fallback` = the row's own lat/lon/last_ms for a person
   * with no live fixes (stationary, tracker, older server): drawn exactly.
   */
  push(list, { now, skew = 0, reduced = false, fallback = null } = {}) {
    const o = this.o;
    this.skew = skew;
    this.reduced = reduced;
    let fresh = (Array.isArray(list) ? list : []).map(normFix).filter(Boolean).sort((a, b) => a.ts - b.ts);
    if (!fresh.length && fallback) {
      const f = normFix({ ts: fallback.last_ms, lat: fallback.lat, lon: fallback.lon, accuracy: fallback.accuracy, speed: 0 });
      if (f) fresh = [f];
    }
    const top = this.newest;
    const add = fresh.filter((f) => !top || f.ts > top.ts);
    if (!add.length) return false;
    const before = this.shown;

    /* A genuinely new place after a silence: snap, start over. */
    const gap = top ? add[0].ts - top.ts : Infinity;
    if (!top || !before || (gap > o.SNAP_GAP_MS && distM(before, add[add.length - 1]) > o.SNAP_M)) {
      this.fixes = [];
      for (const f of add) this.fixes.push(steadyFix(this.newest, f, o));
      /* Already moving when the Map opens: start playback one fix interval
         back along the real path rather than at the newest fix, so the pin
         is in steady state at once instead of coasting ahead on a guess
         (and being pulled back at the first corner). */
      const span = this.newest.ts - this.fixes[0].ts;
      /* A newest fix older than the lag ceiling is history, not a live drive:
         sit on it rather than replaying the arrival. */
      const old = now + skew - this.newest.ts > o.LAG_MAX_MS;
      if (old) this.fixes[this.fixes.length - 1] = { ...this.newest, still: true }; // and do not coast on it
      const moving = this.fixes.length > 1 && !this.newest.still && !reduced && !old;
      if (moving) this.period = clamp(span / (this.fixes.length - 1), o.LAG_MIN_MS, o.LAG_MAX_MS);
      this.age = Math.max(o.START_AGE_MS, clamp(now + skew - this.newest.ts, 0, o.LAG_MAX_MS));
      this.vt = moving ? Math.max(this.fixes[0].ts, this.newest.ts - this.lag()) : this.newest.ts;
      this.off = { x: 0, y: 0 };
      this.shown = positionAt(this.fixes, this.vt, o);
      this.lastBatch = now;
      return true;
    }

    /* Upload period: the time between batches that brought something new,
       but never less than the span of fix time the batch covered (a burst
       drained in one go still means "this much road per upload"). */
    if (this.lastBatch !== null) {
      const sample = Math.max(now - this.lastBatch, add[add.length - 1].ts - top.ts);
      this.period = this.period === null ? sample : this.period + o.PERIOD_ALPHA * (sample - this.period);
    } else {
      this.period = add[add.length - 1].ts - top.ts;
    }
    this.lastBatch = now;
    const age = clamp(now + skew - add[add.length - 1].ts, 0, o.LAG_MAX_MS);
    /* Rises at once, falls slowly: a late fix is the case to plan for. */
    this.age = this.age === null || age > this.age ? age : this.age + o.PERIOD_ALPHA * (age - this.age);

    for (const f of add) this.fixes.push(steadyFix(this.newest, f, o));
    const keepFrom = this.newest.ts - o.KEEP_MS;
    while (this.fixes.length > 2 && this.fixes[1].ts < keepFrom && this.fixes[1].ts < (this.vt ?? 0)) this.fixes.shift();

    if (reduced) {
      this.vt = this.newest.ts;
      this.off = { x: 0, y: 0 };
      this.shown = { lat: this.newest.lat, lon: this.newest.lon };
      return true;
    }
    /* Whatever the path now says, the pin is where it is. Coasting past the
       old newest fix, it is re-timed onto the new road (projectTime); any
       remaining sideways difference becomes an offset that decays (the
       correction). Never a jump. */
    if (this.vt > top.ts) {
      const pr = projectTime(this.fixes, before, top.ts);
      if (pr) this.vt = pr.t;
    }
    const p = positionAt(this.fixes, this.vt, o);
    const d = toXY(p, before);
    this.off = { x: d.x, y: d.y };
    return true;
  }

  /** Advance to browser time `now`; returns {lat, lon} to draw, or null. */
  frame(now) {
    const o = this.o;
    if (!this.newest) return null;
    if (this.reduced) {
      this.shown = { lat: this.newest.lat, lon: this.newest.lon };
      this.lastFrame = now;
      return this.shown;
    }
    let dt = this.lastFrame === null ? 0 : Math.max(0, now - this.lastFrame);
    this.lastFrame = now;
    const target = now + this.skew - this.lag();
    const ceiling = this.newest.ts + o.DR_MAX_MS;
    if (dt > o.RESYNC_MS) {
      /* The loop was asleep: a hidden tab, or a parked pin woken by a new
         fix. Nobody was watching a long way behind, so that jumps straight to
         where it should be; otherwise it simply carries on from here. */
      if (target - this.vt > o.RESYNC_SNAP_MS) {
        this.vt = Math.min(target, ceiling);
        this.off = { x: 0, y: 0 };
      }
      dt = 0;
    }
    /* One slow frame never moves the pin more than FRAME_MAX_MS worth. */
    dt = Math.min(dt, o.FRAME_MAX_MS);
    const rate = rateFor(target - this.vt, o);
    const was = positionAt(this.fixes, this.vt, o);
    this.vt = Math.min(this.vt + dt * rate, Math.max(this.vt, ceiling));
    const p = positionAt(this.fixes, this.vt, o);
    const step = Math.max(o.CORRECT_SHARE * distM(was, p), (o.CORRECT_MIN_MPS * dt) / 1000);
    this.off = decayOffset(this.off, dt, o, step);
    this.shown = (this.off.x || this.off.y) ? fromXY(p, this.off) : p;
    return this.shown;
  }
}

/** All the tracks for one Map, keyed by person. */
export function createMotion(o = MOTION) {
  const tracks = new Map();
  return {
    tracks,
    push(key, list, opts) {
      let t = tracks.get(key);
      if (!t) { t = new MotionTrack(o); tracks.set(key, t); }
      return t.push(list, opts);
    },
    frame(key, now) { return tracks.get(key)?.frame(now) || null; },
    shown(key) { return tracks.get(key)?.shown || null; },
    vt(key) { return tracks.get(key)?.vt ?? null; },
    active(now) { for (const t of tracks.values()) if (t.active(now)) return true; return false; },
    keep(keys) { for (const k of [...tracks.keys()]) if (!keys.has(k)) tracks.delete(k); },
  };
}
