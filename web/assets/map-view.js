/*
 * Map — where everyone is, and where they have been.
 *
 * The front half of casa's Life360 replacement, and the one view in casa that
 * is not a panel page: the map IS the page, and everything else floats on it.
 * Everything this tab does lives in this one file — the markup, the
 * arithmetic, the Leaflet instance, the dock, the places sheet. app.js keeps
 * only a route, a tab and a state hook, because several sessions edit that
 * file and the smallest possible footprint there is worth a long file here.
 *
 * THE TAB IS CALLED Map AND THE API IS CALLED `people`. That is deliberate,
 * not half a rename. The resource is people and a map is one view of them;
 * `/api/v1/map/:key/timeline` would be nonsense. More to the point, the tab
 * is rendered only when the session carries the `people` SURFACE and a 404
 * HIDES it — and `config/policy.yaml` is gitignored config that lives on the
 * box, so a surface rename out of step with a deploy would not error, the tab
 * would silently vanish. So the surface, the routes, the audit strings, the
 * tables and this file's `people-` CSS prefix all keep the old word; the tab
 * label, the route, the view id, the layout class and this file's name are
 * the UI, and they say Map. See docs/design/map/plan.md §1.
 *
 * What it draws arrives shaped from /api/v1/people, /api/v1/places and
 * /api/v1/people/:key/timeline — see docs/design/people.md and
 * docs/design/map/proposal.md. This file knows no entity ids and no HA
 * service names of its own, it never reads a Home Assistant zone, and it
 * never asks the browser for a geolocation: the point of the feature is that
 * the HOUSE knows where you are. The only outbound request a visitor's
 * browser makes is a map tile, through casa's own proxy.
 *
 * It never says "live", and nothing pulses to suggest a feed. Positions
 * refresh on a 20-second poll and the honest claim is made by the ages
 * themselves — which is why an age is on every row and under every pin,
 * always, and why they must keep counting even when the payload does not
 * change.
 *
 * Times are 12-hour, explicitly (`hour12: true`) — a 24-hour browser locale
 * does not get to make this the one page in the house that reads 17:04.
 */
import { attachBase, attachLabels, warmAround, whenSettled } from './map-tiles.js?v=132';
import { svg } from './icons.js?v=132';
import { createMotion } from './pin-motion.js?v=132';
import { createSelection, mapPeople, needsNudge, swipeOutcome } from './map-select.js?v=132';
/* Places are their own vocabulary — a kind key, not a glyph name. See
   places.js for why the two are kept apart, and why Gym draws `exercise`
   rather than a dumbbell that collapses to a slash at picker size. This
   module must never map a kind to a glyph itself. */
import { PLACE_KINDS, placeGlyph } from './places.js?v=132';
import { badgeGlyph, burst, cheersDue, funCardHtml, loadSeen, moodBadgeHtml, moodOf, saveSeen, statusBubbleHtml, statusChipHtml, toastText } from './fun-view.js?v=132';
import { esc, statsHtml } from './parts.js?v=132';
import { offlineLine, isOffline } from './connection.js?v=132';
import { createMessages } from './map-messages.js?v=132';
import { createFind, collarSince } from './pet-find.js?v=132';
import { createLiveShare } from './on-my-way.js?v=132';
import { fmtShortDistance, fmtSpeed } from './units.js?v=132';
/* The line itself: loose readings dropped, split at silences, thinned and
   curved. Pure arithmetic, kept in its own module so it is testable alone. */
import { GAP_MS, goodFixes, routeLine } from './route-line.js?v=132';
import { fanOffsets, glyphHtml, glyphKind, lookSheetHtml, photoFailed, photoRowHtml, previewHtml, ringHue, shortAgo } from './map-look.js?v=132';

/* One hue per person, so the dot on the map and the row in the dock are
   plainly the same object. Red and amber are left out on purpose: in this app
   they mean "something is wrong", not "this is somebody". */
const HUES = ['200 85%', '322 60%', '150 52%', '268 70%', '186 70%', '42 92%'];
export const peopleHue = (i) => HUES[i % HUES.length];
/** A member's hue: their chosen ring colour, else the one their position gives. */
export const hueOf = (p, i) => ringHue(p, peopleHue(i));

/*
 * FIVE NUMBERS, AND THEY MEAN FIVE DIFFERENT THINGS.
 *
 * Named together because the next person to tune one needs to see the other
 * four first. Three of them are thresholds about silence and they are NOT
 * interchangeable; none of the five is ever printed on screen.
 *
 *   stale_sec            45 min, SERVER. Is this reading fresh? It arrives in
 *                        the payload and the browser invents no second
 *                        threshold of its own — `isRecent` reads the server's
 *                        verdict and nothing else.
 *   the visit fuse        2 h,   SERVER. Has casa stopped claiming a position
 *                        at all? Past it the store writes a hole, with no
 *                        coordinates, and that hole is what stops a silence
 *                        being read as travel.
 *   SILENT_MS            24 h,   BROWSER. Has this phone stopped working? A
 *                        render threshold for the fault bar only. Below a day,
 *                        silence is a phone sitting still, which is the normal
 *                        condition of this household — a bar that fired on it
 *                        would be on screen most of the day and would have
 *                        stopped saying anything.
 *   COARSE_MS             2 min,  BROWSER. Is this drawn segment a trace or a
 *                        guess? Roughly a mile at driving speed, which is the
 *                        scale at which a straight line between two fixes
 *                        stops resembling a road.
 *   PLACE_RADIUS_M      150 m,   BOTH. The size of every place, and the
 *                        distance a journey has to clear. One number rather
 *                        than two, because travel means ending up further
 *                        from where you started than a place is wide.
 */
export const SILENT_MS = 24 * 60 * 60 * 1000;
export const COARSE_MS = GAP_MS;     // defined, and argued for, in route-line.js
export const PLACE_RADIUS_M = 150;

/* ---------------------------------------------------------------- clocks */

const D = (ms) => new Date(Number(ms));

/**
 * A number, or nothing.
 *
 * `Number(null)` is 0, which is a perfectly finite coordinate in the Gulf of
 * Guinea and a perfectly plausible battery reading. Every optional field from
 * the API comes through here first: an absent battery must show NO battery,
 * not 0%, and an absent fix must draw no marker at all rather than one off
 * the coast of Africa.
 */
const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** 8:12 AM. Twelve-hour whatever the browser's locale would prefer. */
export const peopleClock = (ms) => (num(ms) == null ? ''
  : D(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true }));

/** A span of time, said the way a person would say it. */
export function peopleDur(ms) {
  if (num(ms) == null) return '';
  const s = Math.round(Number(ms) / 1000);
  if (s < 60) return 'under a minute';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), rm = m % 60;
  if (h < 24) return rm ? `${h}h ${rm}m` : `${h}h`;
  const d = Math.floor(h / 24), rh = h % 24;
  return rh ? `${d}d ${rh}h` : `${d}d`;
}

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const peopleToday = () => ymd(new Date());

/** Midnight local, from a YYYY-MM-DD. */
export function peopleDayStart(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1).getTime();
}

export function peopleDayWord(iso) {
  const diff = Math.round((peopleDayStart(peopleToday()) - peopleDayStart(iso)) / 86_400_000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return D(peopleDayStart(iso)).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

/**
 * HOW OLD A POSITION IS, in the words a person would use.
 *
 * ONE form, used on the row and under the pin both, so the same fact can
 * never appear in two spellings. "now" under 90 seconds, then minutes, then
 * hours, then days. Never two units, never a unit letter on its own.
 *
 * This replaced a pair of functions that wrote sentences — "No data since
 * 10:04 PM", "Last seen 1.5 mi SE of home, 8h 4m ago". The facts they carried
 * are still on screen; they are now a place or a distance in one field and a
 * number in the next, rather than a paragraph in both.
 */
export function ago(ms) {
  if (!Number.isFinite(ms)) return '';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return 'now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? 'Yesterday' : `${d} days ago`;
}

/**
 * THE ONE RULE FOR AN AGE ON SCREEN (Devon, 2026-12-04): somebody who is simply
 * stationary must look completely normal. A held person (parked at a saved
 * place, or resting at an unsaved stop with the departure geofence armed) is
 * quiet ON PURPOSE, so "6h ago" beside them reads as stale data when it is not.
 * An age is shown only for a person who is NOT held. The disconnected look has
 * its own plain line (connection.js) and never goes through this. A held
 * person whose hold fuse ran out is `stale` and is no longer held here.
 */
export const isHeld = (p) => !!p && !p.paused && !p.stale && (p.held === true || !!p.held_by);
export const showAge = (p) => !!p && !p.paused && num(p.last_ms) != null && !isHeld(p);
/** The age text for `p` at `now`, or '' when none should be shown. */
export const ageOf = (p, now) => (showAge(p) ? ago(now - Number(p.last_ms)) : '');

/** "4:12 PM" today, "yesterday", "Friday" this week, "Nov 14" before that. */
export function whenWord(ms, now = Date.now()) {
  const days = Math.round((peopleDayStart(ymd(D(now))) - peopleDayStart(ymd(D(ms)))) / 86_400_000);
  if (days <= 0) return peopleClock(ms);
  if (days === 1) return 'yesterday';
  if (days < 7) return D(ms).toLocaleDateString([], { weekday: 'long' });
  return D(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/* ------------------------------------------------------------- distances */

/** Miles and feet, because this is the household with the °F thermostat. */
export const peopleDist = fmtShortDistance;

function haversineM(aLat, aLon, bLat, bLon) {
  const r = Math.PI / 180;
  const dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r;
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(s)));
}

/* ---------------------------------------------------------------- speeds */
/*
 * "Never act on bad data; the fault must be visible." Every function here
 * returns null rather than a number it cannot stand behind, and the page then
 * shows nothing for that figure. The server half (liveSpeed in src/people.ts)
 * follows the same limits for a person's speed right now.
 */

export const MAX_PLAUSIBLE_MPS = 112;   // ~250 mph: a bad fix or a bad speed field, not a car
export const SPEED_FRESH_MS = 150_000;  // a live speed older than this may be a person who has since stopped
export const SPEED_MIN_DT_MS = 4_000;   // closer in time than this says nothing about speed
export const SPEED_MAX_DT_MS = 120_000; // further apart than this is a guess
export const DRIVING_MPH = 10;          // below this nothing is shown as "speed"
const MPS_TO_MPH = 2.2369363;
const COVERAGE_MIN = 0.8;               // share of a trip's time that must be measured for an average

/** Whole mph, as a person says it. */
export const peopleMph = (mps) => (num(mps) == null ? '' : fmtSpeed(mps));

const accOf = (f) => { const a = num(f.accuracy); return a != null && a > 0 ? a : 0; };

/** Speed between two fixes in m/s, or null when the pair cannot support one. */
export function pairSpeedMps(a, b) {
  const dt = Number(b.ts) - Number(a.ts);
  if (!(dt >= SPEED_MIN_DT_MS && dt <= SPEED_MAX_DT_MS)) return null;
  const m = haversineM(a.lat, a.lon, b.lat, b.lon);
  if (m <= accOf(a) + accOf(b)) return null;          // inside the error radii: jitter, not travel
  const v = m / (dt / 1000);
  return v <= MAX_PLAUSIBLE_MPS ? v : null;
}

/** The phone's own reading, or null (absent, negative = invalid, implausible). */
export function reportedSpeed(f) {
  const v = num(f && f.speed);
  return v == null || v < 0 || v > MAX_PLAUSIBLE_MPS ? null : v;
}

/** Remove a fix that is off on its own: both legs long, and the way round it much shorter. */
export function dropSpikes(pts) {
  if (pts.length < 3) return pts;
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = out[out.length - 1], b = pts[i], c = pts[i + 1];
    const ab = haversineM(a.lat, a.lon, b.lat, b.lon), bc = haversineM(b.lat, b.lon, c.lat, c.lon);
    const ac = haversineM(a.lat, a.lon, c.lat, c.lon);
    const spike = ab > 100 && bc > 100 && ab + bc > 2 * ac + 100;
    if (!spike) out.push(b);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

/**
 * A person's speed RIGHT NOW in mph-worthy m/s, or null: only at driving
 * speed, only from a recent reading, and only if the server vouched for one.
 */
export function liveSpeedMps(p, now = Date.now()) {
  const v = num(p && p.speed_mps);
  if (v == null || v < 0 || v > MAX_PLAUSIBLE_MPS) return null;
  const last = num(p.last_ms);
  if (last == null || p.stale || now - last > SPEED_FRESH_MS) return null;
  return v * MPS_TO_MPH >= DRIVING_MPH ? v : null;
}

/**
 * AVERAGE AND TOP SPEED OF ONE TRIP, from the fixes it is drawn through.
 *
 * Returns `{ avg, top }` in m/s, each possibly null, or null when neither
 * stands up. Average is distance over time across the measured stretches,
 * and it needs at least 80% of the trip's time measured: a route that is
 * mostly dashes has no average worth printing. Top prefers the phone's own
 * reading and falls back to the fastest trustworthy pair. A thinned track
 * (`truncated`) keeps only the phone's readings, because a thinned pair
 * spans more road than its two points show.
 */
export function tripSpeeds(pts, opts = {}) {
  const fixes = dropSpikes((pts || []).filter((q) => q && num(q.lat) != null && num(q.lon) != null
    && num(q.ts) != null).slice().sort((a, b) => a.ts - b.ts));
  if (fixes.length < 2) return null;
  const span = fixes[fixes.length - 1].ts - fixes[0].ts;
  let dist = 0, time = 0, top = null, segs = 0;
  for (let i = 1; i < fixes.length; i++) {
    const dt = fixes[i].ts - fixes[i - 1].ts;
    if (dt < SPEED_MIN_DT_MS || dt > SPEED_MAX_DT_MS) continue;
    const m = haversineM(fixes[i - 1].lat, fixes[i - 1].lon, fixes[i].lat, fixes[i].lon);
    if (m / (dt / 1000) > MAX_PLAUSIBLE_MPS) continue;
    dist += m; time += dt; segs++;
    const v = pairSpeedMps(fixes[i - 1], fixes[i]);
    if (v != null && (top == null || v > top)) top = v;
  }
  const reported = fixes.map(reportedSpeed).filter((v) => v != null);
  const repTop = reported.length ? Math.max(...reported) : null;
  if (repTop != null) top = repTop; else if (opts.truncated) top = null;
  const avg = !opts.truncated && segs >= 2 && span > 0 && time / span >= COVERAGE_MIN ? dist / (time / 1000) : null;
  return avg == null && top == null ? null : { avg, top };
}

/** "avg 34 mph · top 61 mph", or '' when the data cannot say. */
export function speedFacts(sp) {
  if (!sp) return '';
  return [sp.avg != null ? `avg ${peopleMph(sp.avg)}` : '', sp.top != null ? `top ${peopleMph(sp.top)}` : '']
    .filter(Boolean).join(' · ');
}

/* ------------------------------------------- how far apart the household is */

/**
 * "Vida is 4.2 mi away", from what the viewer is allowed to see.
 *
 * Works on the people the server already filtered for this viewer
 * (`visible_to`): somebody the viewer may not see is not in the list, so no
 * line is drawn at all — a "no recent location" line would confirm they exist.
 * Exactly two people (not trackers) make a pair. The straight-line distance is
 * only drawn when BOTH positions are recent; otherwise the line says whose is
 * missing, never a distance computed from an old position.
 *
 * Returns `{ text, sub, ok }` or null when there is no pair to talk about.
 */
export function apartLine(people, now = Date.now()) {
  const two = (people || []).filter((p) => !isPet(p));
  if (two.length !== 2) return null;
  const me = two.find((p) => p.is_me) || null;
  const other = me ? two.find((p) => p !== me) : null;
  /* A pause is a choice, not a missing location: say that, and no distance
     (it would be measured from where they were when they paused). */
  const paused = two.filter((p) => p.paused);
  if (paused.length) {
    const who = paused.map((p) => (p.is_me ? 'You' : firstName(p)));
    return { ok: false, text: `${who.join(' and ')} paused sharing`, sub: pausedLine(paused[0], now) };
  }
  const old = two.filter((p) => !(isRecent(p) && hasFix(p)));
  if (old.length) {
    const names = old.map(firstName);
    const who = names.length === 2 ? `${names[0]} or ${names[1]}` : names[0];
    const heard = old.map((p) => (num(p.last_ms) == null ? '' : `${firstName(p)} ${ago(now - Number(p.last_ms))}`))
      .filter(Boolean).join(' · ');
    return { ok: false, text: `No recent location for ${who}`, sub: heard };
  }
  const [a, b] = two;
  const m = haversineM(Number(a.lat), Number(a.lon), Number(b.lat), Number(b.lon));
  const age = Math.max(...two.filter(showAge).map((p) => now - Number(p.last_ms)));
  const dist = peopleDist(m);
  const text = other ? `${firstName(other)} is ${dist} away` : `${firstName(a)} and ${firstName(b)} are ${dist} apart`;
  return { ok: true, text, sub: Number.isFinite(age) ? `straight line · ${ago(age) === 'now' ? 'just now' : ago(age)}` : 'straight line' };
}

/** The line as markup. */
export function apartHtml(people, now = Date.now()) {
  const l = apartLine(people, now);
  if (!l) return '';
  return `<p class="map-apart${l.ok ? '' : ' none'}" data-map-apart="1"><b>${esc(l.text)}</b>`
    + `${l.sub ? `<s>${esc(l.sub)}</s>` : ''}</p>`;
}

/* ------------------------------------------------------- stays & journeys */
/*
 * A day is an alternating sequence of stays and journeys on one rail, and a
 * journey is a ROW WITH A DURATION rather than the blank space between two
 * stays. None of it is stored: the server answers each timeline row with a
 * `kind`, derived on read from the row plus the day's own track, and
 * everything below is the drawing.
 */

/** The fixes that fall inside one timeline row. */
export function fixesIn(track, v, now = Date.now()) {
  const to = v.left_ms == null ? now : Number(v.left_ms);
  return (track || []).filter((t) => t && num(t.lat) != null && num(t.lon) != null
    && t.ts >= Number(v.arrived_ms) && t.ts <= to);
}

/**
 * WHAT A TIMELINE ROW IS.
 *
 * The server decides this and sends it, so the first branch is the one that
 * normally runs: `kind` is authoritative and the browser does not get a
 * second opinion. The derivation below it is the floor under a payload that
 * carries no `kind` — a captured fixture, or an older server — and it is
 * written to the SAME rule as `visitKind()` in src/people.ts, in the same
 * order, for the same reasons:
 *
 *  1. A GAP IS NEVER A JOURNEY, and that is structural rather than a
 *     threshold: the store writes a hole with no coordinates, deliberately,
 *     because a hole has no position. Treating silence as travel is the bug
 *     that once merged ten days of real history into one open away row 238
 *     hours long, about somebody who slept at home every one of those nights.
 *  2. A named place is a stay. Nothing about a place is ever a trip.
 *  3. An away row is promoted ONLY on the strength of fixes that moved — at
 *     least two of them, more than one place radius apart end to end. An
 *     interval on its own promotes nothing. If anyone "simplifies" this into
 *     "an away row is a trip", the 238-hour bug is back in a new costume.
 */
export function kindOf(v, pts) {
  if (v.kind === 'stay' || v.kind === 'journey' || v.kind === 'gap') return v.kind;
  if (v.gap) return 'gap';
  if (v.place_id != null) return 'stay';
  /* No position on the row at all. Not a hole — only the store says that —
     but certainly not evidence of travel either. */
  if (num(v.lat) == null || num(v.lon) == null) return 'stay';
  if (pts.length < 2) return 'stay';
  const a = pts[0], b = pts[pts.length - 1];
  return haversineM(a.lat, a.lon, b.lat, b.lon) > PLACE_RADIUS_M ? 'journey' : 'stay';
}

/** How far the drawn fixes actually run. Straight lines, so it reads low. */
export function runMetres(pts) {
  let m = 0;
  for (let i = 1; i < pts.length; i++) {
    m += haversineM(pts[i - 1].lat, pts[i - 1].lon, pts[i].lat, pts[i].lon);
  }
  return m;
}

/** Is any drawn segment of this route a guess rather than a trace? */
export const isRough = (pts) => pts.some((q, i) => i > 0 && q.ts - pts[i - 1].ts > COARSE_MS);

/**
 * A route, split into runs of the same confidence.
 *
 * Returns `[{ rough, line: [[lat,lon], …] }]`. Consecutive segments of the
 * same kind become ONE polyline, so a 500-fix day costs a handful of paths
 * instead of 499 of them.
 *
 * Solid where two consecutive fixes are close together in time, dashed where
 * they are not. The dash is not decoration and not a legend entry: a dashed
 * segment is a straight line between two places the phone actually was, with
 * no evidence at all about anything in between. casa does not snap to roads
 * and does not interpolate — absence of data is not data.
 *
 * Thinning upstream can only REMOVE points, which can only make a segment
 * look longer in time, so a thinned dense route is drawn more cautiously than
 * it deserves and never less. That is the safe direction, and it is why no
 * extra field from the server is needed to decide any of this.
 */
export function routeRuns(pts) {
  const runs = [];
  for (let i = 1; i < pts.length; i++) {
    const rough = pts[i].ts - pts[i - 1].ts > COARSE_MS;
    const last = runs[runs.length - 1];
    if (last && last.rough === rough) last.line.push([pts[i].lat, pts[i].lon]);
    else runs.push({ rough, line: [[pts[i - 1].lat, pts[i - 1].lon], [pts[i].lat, pts[i].lon]] });
  }
  return runs;
}

/**
 * The day's rows, each with what it is and — for a journey — where it ended.
 *
 * The destination comes from the NEXT row in the same ordered list, which is
 * why this is a pass over the timeline rather than a property of a row. A
 * journey that ends in a hole, or one that is still going, has no destination
 * and says so by not naming one.
 */
export function tripRows(visits, track, now = Date.now(), opts = {}) {
  const out = (visits || []).map((v) => {
    const pts = fixesIn(track, v, now);
    const kind = kindOf(v, pts);
    return {
      v, pts, kind,
      metres: kind === 'journey' ? runMetres(pts) : 0,
      speed: kind === 'journey' ? tripSpeeds(pts, opts) : null,
      /* Judged on the readings the line is actually drawn through, so the
         word under a trip and the dashes on the map can never disagree. */
      rough: kind === 'journey' ? isRough(goodFixes(pts)) : false,
      key: kind === 'journey' ? tripKey(v) : null,
      from: null,
      to: null,
    };
  });
  /* Named places only, on both ends. An unnamed stay is "Away", which is not
     somewhere you can travel from, and a hole is nowhere at all. */
  const named = (r) => (r && r.kind === 'stay' && r.v.place_id && r.v.place_name ? r.v.place_name : null);
  for (let i = 0; i < out.length; i++) {
    if (out[i].kind !== 'journey') continue;
    out[i].from = named(out[i - 1]);
    out[i].to = named(out[i + 1]);
  }
  return out;
}

/**
 * WHICH TRIP IS SELECTED, by something that does not move.
 *
 * It used to be the row's index in the day. On today's page the list grows
 * while you look at it (a new stay arrives on the next refresh, or the open
 * row is cut in two when the phone goes quiet) and every index after the
 * change shifts by one: the highlight jumped to a different trip, or onto a
 * stay, with nothing tapped. A trip's departure time does not change when a
 * row is added after it.
 */
export const tripKey = (v) => (num(v && v.arrived_ms) == null ? null : Number(v.arrived_ms));

/** "Home → Work", "From Home", "To Work", or nothing to name. */
export function tripTitle(r) {
  if (r.from && r.to) return r.from === r.to ? `Around ${r.to}` : `${r.from} → ${r.to}`;
  if (r.to) return `To ${r.to}`;
  if (r.from) return `From ${r.from}`;
  return 'On the move';
}

/**
 * The day's trips in order, and where the selected one sits among them.
 *
 * `{ list, at, prev, next }`: `at` is -1 when the key names no trip on this
 * day — a trip that has since been rewritten, or a key from another day —
 * and the caller treats that as no selection rather than guessing a
 * neighbour.
 */
export function tripNav(rows, key) {
  const list = (rows || []).filter((r) => r.kind === 'journey');
  const at = key == null ? -1 : list.findIndex((r) => r.key === Number(key));
  return {
    list, at,
    prev: at > 0 ? list[at - 1] : null,
    next: at >= 0 && at < list.length - 1 ? list[at + 1] : null,
  };
}

/* ---------------------------------------------------------------- people */

const titled = (s) => String(s || '').replace(/[_-]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const firstName = (p) => String(p.name || p.key || '').split(/\s+/)[0];
const hasFix = (p) => num(p.lat) != null && num(p.lon) != null;

/**
 * RECENT, OR NOT. The whole freshness vocabulary of this tab.
 *
 * The server already decides this — `stale` is its verdict against its own
 * fuse — so there is no second threshold invented in the browser. An earlier
 * revision had five states here (fresh / held / stale / gap / asking) and a
 * key to read them by; a person either has a recent location or they do not,
 * and that is the only distinction worth putting on a map. How old it is, is
 * said in words beside it.
 */
/**
 * WHY A PERSON'S PIN IS GREY, in one plain line (2026-12-07: Devon's phone
 * went silent for 34 h and the map only greyed him out, with an age). A
 * person (never a collar, which has its own words) who is not paused, has a
 * position, is not recent, and is not already carrying the server's own
 * offline line: "Phone hasn’t reported since Sat 9:05 AM". '' otherwise.
 */
export function staleLine(p, now = Date.now()) {
  if (!p || isPet(p) || p.paused || num(p.last_ms) == null || isRecent(p) || offlineLine(p)) return '';
  return `Phone hasn’t reported since ${collarSince(Number(p.last_ms), now)}`;
}

export const isRecent = (p) => num(p.last_ms) != null && !p.stale && !p.paused && !isOffline(p);

/**
 * PAUSED SHARING, in the words the household sees: "Paused until 3:40 PM",
 * "Paused until tomorrow 7:00 AM", or just "Paused" (until they resume).
 *
 * The pin stays where they were when they paused, hollow, and says Paused
 * instead of an age: an age would keep growing and read as a broken phone.
 */
export function pausedLine(p, now = Date.now()) {
  const until = num(p?.paused?.until_ms);
  if (!p?.paused) return '';
  if (until == null) return 'Paused';
  const same = ymd(D(until)) === ymd(D(now));
  return `Paused until ${same ? '' : 'tomorrow '}${peopleClock(until)}`;
}

/**
 * WHERE SOMEONE IS, in as few words as the truth allows.
 *
 * A saved place gives its name. Outside one it is the AREA ("Near Oshkosh,
 * WI", `p.area`), which the server names from its own built-in town list
 * (src/area-names.ts), else a distance from home. There is no geocoder
 * service in this app and household coordinates never leave the building. The compass bearing went with the
 * prose: "NNW" is a word off a compass, not a word off a kitchen table.
 *
 * It DOES NOT CHANGE when a position goes old, and that is the point: the age
 * beside it is what says the position is old. Two facts, one each, neither
 * hedged.
 */
/** When a person held at an UNSAVED stop (armed departure geofence) began resting there, else null. */
/** The server-named area of an unsaved position ("Near Oshkosh, WI"), or ''. Never for a paused person or at a saved place. */
export const areaLabel = (p) => (!p || p.paused || p.place_name || !p.area || p.area.band === 'none' ? '' : String(p.area.label || ''));

/**
 * "Still there at 9:40 AM" for a person held at a place whose phone has
 * vouched for it since the last fix (server `confirmed_ms`: a keep-up
 * check-in answered while the place's exit geofence stood; src/phone-health.ts
 * KEEP_UP_MS). Neutral, never a warning. '' for anyone not held, not recent,
 * paused, a pet, or with nothing newer than the fix.
 */
export function stillThere(p, now = Date.now()) {
  if (!p || isPet(p) || p.paused || !isHeld(p) || !isRecent(p)) return '';
  const c = num(p.confirmed_ms);
  if (c == null || (num(p.last_ms) != null && c <= Number(p.last_ms))) return '';
  return `Still there at ${whenWord(c, now)}`;
}

/** "spot from 4:14 PM" for a held person whose last fix is over 2 min old, else ''. */
export const SPOT_OLD_MS = 120_000;
export function spotAge(p, now = Date.now()) {
  if (!p || isPet(p) || !isHeld(p) || !isRecent(p)) return '';
  const l = num(p.last_ms);
  return l == null || now - Number(l) <= SPOT_OLD_MS ? '' : `spot from ${whenWord(Number(l), now)}`;
}

export const restSince = (p) => (p.held && p.held_by === 'departure' && !p.paused ? num(p.rest_since_ms) : null);

export function whereLine(p) {
  if (p.paused) return pausedLine(p);
  if (isPet(p) && !isRecent(p) && num(p.last_ms) != null) return 'Not reporting';
  if (p.place_name) return p.place_name;
  const area = areaLabel(p);
  if (area) return area;
  if (num(p.distance_m) != null) return `${peopleDist(p.distance_m)} from home`;
  return 'No location yet';
}

/**
 * A thing with a tracker on it rather than a person.
 *
 * From the server's `kind`, which is derived from the absence of an
 * `ha_person` entry. Never sniffed from the name, the battery entity's suffix
 * or the source string — all three are guesses that break the day somebody
 * adds a second tracker.
 */
export const isPet = (p) => p.kind === 'tracker';

/**
 * Can this member's phone be asked to report?
 *
 * Config, answered by the API as a boolean. A collar has no phone, so it gets
 * no button — and no sentence about the absent button either.
 */
export const canAsk = (p) => !isPet(p) && !!p.locate && !p.paused;

/* ================================================= live location, this phone
 *
 * Turning on live location for the phone you are holding. The whole flow is
 * three parties and the page is the only one that can talk to both others:
 * the server is the only thing that may issue the phone's pass, the native
 * shell is the only thing that can keep one, and neither can reach the other.
 * So the page asks the server, hands the answer down, and then ASKS THE SHELL
 * WHAT IT ACTUALLY HAS rather than assuming the hand-down worked.
 *
 * Only ever offered on your own card, and only inside the app: a browser has
 * nowhere to keep a pass, so there the control is absent rather than present
 * and broken. `shellStatus()` returning null IS that condition.
 *
 * The contract both ends of this implement is ios/COLLECTOR.md §3.
 */

/** A hex APNs token or nothing. A malformed one is a 400, so it is dropped. */
const apnsOrEmpty = (t) => (/^[0-9a-fA-F]{64,200}$/.test(String(t ?? '')) ? String(t) : '');

/**
 * The places the shell watches, in the shape the bridge takes.
 *
 * `radius_m` is the server's field name and `radius` is the bridge's; the
 * rename happens here, once, rather than on both sides of it. A place with no
 * usable centre is dropped rather than sent as nulls for the shell to refuse.
 */
export function collectorPlaces(places) {
  return (places || [])
    .map((p) => ({ id: p.id, lat: num(p.lat), lon: num(p.lon), radius: num(p.radius_m) ?? PLACE_RADIUS_M }))
    .filter((p) => p.id && p.lat != null && p.lon != null);
}

/**
 * Which permission step to ask for next, or null when there is nothing to ask.
 *
 * ONE AT A TIME, never both in the same breath: iOS gives exactly one chance
 * at each dialog, and a second one fired off the back of the first is a
 * "Don't Allow". `always` is only reachable from `whenInUse`, which is the
 * order iOS enforces anyway.
 */
export function collectorStepFor(authorization) {
  if (authorization === 'notDetermined') return 'whenInUse';
  if (authorization === 'whenInUse') return 'always';
  return null;
}

/**
 * Turn it on. Returns the state the card should show, and nothing else.
 *
 * Every outcome is a named state rather than a thrown error, because the one
 * thing this must never do is leave a control that looks armed and is not.
 *
 *   unavailable  not the app — there is nowhere to keep a pass. No request is
 *                made at all; the control is not drawn in this state.
 *   off          the house has not switched live location on for this member.
 *                The shell is stood down, which is destructive and deliberate:
 *                "no new pass" is not the same as "stopped", and stopped is
 *                what off means.
 *   on           the shell holds one and may run.
 *   permission   the shell holds one but iOS has not been asked yet.
 *   failed       anything else, said plainly and never dressed up.
 */
export async function enrolCollector(io) {
  const { bridge, apiJson, shellStatus, origin, places = [], deviceToken, deviceName, reconnect = false } = io;
  if (!bridge) return { state: 'unavailable' };

  const before = await shellStatus();
  // No answer from the shell is not the app either — and must not be read as
  // "holds none", which would ask the server to issue one with nowhere to put
  // it.
  if (!before) return { state: 'unavailable' };

  let r;
  try {
    r = await apiJson('/api/v1/devices', {
      method: 'POST',
      body: JSON.stringify({
        token: apnsOrEmpty(deviceToken),
        name: deviceName || 'iPhone',
        want_collector: true,
        /* Reconnect (the "Not sending" card's button) asks for a fresh pass
           even though the app holds one: the server mints, revoking the old
           one, and the app stores the new one and re-arms. One tap, the
           owner's own, never automatic (registerDevice explains why). */
        has_credential: before.has_credential === true && !reconnect,
      }),
    });
  } catch {
    return { state: 'failed' };
  }

  const enabled = r?.collector_enabled === true;
  const down = { type: 'collector', enabled, origin };
  /* Omitted, not null, when the server issued nothing: the shell reads an
     absent key as "nothing new, keep what you have". Sending null would be a
     second spelling of that which it has never been taught. */
  if (r?.collector?.credential) down.credential = r.collector.credential;
  if (enabled) down.places = collectorPlaces(places);
  try { bridge.postMessage(down); } catch { return { state: 'failed' }; }

  if (!enabled) return { state: 'off' };

  /* THE OUTCOME, NOT THE MECHANISM. The hand-down is a one-way message with
     no reply, so the only honest way to know it landed is to ask the shell
     again. A page that reported success off its own postMessage would say
     "on" for a phone holding nothing. */
  const after = await shellStatus();
  if (!after?.has_credential) return { state: 'failed' };
  const step = collectorStepFor(after.authorization);
  if (step) {
    try { bridge.postMessage({ type: 'collectorPermission', step }); } catch { /* the line below still tells the truth */ }
    return { state: 'permission' };
  }
  return { state: 'on' };
}

/**
 * THE OFF SWITCH THE SERVER CAN REACH ON ITS OWN.
 *
 * `enrolCollector` above hands `enabled` down only when somebody taps. But
 * the roster can be switched back to Home-Assistant-sourced positions while
 * nobody is tapping anything — and when it is, the server revokes the
 * credential the phone is holding. Until this existed, the page learned that
 * on every launch (`registerDevice` in app.js reads `collector_enabled` off
 * the same response) and threw it away, so a revoked phone went on holding a
 * dead credential, with Always still granted, until its owner happened to
 * open the Map tab and tap. The server believed it had switched the collector
 * off; the device had not been told. A gap between those two is a defect in
 * its own right, whatever else it leads to.
 *
 * ONLY A LITERAL `false` STANDS ANYTHING DOWN. An older server that does not
 * send the key, a response that failed to parse, a missing field — none of
 * those mean "revoked", and reading them that way would wipe a working
 * collector and its undelivered queue. That is the same direction
 * `POST /api/v1/devices` takes with `has_credential` (src/routes.ts), for the
 * same reason: guess, and guess the way that cannot silently destroy.
 *
 * Returns whether it actually said anything, so a caller can be tested on the
 * outcome rather than on having called it.
 */
export function standDownIfRevoked(io) {
  const { bridge, collectorEnabled, origin } = io || {};
  if (!bridge) return false;                 // a browser: there is nothing to tell
  if (collectorEnabled !== false) return false;
  try {
    bridge.postMessage({ type: 'collector', enabled: false, origin });
  } catch {
    return false;
  }
  return true;
}

/**
 * "NOT SENDING: <why>", in plain words, or null when nothing is wrong
 * (2026-12-07: Devon's card said "Live location is on." for two days while
 * his phone sent Casa nothing at all). Pure: the app's own status (`shell`,
 * from CollectorController.status()) and the server's row for you (`me`).
 * Only facts the app or the server actually reported; an older app that
 * does not send a key is never accused on its account.
 */
export const COLLECTOR_STUCK_MS = 60 * 60 * 1000;
export function collectorProblem(shell, me, now = Date.now()) {
  if (!shell || shell.has_credential !== true) return null;
  const a = shell.authorization;
  if (a === 'denied' || a === 'restricted') return 'Location access is off for CasaHub. Turn it on in Settings, set to Always.';
  if (a === 'whenInUse') return 'Location is set to While Using. Set CasaHub to Always in Settings.';
  if (a === 'always' && shell.monitoring === false) return 'Tracking has stopped on this phone.';
  const err = typeof shell.last_error === 'string' ? shell.last_error : '';
  if (err === 'unauthorized' || /^(refused|rejected)/.test(err)) return 'Casa didn’t accept the last upload.';
  const queued = Number(shell.queued) || 0;
  const up = num(shell.last_upload_ts);
  if (queued > 0 && up != null && now - up * 1000 > COLLECTOR_STUCK_MS) {
    return `${queued} ${queued === 1 ? 'location is' : 'locations are'} waiting to upload since ${collarSince(up * 1000, now)}.`;
  }
  /* The server's side: the app thinks it is fine, but nothing has arrived. */
  if (me && me.is_me && me.stale === true && !me.paused && num(me.last_ms) != null) {
    return `Casa hasn’t heard from this phone since ${collarSince(Number(me.last_ms), now)}.`;
  }
  return null;
}

/**
 * The one line and at most one button this gets on your own card.
 *
 * No explanation and no mechanism — the owner's rule for anything a guest or
 * a household member reads. Nothing is drawn at all until the shell has
 * answered, so a browser shows no trace of a thing it cannot do.
 */
export function collectorActsHtml(p, st) {
  const c = st.collector || {};
  if (!p || p.is_me !== true || !c.shell) return '';
  if (c.busy) return '<button class="map-pill asking" disabled type="button">Turning on…</button>';
  /* Holding a pass but not sending: say why, and offer the one tap that
     re-pairs (a fresh pass, re-armed). Wins over "on". */
  const why = c.state === 'on' || c.state === 'permission' ? collectorProblem(c.shell, p, st.now || Date.now()) : null;
  if (why && !(c.state === 'permission' && /While Using/.test(why))) {
    return `<p class="map-fail">Not sending: ${esc(why)}</p>`
      + '<button class="map-pill" data-map-live="reconnect" type="button">Reconnect</button>';
  }
  switch (c.state) {
    case 'on':
      /*
       * ON, AND HONEST ABOUT WHAT IS NOT WORKING.
       *
       * The app reports `geofences: false` when it is running without the
       * arrival and departure watches — it stands them down for a launch
       * after one died building them, rather than trying again and looping.
       * Movement is still collected, so "on" is true; the edges are late, so
       * saying only "on" would be the comfortable half of the truth.
       *
       * The outcome, not the mechanism: nothing here names a monitor, a
       * geofence or a crash. `=== false` and not falsy, so an older app that
       * does not report the key is not accused of being degraded.
       */
      return c.shell.geofences === false
        ? '<p class="map-note">Live location is on. Arrivals and departures may be late.</p>'
        : '<p class="map-note">Live location is on.</p>';
    case 'permission':
      return '<p class="map-note">Allow location access to finish.</p>'
        + '<button class="map-pill" data-map-live="1" type="button">Continue</button>';
    case 'off':
      return '<p class="map-note">Live location isn’t available for you.</p>';
    case 'failed':
      return '<p class="map-fail">Couldn’t turn on live location.</p>'
        + '<button class="map-pill quiet" data-map-live="1" type="button">Try again</button>';
    default:
      return '<button class="map-pill" data-map-live="1" type="button">Turn on live location</button>';
  }
}

/**
 * One or two letters for the marker. Two people whose names both start with V
 * get "Vi" and "Va" rather than two identical dots.
 */
export function peopleInitials(people) {
  const seen = new Map(), out = new Map();
  for (const p of people || []) {
    const c = (firstName(p).toUpperCase() || '?')[0];
    seen.set(c, (seen.get(c) || 0) + 1);
  }
  for (const p of people || []) {
    const n = firstName(p).toUpperCase() || '?';
    out.set(p.key, (seen.get(n[0]) || 0) > 1 ? n.slice(0, 2) : n.slice(0, 1));
  }
  return out;
}

const charging = (p) => {
  const s = String(p.battery_state || '');
  return /charg|full/i.test(s) && !/not[_ ]?charg|discharg/i.test(s);
};

/**
 * HOW OLD A BATTERY READING IS (never a bare number that looks live).
 * Under 30 min: current. 30 min to 3 h: the age is added and the figure dimmed.
 * Over 3 h, or no time known: "last known 100% (5h ago)". `battery_at` comes
 * from the server; the fix time is not a stand-in because a phone can be
 * heard from without telling its battery.
 */
export const BATT_OLD_MS = 30 * 60000;
export const BATT_LAST_KNOWN_MS = 3 * 3600000;
export function battAge(p, now = Date.now()) {
  const at = num(p.battery_at);
  if (at == null) return { level: 'last', ago: '' };
  const d = Math.max(0, now - at);
  const a = ago(d);
  return d >= BATT_LAST_KNOWN_MS ? { level: 'last', ago: a } : d >= BATT_OLD_MS ? { level: 'old', ago: a } : { level: 'ok', ago: '' };
}

/**
 * Battery, or nothing at all.
 *
 * A phone whose companion app has its sensors switched off at the app level
 * exposes no battery entity at all, and that is a normal configuration here.
 * A member with no battery shows no battery — not "unknown", not 0%.
 */
function batteryHtml(p) {
  const b = num(p.battery);
  if (b == null) return '';
  const pct = Math.max(0, Math.min(100, Math.round(b)));
  const a = battAge(p);
  /* A stale reading says nothing about charging or low: both are claims about now. */
  const chg = a.level === 'ok' && charging(p);
  const low = a.level === 'ok' && pct <= 20 && !chg;
  const head = a.level === 'last'
    ? `<b>last known ${pct}<i>%</i>${a.ago ? ` (${esc(a.ago)})` : ''}</b>`
    : `<b>${pct}<i>%</i>${a.ago ? ` · ${esc(a.ago)}` : ''}</b>`;
  return `<span class="people-batt${low ? ' low' : ''}${a.level === 'ok' ? '' : ` batt-${a.level}`}">
      ${head}
      <span class="people-bar"><i style="width:${Math.max(4, pct)}%"></i></span>
      ${chg ? `<s>${svg('bolt')}charging</s>` : ''}
    </span>`;
}

/* ------------------------------------------------------------ the fault */

/**
 * THE ONE FAULT, IF THERE IS ONE.
 *
 * Devon's posture, in his words: *"I would rather they not fire if there's an
 * issue so that we could see issues with the system."* That is a design
 * instruction, so this tab fails VISIBLY. The rule is the worst TRUE fault,
 * named precisely enough to act on, and never explained:
 *
 *   1. casa is not answering             → what stopped, and when it last did
 *   2. readings casa would not accept    → how many, and whose
 *   3. one member silent over a day      → whose, and since when
 *   4. several                           → how many, and since when
 *   5. otherwise                         → no bar at all
 *
 * A DAY IS THE THRESHOLD, and it is a human unit rather than a tuned
 * constant. Below it, silence is a phone sitting still, which is the normal
 * state of this house; a bar that fired on that would be on screen most of
 * the evening and would have stopped saying anything. Past it, the phone has
 * stopped talking to casa, which is a thing to go and fix.
 *
 * What it never does is explain. No entity ids, no transport errors, no
 * integration names — *what* stopped and *since when* is the part a person
 * can act on, and *why* belongs in the Lab tab.
 *
 * RANK 2 IS THE NEW ONE, AND IT RANKS ABOVE SILENCE ON PURPOSE. A phone that
 * has not reported for a day is a fault about a device; a reading casa
 * refused is a fault about casa, happening now, and the two look identical
 * from the outside — a phone whose every reading is being thrown away reads
 * exactly like a phone that stopped. If the silence branch won, the one
 * sentence that distinguishes them would never be on screen. It counts only
 * refusals that mean a reading was WRONG: the server does not count a
 * throttled or duplicate point, which are the normal case for a phone that
 * reports constantly, so this bar cannot become the permanent amber that
 * banned amber in the first place.
 *
 * A pure function of the payload the tab already has — the refused counts
 * ride on `/api/v1/people` beside the pins, so there is no second request —
 * plus the browser's own knowledge that the last poll failed.
 */
export function faultOf(st) {
  if (st.offline) return `Not updating since ${peopleClock(st.asof)}`;
  const ps = st.people || [];
  /* A collar is a collar. It is never called a phone, and it is never offered
     an Ask. */
  const noun = (p) => `${firstName(p)}’s ${isPet(p) ? 'collar' : 'phone'}`;
  const bad = st.refused || null;
  if (bad && Number(bad.total) > 0) {
    const whose = (bad.people || []).filter((r) => r && r.count > 0);
    const who = whose.length === 1 ? ps.find((p) => p.key === whose[0].key) : null;
    const n = `${bad.total} ${Number(bad.total) === 1 ? 'location' : 'locations'}`;
    /* Whose, when it is one person we can name — the same shape the silence
       branches use, and the part somebody can act on. Never why: the reason
       is in the audit log and the Lab tab, not on this bar. */
    return who ? `${n} from ${noun(who)} couldn’t be used` : `${n} couldn’t be used`;
  }
  /* Casa's link to Home Assistant (MQTT down, Home radius drifted). The
     server words it; this only puts it where a fault goes. */
  if (st.presenceFault) return String(st.presenceFault);
  const now = st.now || Date.now();
  /*
   * NOBODY HAS EVER REPORTED IS NOT A FAULT. It is an install that has not
   * started yet: there is nothing that stopped and nothing to go and fix, and
   * a bar that said so would be on screen for ever on a fresh box. The dock
   * says "No locations yet" and offers the one thing that would help.
   *
   * A single member who has never reported, among others who do, IS a fault —
   * that phone is not working — and the branch below names it.
   */
  if (!ps.some((p) => num(p.last_ms) != null)) return null;
  /* A paused person chose silence: that is not a phone that stopped. */
  const dead = ps.filter((p) => !p.paused && !isHeld(p) && (num(p.last_ms) == null || now - Number(p.last_ms) > SILENT_MS));
  if (!dead.length) return null;
  if (dead.length === 1) {
    const p = dead[0];
    return num(p.last_ms) == null
      ? `${noun(p)} has never reported`
      : `${noun(p)} hasn’t reported since ${whenWord(Number(p.last_ms), now)}`;
  }
  const seen = dead.map((p) => num(p.last_ms)).filter((t) => t != null);
  const oldest = seen.length ? Math.max(...seen) : null;
  /* Plural, and it says phones even when one of them is a collar: the bar is
     one line and naming three nouns in it would be a sentence. The singular
     branch above is the one that gets the noun right, and it is the branch
     that fires in a household this size. */
  return `${dead.length} phones haven’t reported${oldest == null ? '' : ` since ${whenWord(oldest, now)}`}`;
}

/* ------------------------------------------------------------- the shell */

/*
 * Written once, then left alone.
 *
 * Everything that changes lives in the dock's handle and scroller, in the two
 * chrome slots and in the sheet; the map behind them is a live Leaflet
 * instance that has to survive a repaint, or the 20-second poll would snatch
 * the map out from under a finger mid-pan.
 *
 * THE SHEET IS INSIDE THE VIEW ELEMENT. `--lab` is declared per view, and a
 * sheet rendered outside it paints its Save button and its selected icon tile
 * with an invalid colour — which is to say invisible.
 *
 * The attribution is ours rather than Leaflet's own control: OpenStreetMap's
 * credit is required and stays visible in both dock positions, and writing it
 * by hand means the page emits no link to anywhere outside this house. It may
 * be relocated; it may never be hidden.
 */
/* Base layer: the drawn map (OpenStreetMap) or aerial imagery (Esri World
   Imagery, no key). Remembered per device. Both are fetched through casa's own
   tile proxy, so the browser still talks to no tile host. The credit for
   whichever is showing is required and always on screen. */
const BASE_KEY = 'casa.map.base';
const TILE_URLS = {
  map: '/api/v1/tiles/{z}/{x}/{y}.png',
  sat: '/api/v1/tiles/sat/{z}/{x}/{y}.jpg',
};
const ATTRS = {
  map: '© OpenStreetMap contributors',
  sat: 'Tiles © Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community',
};
const LAYERS_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
  stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M12 3 3 8l9 5 9-5-9-5Z"/><path d="m3 12.5 9 5 9-5"/><path d="m3 16.5 9 5 9-5"/></svg>`;
/* The rail's two glyphs. Drawn here rather than added to the shared icon table:
   a crosshair (recenter; never a magnifier, which means search) and three
   lines (More). */
const RECENTER_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"
  stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="6.2"/><circle cx="12" cy="12" r="2" fill="currentColor" stroke="none"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/></svg>`;
const MORE_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
  stroke-linecap="round" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h14"/></svg>`;
function readBase() {
  try { return localStorage.getItem(BASE_KEY) === 'sat' ? 'sat' : 'map'; } catch { return 'map'; }
}
function attrFor(b) { return esc(ATTRS[b]); }

export function mapShellHtml() {
  return `<div id="map-stage" class="map-stage"></div>
    <div class="map-top">
      <button id="map-faultbar" class="map-faultbar" data-map-raise="1" type="button" hidden></button>
    </div>
    <div class="map-acts">
      <button class="people-mapbtn" data-map-fit="1" type="button"
        aria-label="Recenter (tap again to show everyone)">${RECENTER_SVG}</button>
      <button class="people-mapbtn" data-map-more="1" type="button"
        aria-label="More: places, alerts, history, fun, map style" aria-expanded="false"
        aria-controls="map-more">${MORE_SVG}</button>
    </div>
    <div id="map-more" class="map-more" role="menu" aria-label="More" hidden>
      <button role="menuitem" data-map-places="1" type="button">${svg('place')}<b>Places</b></button>
      <button role="menuitem" data-map-alerts="1" type="button">${svg('notifications')}<b>Alerts</b></button>
      <button role="menuitem" data-map-history="1" type="button">${svg('replay')}<b>History</b></button>
      <button role="menuitem" data-map-fun="1" type="button">${svg('celebration')}<b>Fun &amp; recap</b></button>
      <button role="menuitem" id="map-layer" data-map-layer="1" type="button"
        aria-label="Switch to satellite view" aria-pressed="false">${LAYERS_SVG}<b>Satellite</b><s>Map style</s></button>
    </div>
    <span class="people-attr" id="map-attr">${attrFor(readBase())}</span>
    <p class="people-mapnote" id="map-note" hidden></p>
    <div id="map-dock" class="map-dock">
      <div id="map-handle" class="map-handle"></div>
      <div id="map-scroll" class="map-scroll"></div>
    </div>
    <div id="map-sheet" class="people-sheet" hidden></div>`;
}

/**
 * The dock's handle: a grabber, and — on a person's page — their own three
 * fields and the day scrubber.
 *
 * Name, where, and how long ago: the same three facts the row carried, in the
 * same order, so nothing has to be re-learned on the way in.
 */
/** "54 mph" for somebody at driving speed right now; nothing otherwise. */
const speedChip = (p, now) => {
  const v = liveSpeedMps(p, now);
  return v == null ? '' : `<span class="map-speed" data-map-speed="1">${esc(peopleMph(v))}</span>`;
};

/** "66%" in the card's top line; nothing when the phone does not say. */
const battChip = (p) => {
  const b = num(p.battery);
  if (b == null) return '';
  const pct = Math.max(0, Math.min(100, Math.round(b)));
  const a = battAge(p);
  const low = a.level === 'ok' && pct <= 20 && !charging(p);
  const txt = a.level === 'last' ? `last known ${pct}%${a.ago ? ` (${a.ago})` : ''}` : a.ago ? `${pct}% · ${a.ago}` : `${pct}%`;
  return `<span class="map-batt${low ? ' low' : ''}${a.level === 'ok' ? '' : ` batt-${a.level}`}" aria-label="Battery ${esc(txt)}">${esc(txt)}</span>`;
};

export function mapHandleHtml(st) {
  const sel = (st.people || []).find((p) => p.key === st.key) || null;
  if (!sel) return '<i class="map-grab"></i>';
  const now = st.now || Date.now();
  const recent = isRecent(sel);
  const age = ageOf(sel, now);
  /* The card is NOW + TODAY (docs/map-review.md §4.5): no day scrubber, past
     days live in History. The pair line is for your own card ("Vida is 3.1 mi
     away"); on the partner's card it would talk about them in the third
     person and carry the older of two ages, so it says "from you" instead,
     with only their own age beside it. */
  const pair = sel.is_me ? apartHtml(st.people, now) : isPet(sel) ? '' : fromYouHtml(sel, st.people, now);
  return `<i class="map-grab"></i>
    <div class="map-head"><b>${esc(sel.name)}</b><i class="map-wrap" aria-hidden="true"></i>
      <s>${esc(whereLine(sel))}</s>${speedChip(sel, now)}
      <span class="map-age${recent && age === 'now' ? ' now' : ''}">${esc(age)}</span>${battChip(sel)}
      <button class="map-cardclose" data-map-close="1" type="button" aria-label="Close ${esc(firstName(sel))}’s card">Close</button></div>
    ${pair}`;
}

/** "3.1 mi from you", only when both positions are recent; otherwise nothing. */
function fromYouHtml(p, people, now) {
  const m = metresFromMe(p, people);
  return m == null ? '' : `<p class="map-apart" data-map-apart="1"><b>${esc(peopleDist(m))} from you</b><s>straight line</s></p>`;
}

/** Straight-line metres from the viewer to `p`, or null unless both are recent. */
export function metresFromMe(p, people) {
  const me = (people || []).find((x) => x.is_me);
  if (!me || me === p || !isRecent(me) || !isRecent(p) || !hasFix(me) || !hasFix(p)) return null;
  return haversineM(Number(me.lat), Number(me.lon), Number(p.lat), Number(p.lon));
}

/* ------------------------------------------------------------- the rows */

/**
 * ONE MEMBER, IN THE DOCK.
 *
 * Four fields, and a fifth only when there is something to do: who, where,
 * when, battery, and Ask.
 *
 * A `<div role="button">` rather than a `<button>`, because the row carries
 * the Ask pill and a button inside a button is not a thing. The whole row is
 * still one tap target through the delegated handler.
 */
export function memberRow(p, hue, initials, now, st) {
  const asking = st.asking === p.key;
  const recent = isRecent(p);
  /* No fix at all: the where line already says "No location yet", so the age
     field stays empty rather than saying it a second time. */
  const age = ageOf(p, now);
  const failed = st.failed === p.key;
  let act = '';
  if (asking) {
    act = '<button class="map-pill asking" disabled type="button">Asking…</button>';
  } else if (!failed && canAsk(p) && !recent) {
    act = `<button class="map-pill quiet" data-map-ask="${esc(p.key)}" type="button">Ask</button>`;
  }
  return `<div class="map-row${recent ? '' : ' old'}${p.paused ? ' paused' : ''}${st.key === p.key ? ' sel' : ''}"
      role="button" tabindex="0" data-map-person="${esc(p.key)}" style="--h:${esc(hue)}">
    <span class="people-av${isPet(p) ? ' pet' : ''}${glyphKind(p) === 'ini' ? '' : ` ${glyphKind(p)}`}">${glyphHtml(p, initials)}</span>
    <span class="people-who">
      <b>${esc(p.name)}${p.is_me ? '<s class="map-you">you</s>' : ''}${statusChipHtml(p)}</b>
      <s class="people-at">${p.paused ? PAUSE_MARK : ''}${esc(whereLine(p))}</s>
    </span>
    <span class="map-fresh">${speedChip(p, now)}
      <span class="map-age${recent && age === 'now' ? ' now' : ''}">${esc(age)}</span>
      ${batteryHtml(p)}
    </span>
    <span class="people-go">${svg('chevron_right')}</span>
    ${failed ? `<p class="map-fail">Couldn’t reach ${esc(firstName(p))}’s phone.</p>` : ''}
    ${act ? `<span class="map-rowact">${act}</span>` : ''}
  </div>`;
}

/** The small pause glyph, as the inline SVG (⏸ is an emoji-font lottery: ▮). */
const PAUSE_MARK = `<span class="map-pausemark" aria-hidden="true">${svg('pause')}</span>`;

/**
 * THE OTHER ONE. This map is built for two people and a dog
 * (docs/map-review.md §2): the subject is whoever is neither you nor a
 * collar. Null when the viewer is not on the map, or nobody else is.
 */
export function partnerOf(people) {
  const ps = people || [];
  const me = ps.find((p) => p.is_me);
  return me ? ps.find((p) => !isPet(p) && p !== me) || null : null;
}

/** A collar at Home reports every 30 min by design (Tractive's power-saving zone). */
export const COLLAR_HOME_MIN = 30;

/**
 * THE HERO'S LINE: the single most useful fact for the partner's state.
 *
 *   paused   "Paused until 9:50 AM"
 *   none     "No location yet"
 *   stale    "Last seen 9:40 AM at Home" (and the hero offers Ask)
 *   driving  "Driving · 38 mph" / "1.3 mi from home · 3.1 mi from you"
 *   place    "At Work since 8:12 AM"
 *   away     "3.1 mi from you" / "1.3 mi from home"
 *
 * Returns { head, sub }. Nothing is extrapolated: there is no ETA here
 * because nothing in the payload measures one honestly.
 */
export function heroFacts(p, people, now = Date.now()) {
  if (p.paused) return { head: pausedLine(p, now), sub: 'Location not shared' };
  if (num(p.last_ms) == null) return { head: 'No location yet', sub: '' };
  /* Disconnected, on the server's evidence: one plain line (src/phone-health.ts). */
  const off = offlineLine(p);
  if (off) return { head: off, sub: '' };
  const where = p.place_name ? `at ${p.place_name}` : areaLabel(p) || (num(p.distance_m) != null ? `${peopleDist(p.distance_m)} from home` : '');
  /* Home and in Tractive's power-saving zone: quiet by design, not a fault (the server waives the 2 h rule; 12 h silence still wins). */
  if (isPet(p) && p.power_saving && !p.silent && isRecent(p)) {
    return { head: 'At Home, collar saving power', sub: `last update ${collarSince(Number(p.last_ms), now)}` };
  }
  /* A collar that went quiet is not "Home": say what is known, in plain words. */
  if (isPet(p) && !isRecent(p) && !p.paused) {
    return { head: `${firstName(p)}’s collar hasn’t reported since ${collarSince(Number(p.last_ms), now)}`, sub: p.place_name ? `last seen at ${p.place_name}` : where };
  }
  /* Stale: say WHY it is grey, plainly (staleLine), and where they were. */
  if (!isRecent(p)) {
    const whose = p.is_me ? 'Your' : `${firstName(p)}’s`;
    return { head: `${whose} phone hasn’t reported since ${collarSince(Number(p.last_ms), now)}`,
      sub: p.place_name ? `last seen at ${p.place_name}` : where };
  }
  const fromMe = metresFromMe(p, people);
  const rest = restSince(p);
  const you = fromMe == null ? '' : fromMe <= 100 ? 'with you' : `${peopleDist(fromMe)} from you`;
  const mps = liveSpeedMps(p, now);
  if (mps != null) return { head: `Driving · ${peopleMph(mps)}`, sub: [where, you].filter(Boolean).join(' · ') };
  if (p.place_name) {
    const since = num(p.since_ms);
    const word = since == null ? '' : ` since ${whenWord(since, now)}`;
    return { head: `At ${p.place_name}${word}`, sub: [spotAge(p, now), stillThere(p, now)].filter(Boolean).join(' · ') };
  }
  /* Held at an unsaved stop: the phone armed its departure geofence and is
     quiet on purpose. Say so, and say when it last reported (the age chip). */
  if (rest != null) return { head: `Here since ${whenWord(rest, now)}`, sub: [where, you, spotAge(p, now), stillThere(p, now)].filter(Boolean).join(' · ') };
  return you ? { head: you, sub: where } : { head: where || 'Somewhere', sub: '' };
}

/**
 * THE PARTNER, AS THE HERO OF THE DOCK (§2.5): avatar, name, the one-line
 * state, battery and age, and their actions. The whole card is the tap that
 * opens their page, like a row.
 */
export function heroHtml(p, hue, initials, now, st) {
  const f = heroFacts(p, st.people, now);
  const recent = isRecent(p);
  const age = ageOf(p, now);
  const acts = [];
  if (st.asking === p.key) acts.push('<button class="map-pill asking" disabled type="button">Asking…</button>');
  else if (st.failed !== p.key && canAsk(p) && !recent) acts.push(`<button class="map-pill" data-map-ask="${esc(p.key)}" type="button">Ask</button>`);
  acts.push(`<button class="map-pill quiet" data-map-history="${esc(p.key)}" type="button">${svg('replay')}History</button>`);
  return `<div class="map-hero${recent ? '' : ' old'}${p.paused ? ' paused' : ''}" role="button" tabindex="0"
      data-map-person="${esc(p.key)}" style="--h:${esc(hue)}">
    <span class="people-av${glyphKind(p) === 'ini' ? '' : ` ${glyphKind(p)}`}">${glyphHtml(p, initials)}</span>
    <span class="map-hero-who">
      <b>${esc(firstName(p))}${statusChipHtml(p)}</b>
      <s class="map-hero-head">${p.paused ? PAUSE_MARK : ''}${esc(f.head)}</s>
      ${f.sub ? `<s class="map-hero-sub">${esc(f.sub)}</s>` : ''}
    </span>
    <span class="map-fresh">${age ? `<span class="map-age${recent && age === 'now' ? ' now' : ''}">${esc(age)}</span>` : ''}${batteryHtml(p)}</span>
    ${st.failed === p.key ? `<p class="map-fail">Couldn’t reach ${esc(firstName(p))}’s phone.</p>` : ''}
    <span class="map-rowact">${acts.join('')}</span>
  </div>`;
}

/**
 * A COMPACT ROW: Miley, and you. One line — name · where · age · battery —
 * and a second only when it says something: the collar's normal cadence, or
 * "last seen" for a stale one.
 */
export function miniRow(p, hue, initials, now, st) {
  const recent = isRecent(p);
  const age = ageOf(p, now);
  let sub = '';
  if (isPet(p) && recent && p.power_saving) sub = 'at Home, collar saving power';
  else if (isPet(p) && recent && p.place_id === 'home') sub = `collar checks in every ${COLLAR_HOME_MIN} min at home`;
  else if (isPet(p) && !recent && !p.paused && num(p.last_ms) != null) sub = `last seen ${collarSince(Number(p.last_ms), now)}`;
  else if (offlineLine(p)) sub = offlineLine(p);
  else if (staleLine(p, now)) sub = staleLine(p, now);
  else if (spotAge(p, now) || stillThere(p, now)) sub = [spotAge(p, now), stillThere(p, now)].filter(Boolean).join(' · ').replace(/(^|· )S(?=till)/g, '$1s').replace(/^S/, 's');
  const name = p.is_me ? 'You' : firstName(p);
  /* Your own phone can still be asked (and fail) from here. */
  let act = '';
  if (st.asking === p.key) act = '<button class="map-pill asking" disabled type="button">Asking…</button>';
  else if (st.failed !== p.key && canAsk(p) && !recent) act = `<button class="map-pill quiet" data-map-ask="${esc(p.key)}" type="button">Ask</button>`;
  const fail = st.failed === p.key ? `<p class="map-fail">Couldn’t reach ${esc(firstName(p))}’s phone.</p>` : '';
  return `<div class="map-mini${recent ? '' : ' old'}${p.paused ? ' paused' : ''}${p.is_me ? ' me' : ''}${st.key === p.key ? ' sel' : ''}"
      role="button" tabindex="0" data-map-person="${esc(p.key)}"${p.is_me ? ' data-map-me="1"' : ''} style="--h:${esc(hue)}">
    <span class="people-av${isPet(p) ? ' pet' : ''}${glyphKind(p) === 'ini' ? '' : ` ${glyphKind(p)}`}">${glyphHtml(p, initials)}</span>
    <span class="map-mini-who"><b>${esc(name)}${p.is_me ? statusChipHtml(p) : ''}</b><s>${p.paused ? PAUSE_MARK : ''}${esc(whereLine(p))}</s>${
      sub ? `<i>${esc(sub)}</i>` : ''}</span>
    <span class="map-fresh">${speedChip(p, now)}${age ? `<span class="map-age${recent && age === 'now' ? ' now' : ''}">${esc(age)}</span>` : ''}${batteryHtml(p)}</span>
    ${fail}${act ? `<span class="map-rowact">${act}</span>` : ''}
  </div>`;
}

/**
 * THE DOCK'S LIST, partner first (§2.5): the other person as the hero, then
 * Miley, then you. Places are not here — they are behind More.
 *
 * Without a partner (the viewer is not on the map, or is alone on it) the
 * rows are the plain member list, people before collars.
 *
 * There is no verdict line above the rows. One used to say "2 home · Devon
 * out · Vida at Vida's Work" directly above the rows that said the same
 * thing.
 */
export function dockListHtml(st) {
  const ps = st.people || [];
  const now = st.now || Date.now();
  if (!ps.length) return '<p class="map-say"><b>Nobody is on the map yet</b></p>';

  const ini = peopleInitials(ps);
  const hues = new Map(ps.map((p, i) => [p.key, hueOf(p, i)]));
  const askable = ps.some(canAsk);
  const anyFix = ps.some((p) => num(p.last_ms) != null);
  const anyRecent = ps.some(isRecent);
  let say = '';

  const fault = faultOf(st);
  if (fault) {
    /* The amber bar in the chrome already carries this. Repeating it at the
       head of the list is for the reader already looking down here — and it
       is PLAIN, because one alarm colour on a screen is a signal. */
    say = `<p class="map-say fault"><b>${esc(fault)}</b></p>`;
  } else if (!anyFix) {
    say = `<p class="map-say"><b>No locations yet</b>${askable
      ? '<button class="map-pill" data-map-ask="*" type="button">Ask the phones</button>' : ''}</p>`;
  } else if (!anyRecent) {
    /* Plain, not an alarm: at this household's cadence most positions are not
       recent most of the time. Every pin stays on the map, hollow. */
    say = `<p class="map-say"><b>No recent locations</b>${askable
      ? '<button class="map-pill" data-map-ask="*" type="button">Ask the phones</button>' : ''}</p>`;
  }

  const partner = partnerOf(ps);
  if (!partner) {
    const ordered = [...ps.filter((p) => !isPet(p)), ...ps.filter(isPet)];
    return `${say}${apartHtml(ps, now)}<div class="map-rows">${ordered.map((p) =>
      memberRow(p, hues.get(p.key), ini.get(p.key) || '?', now, st)).join('')}</div>`;
  }
  const me = ps.find((p) => p.is_me);
  /* A larger household still works: anybody else is an ordinary row. */
  const others = ps.filter((p) => p !== partner && p !== me && !isPet(p));
  const pets = ps.filter(isPet);
  const row = (p, fn) => fn(p, hues.get(p.key), ini.get(p.key) || '?', now, st);
  return `${say}<div class="map-rows">${row(partner, heroHtml)}${others.map((p) => row(p, memberRow)).join('')}${
    pets.map((p) => row(p, miniRow)).join('')}${row(me, miniRow)}</div>`;
}

/**
 * A MARKER: the person's glyph floating on the map, and a label under it.
 *
 * No pin body — Devon's call: the person's photo (or, with none, an initials
 * disc in their accent) IS the marker, with a drop shadow and a soft ground shadow at the
 * coordinate so it reads on street and satellite tiles alike. Every state is
 * carried by the glyph, never by a shape around it:
 *
 *   recent      full colour;
 *   old         faded and grey (`old`), and the label says how old;
 *   selected    lifted a little with a soft glow in the accent (`sel`);
 *   paused      greyed with a small pause badge, the label says Paused;
 *   asking      a gentle pulse while a phone is being asked — an old glyph
 *               stays grey while it pulses, because asking is not an answer;
 *   pet         a small paw badge (a dog is not a second kind of person, and
 *               colour is already spent on identity).
 *
 * The label is the first name with a dot in the accent colour, then the age
 * (or the speed while driving). It is rendered OUTSIDE the 44×44 divIcon box
 * — Leaflet does not clip a divIcon — so the anchor maths stays the glyph's,
 * and no marker on this map can be read as current without saying how old it
 * is. The whole 44×44 box is the tap target though nothing fills it.
 */
export function pinHtml(p, hue, initials, now, st, tight = false, bare = false) {
  const mood = moodOf(p, now);
  const cls = ['people-mk', isPet(p) ? 'pet' : '', st.asking === p.key ? 'asking' : '',
    st.key === p.key ? 'sel' : '', glyphKind(p), isRecent(p) ? '' : 'old', p.paused ? 'paused' : '',
    /* The fun set's moods (fun-view.js): driving, asleep at Home, just arrived. CSS only. */
    ...mood].filter(Boolean).join(' ');
  const fun = (mood.includes('fun-arrive') ? `<em class="fun-ring" style="--h:${esc(hue)}" aria-hidden="true"></em>` : '')
    + moodBadgeHtml(mood) + statusBubbleHtml(p, tight);
  const badges = (isPet(p) ? '<em class="mk-badge pet" aria-hidden="true">🐾</em>' : '')
    + (p.paused ? '<em class="mk-badge pause" aria-hidden="true"></em>' : '');
  const mark = `${fun}<i class="${cls}" style="--h:${esc(hue)}">${glyphHtml(p, initials)}${badges}</i>`;
  const name = `<i class="mk-dot"></i><b>${esc(firstName(p))}</b>`;
  /* Underneath someone in a stack: the glyph only. Labels 16 px apart would
     be a pile of text; the top pin names the group's freshest face. */
  if (bare) return mark;
  if (p.paused) {
    const word = pausedLine(p, now);
    return mark + `<s class="map-cuff paused${tight ? ' tight' : ''}" style="--h:${esc(hue)}" title="${esc(word)}">`
      + `${name}<span class="mk-age">${esc(tight ? 'Paused' : word)}</span></s>`;
  }
  const long = ageOf(p, now);
  /* Fanned out beside somebody at the same spot (`tight`), the age is the
     short form so two labels side by side do not run into each other. */
  const age = tight ? shortAgo(long) : long;
  /* Moving at driving speed: the speed rides in the label beside the age, so
     the marker itself says "on the road" without opening the card. */
  const mps = age ? liveSpeedMps(p, now) : null;
  /* Grey because the phone went silent: the label says so in words, not
     just an age (the tight, fanned-out label keeps the short age). */
  const why = staleLine(p, now);
  const cuff = mps == null ? (why && !tight ? why : age) : `${peopleMph(mps)} · ${age}`;
  /* A held person has no age to print: the label is just their name. Someone
     with no fix at all still gets no label. */
  if (!cuff && !(isHeld(p) && num(p.last_ms) != null)) return mark;
  return mark + `<s class="map-cuff${mps == null ? '' : ' go'}${tight ? ' tight' : ''}" style="--h:${esc(hue)}"${why || long ? ` title="${esc(why || long)}"` : ''}>`
    + `${name}${cuff ? `<span class="mk-age">${esc(cuff)}</span>` : ''}</s>`;
}

/** The person card's own actions. Two words of button, at most. */
export function personActsHtml(p, st, moving) {
  const bits = [];
  if (st.asking === p.key) {
    bits.push('<button class="map-pill asking" disabled type="button">Asking…</button>');
  } else if (st.failed === p.key) {
    bits.push(`<p class="map-fail">Couldn’t reach ${esc(firstName(p))}’s phone.</p>`);
  } else if (canAsk(p) && !isRecent(p)) {
    bits.push(`<button class="map-pill quiet" data-map-ask="${esc(p.key)}" type="button">Ask</button>`);
  }
  /* Offered where someone has already asked about one person — not on the
     list, where it would sit on nearly every row, because nearly every row is
     somewhere unnamed and that is exactly what makes it clutter rather than a
     prompt.
     NOT while they are travelling: naming the stretch of road somebody
     happens to be on is never what anyone meant, and the offer would
     otherwise be on screen for the whole of every journey. `moving` is the
     open journey OR the live speed (the timeline may still be loading).
     And only on YOUR OWN card: a place-creation action on your partner is
     the wrong default; the Places sheet still lets anyone add one. */
  if (p.is_me && !p.place_name && hasFix(p) && !moving && !p.paused) {
    bits.push(`<button class="map-pill" data-map-name="${esc(p.key)}" type="button">`
      + `${svg('place')}Name this spot</button>`);
  }
  /* Live location, last and only on your own card. It is about the phone in
     your hand, so it has no meaning on anybody else's. */
  const live = collectorActsHtml(p, st);
  if (live) bits.push(live);
  /* Pause sharing: yourself, or an admin (the server's `can_pause`). */
  const pause = pauseActsHtml(p, st);
  if (pause) bits.push(pause);
  /* Their photo and accent: on your own card, and on everybody's for an
     admin — Vida, and Miley's collar too. The server's `can_look` says
     which, so this file keeps no rule of its own. */
  if (p.can_look) {
    bits.push(`<button class="map-pill quiet" data-map-lookfor="${esc(p.key)}" type="button">Photo &amp; colour</button>`);
  }
  /* The past lives in History (§4.5): the card is now + today. */
  bits.push(`<button class="map-pill quiet" data-map-history="${esc(p.key)}" type="button">${svg('replay')}History</button>`);
  return bits.length
    ? `<span class="map-rowact" style="grid-column:auto;margin:0 2px 12px">${bits.join('')}</span>`
    : '';
}

/**
 * The pause control on a person's card.
 *
 * Paused: a line everyone sees ("Devon paused sharing · until 3:40 PM") and,
 * for whoever may, Resume. Not paused: "Pause sharing", which opens the three
 * durations in place. A failed write says so on the card (`st.pauseErr`).
 */
export const PAUSE_OPTIONS = [
  { for: '1h', word: 'For 1 hour' },
  { for: 'morning', word: 'Until tomorrow morning' },
  { for: 'resume', word: 'Until I resume' },
];
export function pauseActsHtml(p, st) {
  const err = st.pauseErr && st.pauseErr.key === p.key
    ? `<p class="map-fail">${esc(st.pauseErr.msg)}</p>` : '';
  const busy = st.pausing === p.key;
  if (p.paused) {
    const who = p.is_me ? 'You' : firstName(p);
    const line = `<p class="map-paused"><b>${PAUSE_MARK}${esc(who)} paused sharing</b>`
      + `<s>${esc(pausedLine(p).replace(/^Paused ?/, '') || 'until resumed')} · location not shared</s></p>`;
    const btn = p.can_pause
      ? `<button class="map-pill" data-map-resume="${esc(p.key)}" type="button"${busy ? ' disabled' : ''}>${busy ? 'Resuming…' : 'Resume sharing'}</button>`
      : '';
    return line + btn + err;
  }
  if (!p.can_pause) return '';
  if (st.pauseMenu === p.key) {
    return `<span class="map-pausemenu" role="group" aria-label="Pause sharing">`
      + PAUSE_OPTIONS.map((o) => `<button class="map-pill quiet" data-map-pausefor="${esc(p.key)}" data-for="${esc(o.for)}" type="button"${busy ? ' disabled' : ''}>${esc(o.word)}</button>`).join('')
      + `<button class="map-pill quiet" data-map-pausecancel type="button">Cancel</button></span>${err}`;
  }
  return `<button class="map-pill quiet" data-map-pause="${esc(p.key)}" type="button">${svg('pause')}${p.is_me ? 'Pause sharing' : 'Pause their sharing'}</button>${err}`;
}

/* -------------------------------------------------------------- the day */

/*
 * A hole in the record, dimmed and hatched.
 *
 * The treatment is inline rather than a class because it belongs to this one
 * row type. A hole must not look like a place and must not look like Away —
 * it is the phone having said nothing, which is a different fact from
 * somebody having been out.
 */
const GAP_PAINT = 'opacity:.62;background:repeating-linear-gradient(135deg,'
  + 'transparent 0 5px,rgba(255,255,255,.04) 5px 10px)';

/**
 * One row of the day: its name, its clock span and how long it lasted.
 *
 * A hole is called "No location" HERE, once, so there is one spelling of it
 * in this file. The API field still says "No data" — it is an API field, and
 * renaming it would split a shipped shape for a word on a screen — so the
 * mapping happens on the way to the page rather than in two places on it.
 */
function visitRow(v, from) {
  const began = num(v.arrived_ms);
  const open = v.left_ms == null;
  const carried = began != null && began < from;
  const sub = carried && open ? 'all day'
    : carried ? `until ${peopleClock(v.left_ms)}`
      : open ? `${peopleClock(began)} – now`
        : `${peopleClock(began)} – ${peopleClock(v.left_ms)}`;
  const mins = num(v.minutes);
  const ms = mins != null ? mins * 60_000
    : (began != null ? (open ? Date.now() : Number(v.left_ms)) - began : NaN);
  /* A gap row carries the place the person was last SEEN at, deliberately in
     `last_place_name` rather than `place_id` so nothing can mistake a hole
     for a stay. It is the one fact the interval contains, so it goes on the
     line: "1:06 PM – 3:30 PM · last seen at Gym". */
  /* A STATIONARY silence (server's `held_name`, rule in src/people.ts
     heldGap): the phone said nothing because it sat still. It is called by
     its place, in exactly the normal stop style (no extra hint). */
  if (v.gap && v.held_name) {
    return { name: v.held_name, sub, value: peopleDur(ms) };
  }
  const lastSeen = v.gap && v.last_place_name ? ` · last seen at ${v.last_place_name}` : '';
  return {
    name: v.gap ? 'No location'
      : v.place_id ? (v.place_name || titled(v.place_id))
        : (v.kind !== 'journey' && v.area_name) || v.place_name || 'Away',
    sub: sub + lastSeen,
    value: peopleDur(ms),
  };
}

/**
 * Today's open away row, cut at the moment the phone went quiet.
 *
 * `timeline()` renders the stored table faithfully and does not split a row
 * at a silence (it only cuts a journey at the stops inside it), so today can come back as "Away 10:04 PM – now"
 * for the very person whose position casa has not heard since 10:04 PM. Both
 * are true of the table; only one is true of the day. The wall-clock rule is
 * applied here instead: the part of an open away stretch that follows the
 * last fix is a hole, not time spent out, and it is kept out of every figure
 * the same way a stored gap row is.
 *
 * Only ever today, and only when the live row agrees it is a silence — the
 * person's own `gap` flag is the server's verdict, so there is no second
 * threshold invented in the browser.
 */
export function peopleSplitTail(visits, person, dayISO, now = Date.now()) {
  const vs = visits || [];
  if (!vs.length || !person || !person.gap || dayISO !== peopleToday()) return vs;
  const last = vs[vs.length - 1];
  if (last.gap || last.place_id || last.left_ms != null) return vs;
  const began = num(last.arrived_ms);
  const quiet = num(person.since_ms) ?? num(person.last_ms);
  if (began == null || quiet == null || quiet >= now) return vs;
  const from = Math.max(began, quiet);
  const hole = {
    ...last,
    id: `${last.id}-gap`,
    gap: true,
    kind: 'gap',
    place_id: null,
    place_name: null,
    last_place_id: null,
    last_place_name: null,
    held_name: null,
    held_place_id: null,
    /* A hole has no position, and that is what stops it ever being read as
       travel. The synthesised one has to say so too. */
    lat: null,
    lon: null,
    arrived_ms: from,
    left_ms: null,
    minutes: Math.max(0, (now - from) / 60_000),
  };
  // The silence began before the row even opened: the whole tail is a hole.
  if (quiet <= began) return [...vs.slice(0, -1), hole];
  return [...vs.slice(0, -1),
    { ...last, left_ms: quiet, minutes: Math.max(0, (quiet - began) / 60_000) },
    hole];
}

/**
 * ONE TRIP, ON ITS OWN CARD: where from and to, when, how far, and the way
 * to the trip before and after it.
 *
 * "rough route" rides here and only here — on the trip somebody is looking
 * at the line of, which is exactly when the dashes on the map need a word.
 * Printed on every row it would be wallpaper.
 *
 * The card swipes (wired in the controller) and the chevrons are the same
 * move for anyone who does not. "Trip 2 of 4" is what makes the chevrons read
 * as "the day's trips" rather than "the days", which the handle's own
 * chevrons already are.
 */
export function tripCardHtml(nav, now = Date.now()) {
  const r = nav.list[nav.at];
  const dur = peopleDur((r.v.left_ms == null ? now : Number(r.v.left_ms)) - Number(r.v.arrived_ms));
  const facts = [clockSpan(r.v), peopleDist(r.metres), dur, speedFacts(r.speed)].filter(Boolean).join(' · ');
  const btn = (to, dir, label) => (to
    ? `<button class="people-mapbtn" data-map-trip="${to.key}" type="button" aria-label="${label}">${svg(dir)}</button>`
    : `<button class="people-mapbtn" type="button" aria-label="${label}" disabled>${svg(dir)}</button>`);
  const count = nav.list.length > 1 ? `Trip ${nav.at + 1} of ${nav.list.length}` : 'The only trip';
  return `<div class="map-tripcard${r.rough ? ' rough' : ''}" data-map-tripcard="1">
    ${btn(nav.prev, 'chevron_left', 'Previous trip')}
    <span class="map-tripwhat">
      <b>${esc(tripTitle(r))}</b>
      <s>${esc(facts)}</s>
      <em>${esc(count)}${r.rough ? ' · rough route' : ''}</em>
    </span>
    ${btn(nav.next, 'chevron_right', 'Next trip')}
  </div>
  <button class="map-close map-alltrips" data-map-trip="" type="button">Whole day</button>`;
}

/**
 * WHERE A TAPPED STOP IS, or null when the row has no place to show.
 *
 * Journeys are not handled here (they have their own card and route). A named
 * place shows at the saved place's centre; a held gap does too when it is at
 * one, else at the last fix the server named it from (`held_lat/lon`); an
 * unnamed stay at its own coordinates. A hatched "No location" gap has no
 * position and returns null: nothing is drawn for a place nobody reported.
 */
export function stopTarget(r, places) {
  if (!r || r.kind === 'journey') return null;
  const v = r.v;
  const at = (id) => (places || []).find((p) => p.id === id && num(p.lat) != null && num(p.lon) != null);
  const pl = at(v.place_id) || (v.gap ? at(v.held_place_id) : null);
  let lat = pl ? Number(pl.lat) : null, lon = pl ? Number(pl.lon) : null;
  if (lat == null) {
    const a = v.gap ? v.held_lat : v.lat, b = v.gap ? v.held_lon : v.lon;
    if (num(a) == null || num(b) == null) return null;
    lat = Number(a); lon = Number(b);
  }
  if (v.gap && !v.held_name) return null;
  const key = tripKey(v);
  return key == null ? null : { key, lat, lon, label: visitRow(v, -Infinity).name, saved: !!pl };
}

/**
 * ONE STOP, ON ITS OWN CARD: the same small card as a trip, so the dock is
 * short and the highlighted pin on the map is not hidden behind the sheet.
 * "Whole day" is the way back.
 */
export function stopCardHtml(r, target, now = Date.now()) {
  const dur = peopleDur((r.v.left_ms == null ? now : Number(r.v.left_ms)) - Number(r.v.arrived_ms));
  const facts = [clockSpan(r.v), dur].filter(Boolean).join(' · ');
  return `<div class="map-tripcard map-stopcard" data-map-stopcard="1">
    <span class="map-stopglyph" aria-hidden="true">${svg('place')}</span>
    <span class="map-tripwhat"><b>${esc(target.label)}</b><s>${esc(facts)}</s></span>
    <span></span>
  </div>
  <button class="map-close map-alltrips" data-map-stop="" type="button">Whole day</button>`;
}

/** "7:53 AM – 8:18 AM", or "– now" while it is still going. */
const clockSpan = (v) => `${peopleClock(v.arrived_ms)} – ${v.left_ms == null ? 'now' : peopleClock(v.left_ms)}`;

/**
 * A PERSON'S DAY: stays and journeys, alternating, on one rail.
 *
 * Devon's shape, exactly: Home · 7h 43m / To Work · 25 min / Work · 3h 58m /
 * To Gym · 12 min / Gym · 38 min. A journey is a row with a duration, not the
 * blank space between two stays, and tapping one draws its route.
 *
 * Every gap-aware rule above it is load-bearing and is reused unchanged:
 * holes are counted nowhere, and Travelled is the sum of the journeys' own
 * straight-line distances — which means it can only read low, and it can
 * never cross a hole, because a hole is a row of its own and a row of its own
 * is never a journey.
 *
 * What is NOT here any more is the paragraph that used to sit underneath:
 * "162 fixes, simplified for this view · America/Chicago. Travelled follows
 * the track as stored and never crosses a stretch with no data, so it reads
 * low rather than high." The arithmetic rule is still enforced; it is no
 * longer confessed.
 */
export function dayHtml(st) {
  if (st.tlErr) return `<p class="empty">${esc(st.tlErr)}</p>`;
  const tl = st.tl;
  if (!tl) return '<p class="empty">loading…</p>';
  const now = st.now || Date.now();
  const person = (st.people || []).find((x) => x.key === st.key);
  const visits = peopleSplitTail(tl.visits || [], person, st.day, now);
  const track = (tl.track || []).filter((t) => num(t.lat) != null);
  if (!visits.length && !track.length) {
    const word = peopleDayWord(st.day);
    /* Never "no location" under a header that is showing a live one. */
    if (word === 'Today' && person && isRecent(person)) {
      return '<p class="empty">Today’s trail will appear after a few minutes of movement.</p>';
    }
    const when = word === 'Today' ? 'for today yet'
      : word === 'Yesterday' ? 'for yesterday' : `for ${word}`;
    return `<p class="empty">No location ${esc(when)}.</p>`;
  }
  const from = peopleDayStart(st.day);
  const rows = tripRows(visits, track, now, { truncated: !!tl.truncated });
  const real = visits.filter((v) => !v.gap);
  const mins = (vs) => vs.reduce((a, v) => a + (num(v.minutes) || 0), 0);
  const gapMin = mins(visits.filter((v) => v.gap && !v.held_name));
  const covered = mins(visits);

  /*
   * A SELECTED TRIP HANDS THE SCREEN TO THE MAP.
   *
   * The dock is content-sized, so "show less" is the entire mechanism: with
   * the trip card in it the sheet is short and the route has the rest of the
   * phone. The card carries its own way to the trip before and after, so
   * moving through a day is one tap (or one swipe) per trip, and the map
   * re-frames on each — rather than closing the trip, scrolling the day back
   * into view and opening the next one.
   */
  const nav = tripNav(rows, st.trip);
  if (nav.at >= 0) return tripCardHtml(nav, now);
  const picked = st.stop == null ? null : rows.find((r) => tripKey(r.v) === st.stop && stopTarget(r, st.places));
  if (picked) return stopCardHtml(picked, stopTarget(picked, st.places), now);

  const items = rows.map((r) => {
    const base = visitRow(r.v, from);
    let name = base.name;
    let sub = base.sub;
    let cls = r.v.place_id ? 'stay' : 'stay idle';
    let paint = '';
    if (r.kind === 'gap' && r.v.held_name) {
      cls = r.v.held_place_id ? 'stay' : 'stay idle';
    } else if (r.kind === 'gap') {
      cls = 'hole';
      paint = GAP_PAINT;
    } else if (r.kind === 'journey') {
      name = tripTitle(r);
      cls = `trip${r.rough ? ' rough' : ''}`;
      sub = [clockSpan(r.v), peopleDist(r.metres), speedFacts(r.speed)].filter(Boolean).join(' · ');
    }
    /* Every row is tappable: a journey draws its route, a stop with a place
       shows it on the map, a hole says it has nothing to show. */
    const tgt = stopTarget(r, st.places);
    const rk = tripKey(r.v);
    const tap = r.kind === 'journey' ? ` data-map-trip="${r.key}" role="button" tabindex="0"`
      : tgt ? ` data-map-stop="${tgt.key}" role="button" tabindex="0"`
        : rk != null ? ` data-map-noloc="${rk}" role="button" tabindex="0"` : '';
    const note = !tgt && r.kind !== 'journey' && st.noLoc != null && st.noLoc === rk
      ? '<s class="map-noloc">No location was reported</s>' : '';
    return `<li class="${cls}"${tap}${
      paint ? ` style="${paint}"` : ''}>
      <span class="rn"><b>${esc(name)}</b>${sub ? `<s>${esc(sub)}</s>` : ''}${note}</span>
      <span class="rv">${esc(base.value)}</span></li>`;
  }).join('');

  const head = `<section class="block"><h3>The day<span>${esc(peopleDayWord(st.day))}</span></h3>
    <ul class="rows map-tl">${items}</ul></section>`;

  /* Mostly hole: the three figures would be arithmetic on almost nothing, so
     they are replaced by the one sentence that is actually true of the day.
     The guard is kept and the amber is gone. */
  if (gapMin && covered && gapMin / covered > 0.5) {
    return `<p class="map-say">Most of this day has no location.</p>${head}`;
  }
  const trips = rows.filter((r) => r.kind === 'journey');
  return statsHtml([
    { label: 'Stops', value: String(real.filter((v) => v.place_id).length) },
    { label: 'Trips', value: String(trips.length) },
    { label: 'Travelled', value: trips.length ? peopleDist(trips.reduce((a, r) => a + r.metres, 0)) : '—' },
  ]) + head;
}

/* ------------------------------------------------------------- the places */

/**
 * THE PLACES SHEET, behind the pin button in the map chrome.
 *
 * An earlier revision called this "Map settings" and put five headings in it:
 * places, who is on the map, who may see whom, what a location request does,
 * and the two fuses. Four of those five were casa explaining itself, and
 * three of them described things the reader cannot change. A place is the only
 * thing in here anyone can change, so the sheet is called Places and contains
 * places.
 *
 * NO RADIUS ON ANY ROW, because every place has the same one. Place writes
 * follow the `people` surface rather than a role — anyone who can open this
 * tab can add a place, and every write is audited with its actor — so there
 * is no admin-only affordance anywhere on this tab and no screen telling the
 * reader about a setting they cannot change.
 */
export function placesSheetHtml(st) {
  const rows = (st.places || []).map((pl) =>
    `<button class="map-plrow" data-map-place="${esc(pl.id)}" type="button">
      <span class="people-plg">${svg(badgeGlyph(pl, placeGlyph))}</span>
      <b>${esc(pl.name)}</b>
      <span class="people-go">${svg('chevron_right')}</span></button>`).join('');
  return `<div class="people-card-sheet map-set">
    <h3>Places</h3>
    ${rows ? `<ul class="map-places-list">${rows}</ul>` : '<p class="empty">No places yet.</p>'}
    <ul class="map-places-list"><li><button class="map-plrow" data-map-alerts="1" type="button">
      <span class="people-plg">${svg('notifications')}</span>
      <b>Place alerts</b>
      <span class="people-go">${svg('chevron_right')}</span></button></li></ul>
    ${lookPeopleHtml(st.lookPeople)}
    ${st.meHasFix ? `<div class="pacts">
      <button class="pact" data-map-here="1" type="button">${svg('place')}
        <span><b>Save where I am</b></span></button></div>` : ''}
    <p class="note">Press and hold the map to add a place anywhere.</p>
    <button class="map-close" data-map-cancel="1" type="button">Done</button>
  </div>`;
}

/**
 * PHOTOS & COLOURS: everybody whose photo and accent you may set — yourself,
 * and for an admin Vida and Miley too, without first finding them on the map.
 * `list`: [{ key, name, glyph, hue, pet, me }] from the rows' own `can_look`;
 * empty renders nothing.
 */
export function lookPeopleHtml(list) {
  if (!list || !list.length) return '';
  return `<h4 class="map-sub">Photos &amp; colours</h4>
    <ul class="map-places-list mi-people">${list.map((x) =>
    `<li><button class="map-plrow" data-map-lookfor="${esc(x.key)}" type="button">
      <span class="mi-whog${x.pet ? ' pet' : ''}" aria-hidden="true" style="--h:${esc(x.hue)}">${x.glyph}</span>
      <b>${esc(x.name)}${x.me ? '<s class="map-you">you</s>' : ''}${x.pet ? '<s class="map-you">pet</s>' : ''}</b>
      <span class="people-go">${svg('chevron_right')}</span></button></li>`).join('')}</ul>`;
}

/**
 * THE PLACE EDITOR: drop a pin, give it a name, pick an icon, done.
 *
 * The radius slider is gone, and so is the readout, the ladder in feet and
 * the coordinate line. Every place casa keeps is the same size, that size is
 * a sensible default nobody has to think about, and a number in feet is a
 * thing a non-technical person would have to learn before they could finish
 * naming their gym. The pin on the map behind this sheet IS the coordinate,
 * and it can be dragged.
 *
 * Rendered ONCE when it opens: the icon selection and the live pin are
 * updated in place afterwards, because re-rendering would throw away whatever
 * is half-typed in the name field.
 *
 * THE DEFAULT IS THE GENERIC PIN, never guessed from the typed name. A wrong
 * pre-selection is worse than a neutral one because nobody notices it, and
 * "Dad's Gym" would guess wrong either way.
 */
export function editorSheetHtml(e) {
  const chosen = e.icon || PLACE_DEFAULT;
  return `<div class="people-card-sheet">
    <h3>${e.id ? 'Edit place' : 'New place'}</h3>
    <label class="people-field"><em>Name</em>
      <input id="map-name" type="text" value="${esc(e.name || '')}" maxlength="40"
        placeholder="Work, Gym, School" autocomplete="off" enterkeyhint="done"></label>
    <div class="people-icons">${PLACE_KINDS.map(({ key, word, glyph }) => `
      <button class="people-ic${chosen === key ? ' on' : ''}" data-map-icon="${key}" type="button">
        ${svg(glyph)}<s>${word}</s></button>`).join('')}</div>
    <p class="people-coord">Drag the pin to move it.</p>
    <p class="people-err" id="map-err" hidden></p>
    <div class="acts">
      <button class="no" data-map-cancel="1" type="button">Cancel</button>
      <button class="yes" data-map-save="1" type="button">Save</button>
    </div>
    ${e.id && !e.mirrored ? '<button class="people-del" data-map-del="1" type="button">Delete this place</button>' : ''}
  </div>`;
}

/* The generic pin is load-bearing, not a leftover: it is what lets the set
   stay at eight without the picker ever being a dead end. Somebody saving a
   one-off spot gets a pin and a typed name, and the NAME is what carries the
   meaning — the icon only has to be recognisable in a list. */
const PLACE_DEFAULT = 'other';

/* ------------------------------------------------------------ the loader */

let leafletLoading = null;

/**
 * Leaflet 1.9.4, vendored. No CDN, ever — and no image assets either: every
 * marker here is a divIcon and every circle is SVG, so the three
 * `url(images/…)` rules in leaflet.css are never reached (and are neutralised
 * in styles.css anyway).
 *
 * The bundle is UMD, so it is a classic script tag that defines window.L
 * rather than an ES import. Both files are lazy: Home should not pay 160 KB
 * for a tab nobody opened.
 */
function loadLeaflet() {
  if (typeof window !== 'undefined' && window.L) return Promise.resolve(window.L);
  if (leafletLoading) return leafletLoading;
  leafletLoading = new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = '/assets/vendor/leaflet.css?v=132';
    const js = document.createElement('script');
    js.src = '/assets/vendor/leaflet.js?v=132';
    let pending = 2;
    const done = () => { if (--pending === 0) (window.L ? resolve(window.L) : reject(new Error('leaflet defined no L'))); };
    css.onload = done;
    css.onerror = done;                       // a missing stylesheet is ugly, not fatal
    js.onload = done;
    js.onerror = () => reject(new Error('leaflet failed to load'));
    document.head.append(css, js);
  });
  return leafletLoading;
}

/* --------------------------------------------------------- the controller */

/**
 * How much of the dock is left on screen when it is tucked away. Never zero:
 * the way back has to stay reachable.
 *
 * It is here AND in `styles.css` (the `tuck` transform) because one is a
 * paint and the other is the number `fitBounds` pads by. The tab bar's own
 * height is CSS only — `--tabh` — because nothing in here measures against
 * it; the dock sits on top of the bar by rule, not by arithmetic.
 */
const TUCK_PX = 30;

/**
 * The whole tab, as one object. app.js holds the route and the tab button and
 * calls show/hide/onState; nothing else about the Map tab lives over there.
 *
 * deps: { host, api, apiJson, banner, confirmSheet, me, visible, go, onDenied }
 */
/** Fallback poll while nobody / somebody on the map is moving (docs/live-tracking.md). */
export const POLL_MS = 20_000;
export const POLL_MOVING_MS = 5_000;
/** casa's push is coalesced server-side; the browser only debounces a burst of frames. */
export const PUSH_DEBOUNCE_MS = 100;

export function createMapTab(deps) {
  const { host, api, apiJson, banner, confirmSheet, me, visible, go, onDenied } = deps;
  /* Scoped to this tab's own host, not the whole document: the live app has
     exactly one of these, so a document-wide lookup worked right up until a
     second instance existed (a design harness rendering two states side by
     side), at which point the second one silently painted into the first
     one's shell. Falling back to the document keeps it working if the host is
     somehow not an ancestor. */
  const $id = (id) => host()?.querySelector(`#${id}`) || document.getElementById(id);

  const st = {
    people: null, asof: 0, staleSec: 0, places: [], placesLoaded: false,
    /* Readings the server would not accept, over its own rolling day. Null
       until a payload says otherwise — an older server that does not send it
       must read as "nothing refused", never as a fault. */
    refused: null,
    err: null, denied: false, now: Date.now(),
    /* The browser's own knowledge that the last poll failed. It must survive
       a byte-identical payload and clear on the first success. */
    offline: false,
    key: null, day: peopleToday(), tl: null, tlFor: null, tlErr: null,
    /* The selected trip's KEY (its departure time), never its index — see
       tripKey(). Null is the whole day. */
    trip: null,
    detent: 'rest', peek: 0,
    /* The rest-state frame (§2.5): 'pair' = partner + Miley + Home, 'all' =
       everyone (Recenter tapped twice). `moved` = the reader has panned or
       pinched since casa last framed the map; `lastFit` lets the frame be
       redone once the dock has settled to its real height. `more` = the More
       sheet is open; `expanded` = the place whose grouped marker was tapped
       open. */
    frame: 'pair', moved: false, lastFit: null, more: false, expanded: null,
    /* Follow is only ever entered by an explicit tap and is cancelled by any
       pan. See `wireMap`. */
    follow: false,
    /* Who is open and the map as it was before (map-select.js). `card` is the
       sheet's detent for an open person: 'peek' (the top line) or 'full'. */
    sel: createSelection(), card: 'peek',
    asking: null, failed: null, askedOnOpen: false,
    /* Live location, this phone. `shell` is the app's own answer and stays
       null in a browser, which is what keeps the control off the card there
       — absent rather than present and broken. */
    collector: { shell: null, state: null, busy: false, asked: false },
    sheet: null, edit: null,
    /* The look chooser: the accent colours (fetched once, on first open) and
       the draft being edited, or null when the sheet is shut. */
    accents: null, lookEdit: null,
    built: false, timer: 0, bump: 0, fitFor: null, hasView: false,
    L: null, map: null, tiles: null, mapErr: null,
    marks: new Map(), circles: new Map(), labels: new Map(),
    routes: [], routeSig: '', dots: [], stop: null, noLoc: null,
    /* Live tracking (web/assets/pin-motion.js, docs/live-tracking.md): one
       motion track per person, the animation frame, the trail's live tail
       and the route cut-off the trail is clipped to. */
    motion: createMotion(), raf: 0, tail: null, cut: null,
    editMark: null, editCircle: null, press: null, ro: null, drag: null,
  };

  // Anyone who can open this tab can name a place — the owner's own call,
  // 2026-11-28. The server agrees: place writes follow the `people` surface
  // rather than a role, so there is nothing here to keep in step with it.
  const canEdit = () => !!me();

  /* Notes between people ("Thinking of you"): web/assets/map-messages.js. */
  const msgs = createMessages({ api, apiJson, banner, paint: () => paint(), people: () => st.people });
  /* Find Miley now (live tracking, buzzer, light): web/assets/pet-find.js. */
  const find = createFind({ api, apiJson, paint: () => paint() });
  /* On my way + heading-home lock-screen activity opt-in: web/assets/on-my-way.js. */
  const liveShare = createLiveShare({ api, apiJson, banner, paint: () => paint(), people: () => st.people });

  /**
   * Which row is the signed-in person.
   *
   * `is_me` is set server-side from the session, so this file does not have
   * to work out that a casa username and a person key refer to the same
   * human. An earlier pass matched the username against the key and then
   * against a first name, which held only for as long as nobody's casa login
   * differed from their name.
   */
  const mePerson = () => (st.people || []).find((p) => p.is_me === true) || null;
  /** Everybody whose look this session may set (the server's `can_look`), you first. */
  const lookPeople = () => {
    const ps = (st.people || []).filter((p) => p.can_look);
    return [...ps.filter((p) => p.is_me), ...ps.filter((p) => !p.is_me)];
  };

  const view = () => {
    const all = st.people || [];
    const ini = peopleInitials(all);
    return {
      ...st,
      canEdit: canEdit(),
      meHasFix: !!(canEdit() && mePerson() && hasFix(mePerson())),
      lookPeople: lookPeople().map((p) => ({
        key: p.key, name: p.name, pet: isPet(p), me: !!p.is_me, glyph: glyphHtml(p, ini.get(p.key) || '?'),
        hue: hueOf(p, all.findIndex((x) => x.key === p.key)),
      })),
    };
  };

  /* ---------------------------------------------------------- fetching -- */

  async function load() {
    /* Places are fetched beside people, not after them: on a phone the second
       round trip was the last thing between the first paint and the pins. */
    const placesP = st.placesLoaded ? null : apiJson('/api/v1/places').then((d) => d, () => null);
    try {
      const d = await apiJson('/api/v1/people');
      st.people = (d.people || []).map((p) => ({
        /* `kind` and `locate` are served; defaulted here only so a payload
           from an older server renders as people with nothing to ask rather
           than as undefined. Never guessed from a name. */
        kind: 'person', locate: false, ...p,
      }));
      st.asof = d.asof_ms || Date.now();
      feedMotion(d.asof_ms);
      st.staleSec = d.stale_sec || st.staleSec;
      st.refused = d.refused || null;
      /* The two of you within ~100 m on fresh fixes (src/together.ts), or null. */
      st.couple = d.couple && Array.isArray(d.couple.keys) && num(d.couple.lat) != null && num(d.couple.lon) != null ? d.couple : null;
      st.presenceFault = d.presence_fault || null;
      st.funPrefs = d.fun_prefs || null;
      st.err = null;
      st.offline = false;
    } catch (err) {
      // 404 is the house's "not for you". Hide the tab rather than show a
      // broken one; a 403 would have confirmed the thing exists.
      if (/404/.test(err.message)) { st.denied = true; onDenied?.(); return; }
      st.err = st.people ? null : 'The map is unavailable right now.';
      /* The last payload stays on screen and the ages keep counting up. That
         is what the fault bar is for, and it is why `paint()` has to run on
         this path too — an age frozen at "12 min ago" while twenty minutes
         pass is precisely the lie this tab exists to prevent. */
      if (st.people) st.offline = true;
    }
    const placesD = await placesP;
    if (placesP) {
      if (placesD) { st.places = sortPlaces(placesD.places || []); st.placesLoaded = true; }
      else st.places = [];
    }
    if (st.key) await loadTimeline();
    paint();
    cheer();
    askOnOpen();
  }

  /* --------------------------------------------------------- live motion -- */

  const reducedMotion = () => {
    try { return !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
  };

  /**
   * Hand every person's live fixes to their motion track. A person with no
   * live fixes (parked, a tracker, paused, an older server) is fed their row
   * position, which the track draws exactly. Server minus browser clock is
   * the skew, so playback runs on the clock the fixes were stamped with.
   */
  function feedMotion(asof) {
    const now = Date.now();
    const skew = Number.isFinite(asof) ? asof - now : 0;
    const keys = new Set();
    for (const p of st.people || []) {
      if (!hasFix(p)) continue;
      keys.add(p.key);
      const live = !p.paused && Array.isArray(p.live_fixes) ? p.live_fixes : [];
      st.motion.push(p.key, live, { now, skew, reduced: reducedMotion(), fallback: p });
    }
    st.motion.keep(keys);
    wake();
  }

  /** Where to draw `p` right now: the animated spot, else the row's own. */
  const shownLL = (p) => {
    const m = st.motion.shown(p.key);
    return m ? [m.lat, m.lon] : [p.lat, p.lon];
  };

  /** The map as it is now, for putting it back later. */
  const cameraNow = () => {
    if (!st.map || !st.hasView) return null;
    const c = st.map.getCenter();
    return { lat: c.lat, lon: c.lng, zoom: st.map.getZoom() };
  };

  /**
   * QUIET FOLLOW. While a card is open the map keeps the person in the part of
   * the map that can be seen (above the sheet, left of the buttons), but only
   * when they have walked out of it — it never re-centres a person who is
   * already in view. Any finger on the map ends it (wireMap), with no label.
   */
  function followNudge(ll, animate) {
    if (!st.map || !ll) return;
    const size = st.map.getSize();
    const pad = framePad();
    const box = { left: 24, top: Math.max(0, pad.tl[1] - 20), right: size.x - 24, bottom: size.y - pad.br[1] + 10 };
    if (!needsNudge(st.map.latLngToContainerPoint(ll), box)) return;
    const z = st.map.getZoom();
    const vis = { x: (pad.tl[0] + size.x - pad.br[0]) / 2, y: (pad.tl[1] + size.y - pad.br[1]) / 2 };
    const to = st.map.unproject(st.map.project(ll, z).add([size.x / 2 - vis.x, size.y / 2 - vis.y]), z);
    st.map.panTo(to, animate ? { animate: true, duration: 0.4 } : { animate: false });
  }

  /** Close the open card the way a swipe does: slide it away, then go back to the map. */
  function closeCard() {
    if (!st.key) return;
    const dock = $id('map-dock');
    if (!dock || reducedMotion() || st.leaving) { st.leaving = false; go('map'); return; }
    st.leaving = true;
    dock.classList.add('leaving');
    setTimeout(() => {
      st.leaving = false;
      dock.classList.remove('leaving');
      dock.style.transform = '';
      go('map');
    }, 190);
  }

  /** Anyone moving on the map (fresh, not paused, a speed of 1 m/s or more). */
  const anyMoving = () => (st.people || []).some((p) => !p.paused && !p.stale && Number(p.speed_mps) >= 1);

  /** Start the animation loop if anything has motion left in it. */
  function wake() {
    if (st.raf || !st.map || reducedMotion()) return;
    if (typeof requestAnimationFrame !== 'function') return;
    st.raf = requestAnimationFrame(tick);
  }

  /**
   * ONE FRAME. Moves existing markers in place (setLatLng, never a rebuild),
   * stretches the trail's live tail to the pin, and pans with a followed
   * person. Stops itself when the tab or page is hidden or nothing is moving;
   * the next payload wakes it.
   */
  function tick() {
    st.raf = 0;
    if (!st.map || !visible() || (typeof document !== 'undefined' && document.hidden)) return;
    const now = Date.now();
    for (const [key, m] of st.marks) {
      if (key.startsWith('group:')) continue;
      const p = st.motion.frame(key, now);
      if (p) m.setLatLng([p.lat, p.lon]);
    }
    liveTrail();
    if (st.follow && st.key) {
      const p = st.motion.shown(st.key);
      if (p) followNudge([p.lat, p.lon], false);
    }
    if (st.motion.active(now)) st.raf = requestAnimationFrame(tick);
  }

  /**
   * The trail is clipped at the pin: the day's route is drawn up to the
   * newest fix the pin has reached, and a live tail runs from there to the
   * pin, so the line never runs ahead of the person or lags behind them.
   */
  function liveTrail() {
    const L = st.L;
    if (!L || !st.map) return;
    const live = st.key && st.day === peopleToday() ? st.motion.vt(st.key) : null;
    const pin = live !== null ? st.motion.shown(st.key) : null;
    const track = (st.tl?.track || []).filter((t) => num(t.lat) != null);
    const upto = live === null ? null : track.filter((t) => t.ts <= live).length;
    if (upto !== st.cut) { st.cut = upto; syncRoutes(L); }
    const last = upto ? track[upto - 1] : null;
    if (!pin || !last || upto === track.length && !(live > last.ts)) {
      if (st.tail) { st.tail.remove(); st.tail = null; }
      return;
    }
    const ll = [[last.lat, last.lon], [pin.lat, pin.lon]];
    if (!st.tail) st.tail = L.polyline(ll, { className: 'map-route trail-tail', interactive: false }).addTo(st.map);
    else st.tail.setLatLngs(ll);
  }

  /* HOMECOMINGS: a burst and a toast, once per arrival per browser, while
     the map is on screen and only if this viewer has them on (fun-view.js). */
  function cheer() {
    if (!visible() || !st.people) return;
    const seen = loadSeen();
    const due = cheersDue(st.people, st.funPrefs, seen);
    if (!due.length) return;
    due.forEach((p, i) => {
      seen.add(`${p.key}@${p.fun.homecoming.at_ms}`);
      setTimeout(() => burst(host(), toastText(p, Number(p.fun.homecoming.at_ms) % 3)), i * 1600);
    });
    saveSeen(seen);
  }

  /* Clear somebody's status: yourself, or anybody for an admin (`can_clear_status`). */
  async function clearStatus(key) {
    const r = await api(`/api/v1/people/${encodeURIComponent(key)}/status`, { method: 'DELETE' });
    if (!r.ok) { banner(r.status === 403 ? 'Only they or an admin can clear that.' : 'Couldn’t clear the status.'); return; }
    st.people = (st.people || []).map((p) => (p.key === key && p.fun ? { ...p, fun: { ...p.fun, status: null } } : p));
    paint();
    banner('Status cleared.', 'ok');
  }

  async function loadTimeline() {
    const want = `${st.key}@${st.day}`;
    const live = st.day === peopleToday();
    if (st.tlFor === want && !live) return;
    try {
      const d = await apiJson(`/api/v1/people/${encodeURIComponent(st.key)}/timeline?day=${encodeURIComponent(st.day)}`);
      if (`${st.key}@${st.day}` !== want) return;           // scrubbed away mid-fetch
      st.tl = d; st.tlFor = want; st.tlErr = null;
    } catch (err) {
      if (st.tlFor === want) return;                         // keep what is on screen
      st.tl = null;
      st.tlErr = /404/.test(err.message) ? 'That person is not on your map.' : 'That day could not be loaded.';
    }
  }

  const sortPlaces = (ps) => ps.slice().sort((a, b) => (a.id === 'home' ? -1 : b.id === 'home' ? 1
    : String(a.name).localeCompare(String(b.name))));

  /* ------------------------------------------- live location, this phone */

  const bridge = () => window.webkit?.messageHandlers?.casa || null;

  /**
   * What the app says about itself, or null when there is no app asking.
   *
   * Always asked, never remembered: the pass can be discarded between one
   * look and the next, and a stale "yes" is the answer that would have the
   * server keep a dead one alive. Null on silence, which reads as "not the
   * app" everywhere it is used — the safe direction, since the alternative
   * asks the server to issue something with nowhere to put it.
   */
  const shellStatus = () => new Promise((resolve) => {
    const b = bridge();
    if (!b) return resolve(null);
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      removeEventListener('casa:collector', finish);
      clearTimeout(timer);
      resolve(window.casaCollector || null);
    };
    addEventListener('casa:collector', finish);
    const timer = setTimeout(finish, 1200);
    try { b.postMessage({ type: 'collectorStatus' }); } catch { finish(); }
  });

  /** Read the app's state once, when a person's own card is first opened. */
  async function readCollector() {
    if (st.collector.asked || !bridge()) return;
    st.collector.asked = true;
    const s = await shellStatus();
    if (!s) return;                      // a browser: the control stays away
    st.collector.shell = s;
    /* An app that already holds one and has the permission is already on, and
       must say so without being tapped. */
    if (s.has_credential === true) {
      st.collector.state = collectorStepFor(s.authorization) ? 'permission' : 'on';
    }
    paint();
  }

  /** The tap. One request, one hand-down, and then the app is asked again. */
  async function turnOnLive(reconnect = false) {
    if (st.collector.busy) return;
    st.collector.busy = true;
    paint();
    const out = await enrolCollector({
      bridge: bridge(),
      apiJson,
      shellStatus,
      origin: location.origin,
      places: st.places,
      deviceToken: window.casaDeviceToken,
      deviceName: window.casaDeviceName,
      reconnect,
    });
    st.collector.busy = false;
    st.collector.state = out.state === 'unavailable' ? null : out.state;
    // Keep the card's own view of the app current, whatever happened.
    st.collector.shell = (await shellStatus()) || st.collector.shell;
    paint();
  }

  /* -------------------------------------------- asking a phone to report */

  /**
   * ASK ONE PHONE. One word of UI, and the honest version of it.
   *
   * In flight the pill says "Asking…" with the OLD AGE STILL SHOWING,
   * because asking a phone is not the same as it having answered — the
   * optimistic version of this is the exact bug the tab exists to avoid. If
   * nothing comes back it is one line, with no causes enumerated: the
   * position on the row is still the one casa has, which the row already
   * says.
   *
   * The server enforces the limits; the browser's own guard here is a
   * courtesy that keeps a double tap from drawing a 429.
   */
  async function ask(key, { quiet = false } = {}) {
    if (st.asking) return false;
    const p = (st.people || []).find((x) => x.key === key);
    if (!p || !canAsk(p)) return false;
    st.asking = key;
    st.failed = null;
    paint();
    let ok = false;
    try {
      const r = await api(`/api/v1/people/${encodeURIComponent(key)}/locate`, { method: 'POST' });
      ok = r.status === 202;
    } catch { ok = false; }
    st.asking = null;
    /* An auto-ask the person did not make must not report its own failure —
       a rate-limited one in particular is the limiter working, not a fault. */
    st.failed = ok || quiet ? null : key;
    paint();
    /* The answer arrives through HA's normal state path, so there is nothing
       to wait for here: the 20-second poll and the live state hook are what
       bring the new position in. */
    return ok;
  }

  /**
   * On opening the tab, ask anyone casa has not heard from in five minutes.
   *
   * Sequential and stop-on-refusal, on purpose. The household floor is 20
   * seconds, so a three-person list cannot be asked all at once however the
   * loop is written; firing requests this code already knows will be refused
   * would be noise in the audit log for no gain. The first eligible phone is
   * asked, and the rest are left to the Ask on their own row — which is a tap
   * the person makes, twenty seconds later, and which will succeed.
   *
   * NEVER ON A TIMER. Every request this tab makes is the answer to something
   * somebody did: opening the tab, pulling the list down, or tapping Ask.
   */
  async function askOnOpen() {
    if (st.askedOnOpen || !st.people) return;
    st.askedOnOpen = true;
    const now = Date.now();
    const eligible = (st.people || [])
      .filter((p) => canAsk(p) && (num(p.last_ms) == null || now - Number(p.last_ms) > 300_000))
      .sort((a, b) => (num(a.last_ms) ?? 0) - (num(b.last_ms) ?? 0));
    for (const p of eligible) {
      if (await ask(p.key, { quiet: true })) break;
    }
  }

  /* ------------------------------------------------------------ painting */

  function paint() {
    if (!st.built) return;
    st.now = Date.now();
    const handle = $id('map-handle'), scroll = $id('map-scroll');
    if (!handle || !scroll) return;
    const v = view();
    const root = host();
    root.dataset.detent = st.detent;
    root.dataset.card = st.key ? (st.card === 'full' || st.trip != null || st.stop != null ? 'full' : 'peek') : '';

    const sel = (st.people || []).find((p) => p.key === st.key) || null;
    handle.innerHTML = mapHandleHtml(v);
    let onTrip = false;
    if (sel) {
      const rows = st.tl
        ? tripRows(peopleSplitTail(st.tl.visits || [], sel, st.day, st.now),
          (st.tl.track || []).filter((t) => num(t.lat) != null), st.now, { truncated: !!st.tl.truncated })
        : [];
      const open = rows[rows.length - 1];
      const moving = (!!open && open.kind === 'journey' && open.v.left_ms == null) || liveSpeedMps(sel, st.now) != null;
      /* A trip on screen is the whole subject: the person's own buttons wait
         behind "Whole day" so the card stays short and the route gets the
         phone. */
      onTrip = tripNav(rows, st.trip).at >= 0
        || (st.stop != null && rows.some((r) => tripKey(r.v) === st.stop && stopTarget(r, st.places)));
      msgs.beforePaint(scroll);
      scroll.innerHTML = (onTrip ? '' : msgs.html(sel) + find.html(sel) + liveShare.html(sel) + funCardHtml(sel) + personActsHtml(sel, v, moving)) + dayHtml(v);
      msgs.afterPaint(scroll);
    } else if (st.err) {
      scroll.innerHTML = `<p class="empty">${esc(st.err)}</p>`;
    } else if (!st.people) {
      scroll.innerHTML = '<p class="empty">loading…</p>';
    } else {
      scroll.innerHTML = dockListHtml(v);
    }

    /*
     * The fault bar takes the CENTRE SLOT of the map chrome. The
     * attribution never moves up into that row — a licence notice must not be
     * the thing that collides with a fault.
     */
    const bar = $id('map-faultbar');
    const fault = faultOf(v);
    if (bar) {
      bar.hidden = !fault;
      if (fault) bar.innerHTML = `<i></i><s>${esc(fault)}</s>`;
    }
    const more = $id('map-more');
    if (more) {
      more.hidden = !st.more;
      host().querySelector('[data-map-more]')?.setAttribute('aria-expanded', st.more ? 'true' : 'false');
    }

    const sheet = $id('map-sheet');
    if (sheet && !st.edit && !st.lookEdit) {
      sheet.classList.remove('mi-open');
      sheet.hidden = st.sheet !== 'places';
      sheet.innerHTML = st.sheet === 'places' ? placesSheetHtml(v) : '';
    }

    measure();
    syncMap();
  }

  function note(msg) {
    const n = $id('map-note');
    if (!n) return;
    n.textContent = msg || '';
    n.hidden = !msg;
  }

  /**
   * `--peek` — HOW MUCH OF THE DOCK IS SHOWING — is measured, not declared.
   *
   * The dock's height is `auto` with a max, so no CSS rule knows the number,
   * and three things read it: the floating button, the attribution and
   * `fitBounds`'s bottom padding. Two traps live here. A `ResizeObserver`
   * fires AFTER the first paint, so the map must be framed from the measured
   * value rather than from a guess; and a re-measure must not itself trigger
   * a re-frame, or a list that grows by one row snatches the map — which is
   * why this only ever writes a custom property and never calls `fitTo`.
   */
  function measure() {
    const dock = $id('map-dock');
    const root = host();
    if (!dock || !root) return 0;
    /* On a desktop the dock is a column BESIDE the map (desktop.css sets
       --dock-beside), so it covers none of it: nothing to ride over, nothing
       to pad the framing for. */
    if (getComputedStyle(root).getPropertyValue('--dock-beside').trim() === '1') {
      st.peek = 0;
      root.style.setProperty('--peek', '0px');
      root.dataset.tall = '';
      return 0;
    }
    let h = st.detent === 'tuck' ? TUCK_PX : Math.round(dock.getBoundingClientRect().height);
    /* A person's card starts as a peek: the grabber and the top lines only.
       The rest slides up with a drag (translate3d, no re-layout). */
    const handle = $id('map-handle');
    if (st.key && root.dataset.card === 'peek' && handle && h) {
      const vis = Math.round(handle.getBoundingClientRect().bottom - dock.getBoundingClientRect().top + 8);
      dock.style.setProperty('--dock-hide', `${Math.max(0, h - vis)}px`);
      h = Math.min(h, vis);
    } else dock.style.removeProperty('--dock-hide');
    if (!h) return st.peek;
    st.peek = h;
    root.style.setProperty('--peek', `${h}px`);
    /* THE ONE RE-FRAME A MEASURE MAY CAUSE: the dock settling to its real
       height just after casa framed the map (rows and the pair line lay out
       after the first paint). Only within moments of that frame, only if the
       reader has not touched the map since, and only for a real change — so
       a list growing by a row later still never snatches the map. */
    const lf = st.lastFit;
    if (lf && !st.moved && Date.now() - lf.at < 2500 && Math.abs(lf.peek - h) > 6 && st.L && st.map) {
      st.lastFit = null;
      requestAnimationFrame(() => { if (!st.moved) fitTo(st.L, lf.pts); });
    }
    /* At the dock's tallest the floating control stands down. The attribution
       does not — it is a licence requirement. */
    root.dataset.tall = h > window.innerHeight * 0.55 ? '1' : '';
    return h;
  }

  function watchDock() {
    if (st.ro || typeof ResizeObserver === 'undefined') return;
    const dock = $id('map-dock');
    if (!dock) return;
    st.ro = new ResizeObserver(() => measure());
    st.ro.observe(dock);
  }

  /* ----------------------------------------------------------- the map -- */

  async function syncMap() {
    const el = $id('map-stage');
    if (!el || st.mapErr) return;
    let L = st.L;
    if (!L) {
      try { L = st.L = await loadLeaflet(); }
      catch { st.mapErr = true; note('The map could not load.'); return; }
      if (!$id('map-stage')) return;
    }
    if (!st.map) {
      st.map = L.map(el, {
        attributionControl: false,        // ours is in the shell, and links nowhere
        zoomControl: false,               // a phone pinches
        minZoom: 3, maxZoom: 19, zoomSnap: 0.5,
        /* Pinch, pan and inertia are exactly why Leaflet is vendored rather
           than hand-rolled. All three are Leaflet defaults; they are named
           here so nobody switches them off tidying up. */
        touchZoom: true, dragging: true, inertia: true, tapHold: true,
      });
      st.base = readBase();
      /* A coarse underlay plus the sharp layer, loading during a pan and one
         ring beyond the screen, so panning and pinching never show grey
         (map-tiles.js attachBase). A failed tile is said, not hidden. */
      st.baseLayers = attachBase(L, st.map, TILE_URLS[st.base], `people-tile ${st.base}`, ATTRS[st.base],
        (msg) => { st.tileFault = msg; note(msg); });
      st.tiles = st.baseLayers.main;
      /* Street names over satellite only when zoomed right in (map-tiles.js). */
      st.satLabels = attachLabels(L, st.map, () => st.base);
      wireMap(L);
      find.setMap(L, st.map);
    }
    paintBase();
    /* The stage is `position:absolute; inset:0` inside a `.view` that is
       `display:none` while another tab is up, so Leaflet can still have
       measured it at 0×0. Only re-measure when there is something to
       measure — telling it the map is 0 px wide helps nobody.
       The good news of full-bleed: the map's size does NOT change when the
       dock moves, so there is no invalidate-per-frame during a drag. */
    if (el.clientWidth && st.map.getSize().x !== el.clientWidth) st.map.invalidateSize({ animate: false });

    const people = mapPeople(st.people, hasFix);
    /* Everyone stays on the map; the open person is only marked (.sel). */
    const shown = people;
    const subject = st.key ? people.filter((p) => p.key === st.key) : people;
    const hues = new Map((st.people || []).map((p, i) => [p.key, hueOf(p, i)]));
    const ini = peopleInitials(st.people || []);

    /* Nothing has a position and there is not even a place to centre on, so
       there is no view to set yet — Leaflet refuses a marker without one, and
       it loads no tiles until it has one either. */
    const pts = collect(subject);
    if (!st.hasView && !pts.length) { note('Waiting for a position.'); return; }
    note(st.tileFault || '');

    /*
     * The map re-frames itself when the PAGE changes — the list to a person,
     * one day to another, one trip to another, or the Show-everyone button —
     * and never otherwise. An earlier pass keyed this off the number of
     * points too, which looked tidier and meant a fix arriving mid-pan
     * snatched the map back; a map that moves under your finger is worse than
     * one that needs a tap to re-centre.
     *
     * FOLLOW is the single exception, and it is the only thing on this page
     * allowed to move the map on its own: it is entered only by an explicit
     * tap, it is always labelled while active, and any pan cancels it.
     *
     * It happens BEFORE the layers go on, because Leaflet's SVG renderer
     * sizes its canvas from the bounds it had when the first vector was
     * added — pan after that and the paths are drawn in correct layer
     * coordinates and then clipped away by a stale viewBox: present in the
     * DOM, invisible on screen.
     */
    const fitFor = `${st.key || st.frame}@${st.key ? st.day : ''}@${st.trip ?? ''}@${st.stop ?? ''}`;
    if (pts.length && (!st.hasView || st.fitFor !== fitFor)) { fitTo(L, pts); st.fitFor = fitFor; }
    /* Once the first view has painted, warm the zoom-16 view around each
       person and Home: the view a tap on a pin opens (map-tiles.js). */
    if (st.hasView && !st.warmed) {
      st.warmed = true;
      const home = (st.places || []).find((p) => p.id === 'home');
      const spots = people.map((p) => [p.lat, p.lon]).concat(home ? [[home.lat, home.lon]] : []);
      const sz = st.map.getSize();
      whenSettled(st.tiles, () => warmAround(TILE_URLS[st.base], spots, { w: sz.x, h: sz.y }));
    }
    else if (st.follow && st.key && subject.length === 1) followNudge(subject[0], true);

    st.groups = groupsOf(shown);
    syncPlaces(L);
    syncRoutes(L);
    syncMarks(L, shown, hues, ini);
    syncEditLayers(L);
    liveTrail();
    wake();
  }

  /** Reflect the chosen base layer in the button and the credit. */
  function paintBase() {
    const b = st.base || readBase();
    const btn = $id('map-layer');
    if (btn) {
      btn.setAttribute('aria-pressed', b === 'sat' ? 'true' : 'false');
      btn.setAttribute('aria-label', b === 'sat' ? 'Switch to map view' : 'Switch to satellite view');
    }
    const a = $id('map-attr');
    if (a) a.textContent = ATTRS[b];
    const stage = $id('map-stage');
    if (stage) stage.dataset.base = b;
  }

  /** Swap the tile layer between map and satellite and remember the choice. */
  function setBase(b) {
    st.base = b;
    try { localStorage.setItem(BASE_KEY, b); } catch { /* private mode: lasts this visit */ }
    /* Not setUrl(): at a half zoom it asks for tiles like z=13.5, which do
       not exist, and the map goes grey (map-tiles.js swapTileUrl). */
    if (st.baseLayers) st.baseLayers.swap(TILE_URLS[b], `people-tile ${b}`, ATTRS[b]);
    st.satLabels?.sync();
    paintBase();
  }

  /** Everything the map should try to hold in view. */
  function collect(shown) {
    /* At rest the subject is the other person, Miley and Home (§2.5) — you
       know where you are. Recenter twice for everyone. */
    if (!st.key && st.frame === 'pair') {
      const partner = partnerOf(st.people);
      const subj = shown.filter((p) => p === partner || isPet(p));
      if (partner && subj.includes(partner)) {
        const pair = subj.map((p) => [p.lat, p.lon]);
        const home = (st.places || []).find((p) => p.id === 'home');
        if (home && num(home.lat) != null) pair.push([home.lat, home.lon]);
        return pair;
      }
    }
    const pts = shown.map((p) => [p.lat, p.lon]);
    if (st.key && st.tl) {
      /* A selected trip is the subject, so it is the frame. Otherwise the
         day's whole track is — not the dot, which would hide the line that
         explains it. */
      const open = selectedTrip();
      if (open) return open.pts.map((t) => [t.lat, t.lon]);
      const stop = selectedStop();
      if (stop) return [[stop.lat, stop.lon]];
      for (const t of st.tl.track || []) if (num(t.lat) != null) pts.push([t.lat, t.lon]);
      for (const v of st.tl.visits || []) if (num(v.lat) != null) pts.push([v.lat, v.lon]);
    }
    if (!pts.length) {
      const home = (st.places || []).find((p) => p.id === 'home') || (st.places || [])[0];
      if (home) pts.push([home.lat, home.lon]);
    }
    return pts;
  }

  /**
   * WHAT COVERS THE MAP, measured: the top chrome (fault bar, follow pill),
   * the rail on the right and the dock at the bottom (or nothing, on a
   * desktop where the dock sits beside the map). Plus room for the pin
   * itself — a 44 px glyph above the coordinate and its label below it —
   * so the subject is framed in the part of the map that can be seen.
   */
  function framePad() {
    const stage = $id('map-stage');
    const r = stage && stage.getBoundingClientRect();
    const fallback = { tl: [30, 60], br: [70, Math.max(TUCK_PX, st.peek) + 40] };
    if (!r || !r.width || !r.height) return fallback;
    const seen = (el) => {
      if (!el || el.hidden || el.offsetParent === null) return null;
      const b = el.getBoundingClientRect();
      return b.width && b.height && b.bottom > r.top && b.top < r.bottom && b.right > r.left && b.left < r.right ? b : null;
    };
    let top = 0;
    for (const c of host().querySelector('.map-top')?.children || []) { const b = seen(c); if (b) top = Math.max(top, b.bottom - r.top); }
    const acts = seen(host().querySelector('.map-acts'));
    const right = acts ? r.right - acts.left : 0;
    const dock = seen($id('map-dock'));
    /* A peeking card is measured, not read off the box mid-slide. */
    const bottom = dock && host().dataset.card === 'peek' && st.peek
      ? (parseFloat(getComputedStyle($id('map-dock')).bottom) || 0) + st.peek
      : dock ? r.bottom - dock.top : 0;
    /* Sideways the LABEL is the wide part ("Vida · 38 mph · now", centred
       under the glyph), so the side insets leave room for half of one. */
    return { tl: [72, top + 12 + 44], br: [Math.max(72, right + 12 + 72), bottom + 12 + 22] };
  }

  function fitTo(L, pts) {
    if (!pts.length) return;
    /* The dock covers the bottom of the map and the rail the right, so the
       subject has to be framed in the part that is still visible — the
       partner under the rail was a bug (docs/map-review.md §4.1). */
    const pad = framePad();
    if (pts.length === 1) {
      /* An open card keeps the neighbours in sight: no closer than 14. */
      st.map.setView(pts[0], st.hasView ? Math.max(st.map.getZoom(), st.key ? 14 : 15) : 16);
      /* setView has no padding, so the centre is shifted by half the
         difference between opposite insets instead. Folded into the view
         change rather than applied afterwards with panBy(), for the
         stale-viewBox reason above. */
      const z = st.map.getZoom();
      const shift = [(pad.br[0] - pad.tl[0]) / 2, (pad.br[1] - pad.tl[1]) / 2];
      st.map.setView(st.map.unproject(st.map.project(pts[0], z).add(shift), z), z, { animate: false });
    } else {
      st.map.fitBounds(L.latLngBounds(pts), {
        paddingTopLeft: pad.tl, paddingBottomRight: pad.br, maxZoom: 16, animate: false,
      });
    }
    st.hasView = true;
    st.moved = false;
    st.lastFit = { pts, at: Date.now(), peek: st.peek };
  }

  /**
   * HOME IS DRAWN ONCE (§4.3). Two or more people (or Miley) with a recent fix
   * inside the same saved place become one marker at the place — its glyph,
   * their faces in a row, and one label, "Home · Vida, Miley" — instead of
   * three glyphs and three labels piled on the place pin. Tapping it fans
   * them out (the existing fan-out). Only on the list: a person's page shows
   * one person.
   */
  function groupsOf(people) {
    if (st.key) return [];
    const partner = partnerOf(st.people);
    const rank = (p) => (p === partner ? 0 : isPet(p) ? 1 : p.is_me ? 3 : 2);
    const by = new Map();
    for (const p of people) {
      if (!p.place_id || !isRecent(p) || p.paused || st.expanded === p.place_id) continue;
      if (!by.has(p.place_id)) by.set(p.place_id, []);
      by.get(p.place_id).push(p);
    }
    const out = [];
    /* Together (st.couple): the two of you drawn once, with a soft ring,
       unless a saved place already groups you. */
    const c = st.couple;
    const placed = new Set([...by.values()].filter((ps) => ps.length > 1).flat().map((p) => p.key));
    if (c && st.expanded !== 'couple' && !c.keys.some((k) => placed.has(k))) {
      const ps = c.keys.map((k) => people.find((p) => p.key === k)).filter(Boolean);
      if (ps.length === 2) out.push({ couple: true, place: { id: 'couple', name: 'Together', lat: c.lat, lon: c.lon }, ps: ps.sort((a, b) => rank(a) - rank(b)) });
    }
    for (const [id, ps] of by) {
      const place = (st.places || []).find((pl) => pl.id === id);
      if (ps.length < 2 || !place || num(place.lat) == null || num(place.lon) == null) continue;
      out.push({ place, ps: ps.slice().sort((a, b) => rank(a) - rank(b)) });
    }
    return out;
  }

  function groupHtml(g, hues, ini) {
    const names = g.ps.map((p) => (p.is_me ? 'you' : firstName(p)));
    const faces = g.ps.map((p) => `<i class="people-mk${isPet(p) ? ' pet' : ''} ${glyphKind(p)}" style="--h:${esc(hues.get(p.key) || HUES[0])}">${glyphHtml(p, ini.get(p.key) || '?')}</i>`).join('');
    const hue = hues.get(g.ps[0].key) || HUES[0];
    return `<span class="people-grp${g.couple ? ' couple' : ''}" data-mk-group="${esc(g.place.id)}" style="--n:${g.ps.length};--h:${esc(hue)}">`
      + (g.couple ? '' : `<em class="grp-pl" aria-hidden="true">${svg(badgeGlyph(g.place, placeGlyph))}</em>`) + `${faces}</span>`
      + `<s class="map-cuff grp" style="--h:${esc(hue)}"><b>${esc(g.place.name)}</b><span class="mk-age">${esc(names.join(', '))}</span></s>`;
  }

  /* `dx` shifts the drawing sideways without moving the marker's coordinate:
     how people standing at the same spot fan out (see fanOffsets). */
  /* A person's marker: a 44×44 box (the tap target), the glyph's foot — and
     its ground shadow — on the coordinate. */
  const divIcon = (L, html, dx = 0) => L.divIcon({ html, className: 'people-icon', iconSize: [44, 44], iconAnchor: [22 - dx, 40] });
  /* The place editor's draggable pin keeps its pin body: it marks a spot
     being chosen, not a person. */
  const placePinIcon = (L, html) => L.divIcon({ html, className: 'people-icon', iconSize: [34, 42], iconAnchor: [17, 42] });

  /** Screen-space overlap, re-measured on every sync and every zoom. */
  function offsetsFor(people) {
    if (!st.map || !st.hasView || people.length < 2) return new Map();
    try {
      return fanOffsets(people.map((p) => {
        const pt = st.map.latLngToLayerPoint(shownLL(p));
        return { key: p.key, x: pt.x, y: pt.y };
      }));
    } catch { return new Map(); }
  }

  function syncMarks(L, people, hues, ini) {
    st.lastMarks = [people, hues, ini];
    const want = new Set();
    const groups = st.groups || [];
    const inGroup = new Set(groups.flatMap((g) => g.ps.map((p) => p.key)));
    for (const g of groups) {
      const k = `group:${g.place.id}`;
      want.add(k);
      const html = groupHtml(g, hues, ini);
      const w = 44 + (g.ps.length - 1) * 26;
      const icon = () => L.divIcon({ html, className: 'people-icon', iconSize: [w, 44], iconAnchor: [w / 2, 40] });
      let m = st.marks.get(k);
      if (!m) {
        m = L.marker([g.place.lat, g.place.lon], { icon: icon(), keyboard: false, zIndexOffset: 650 });
        const id = g.place.id;
        m.on('click', () => { st.expanded = id; syncMap(); });
        m.addTo(st.map);
        st.marks.set(k, m);
      } else {
        m.setLatLng([g.place.lat, g.place.lon]);
        if (m._mapHtml !== html) m.setIcon(icon());
      }
      m._mapHtml = html;
    }
    people = people.filter((p) => !inGroup.has(p.key));
    const fan = offsetsFor(people);
    for (const p of people) {
      want.add(p.key);
      const f = fan.get(p.key) || { dx: 0, n: 1, rank: 0 };
      const dx = f.dx;
      const html = pinHtml(p, hues.get(p.key) || HUES[0], ini.get(p.key) || '?', st.now, st, f.n > 1, f.n > 1 && f.rank < f.n - 1);
      let m = st.marks.get(p.key);
      if (!m) {
        m = L.marker(shownLL(p), { icon: divIcon(L, html, dx), keyboard: false, zIndexOffset: 600 + f.rank });
        /* Tapping a pin selects that member, and selection IS follow. */
        m.on('click', () => select(p.key));
        m.addTo(st.map);
        st.marks.set(p.key, m);
      } else {
        /* The animated spot, not the raw fix: the frame loop owns the motion. */
        m.setLatLng(shownLL(p));
        m.setZIndexOffset(600 + f.rank);
        // setIcon rebuilds the element, so it only runs when the markup
        // actually changed — otherwise the age under every pin would rebuild
        // four pins a minute for nothing.
        if (m._mapHtml !== html || m._mapDx !== dx) m.setIcon(divIcon(L, html, dx));
      }
      m._mapHtml = html;
      m._mapDx = dx;
    }
    for (const [k, m] of [...st.marks]) if (!want.has(k)) { m.remove(); st.marks.delete(k); }
  }

  /** Places are on the map at all times: a geofence you can see, not guess. */
  function syncPlaces(L) {
    const want = new Set();
    for (const pl of st.places || []) {
      if (num(pl.lat) == null || num(pl.lon) == null) continue;
      want.add(pl.id);
      const ll = [pl.lat, pl.lon];
      const r = Math.max(10, Number(pl.radius_m) || PLACE_RADIUS_M);
      const editing = st.edit && st.edit.id === pl.id;
      let c = st.circles.get(pl.id);
      if (!c) {
        c = L.circle(ll, { radius: r, className: 'people-place', interactive: canEdit() }).addTo(st.map);
        if (canEdit()) c.on('click', () => openEditor(pl.id));
        st.circles.set(pl.id, c);
      } else { c.setLatLng(ll); c.setRadius(r); }
      // The editor draws its own bright circle; hide the quiet one under it.
      // Via the class, not setStyle: Leaflet only applies `className` when it
      // first builds the path, and setStyle would write `undefined` into the
      // stroke-opacity attribute on the way back.
      c.getElement?.()?.classList.toggle('editing', !!editing);

      /* THE ICON IS THE MAP PIN. The chosen glyph marks the place here, not
         only in the editor and the list — if it changed a row and nothing
         else it would not be worth having. */
      /* Somebody (or a group) is drawn here with a label of their own: the
         place's name would sit right under it (§4.3), and their row says
         where they are, so the place pin stands aside. */
      const grouped = (st.groups || []).some((g) => g.place.id === pl.id)
        || (!st.key && (st.people || []).some((p) => p.place_id === pl.id && hasFix(p) && isRecent(p)));
      const html = `<i class="people-pl${editing ? ' editing' : ''}${grouped && !editing ? ' grouped' : ''}"><span class="people-plg">${
        svg(badgeGlyph(pl, placeGlyph))}</span><b>${esc(pl.name)}</b></i>`;
      let lab = st.labels.get(pl.id);
      if (!lab) {
        lab = L.marker(ll, {
          icon: L.divIcon({ html, className: 'people-labelwrap', iconSize: null }),
          keyboard: false, interactive: canEdit(), zIndexOffset: 100,
        });
        if (canEdit()) lab.on('click', () => openEditor(pl.id));
        lab.addTo(st.map);
        st.labels.set(pl.id, lab);
      } else {
        lab.setLatLng(ll);
        if (lab._mapHtml !== html) lab.setIcon(L.divIcon({ html, className: 'people-labelwrap', iconSize: null }));
      }
      lab._mapHtml = html;
    }
    for (const [k, c] of [...st.circles]) if (!want.has(k)) { c.remove(); st.circles.delete(k); }
    for (const [k, l] of [...st.labels]) if (!want.has(k)) { l.remove(); st.labels.delete(k); }

    /* Smallest circle on top.
     *
     * A place can sit inside another one — Home inside a two-mile "Town", say
     * — and SVG hit-testing gives the tap to whichever path was drawn last.
     * Without this, tapping Home would open Town, which is both wrong and
     * impossible to work out from looking at it. */
    [...st.circles.values()]
      .sort((a, b) => b.getRadius() - a.getRadius())
      .forEach((c) => c.bringToFront());
  }

  /** The day's rows, exactly as the dock derives them. */
  const dayRows = () => {
    if (!st.key || !st.tl) return [];
    const person = (st.people || []).find((p) => p.key === st.key);
    let track = (st.tl.track || []).filter((t) => num(t.lat) != null);
    /* Clipped at the animated pin (liveTrail): never ahead of the person. */
    if (st.cut != null && st.cut > 0) track = track.slice(0, st.cut);
    return tripRows(peopleSplitTail(st.tl.visits || [], person, st.day, st.now),
      track, st.now, { truncated: !!st.tl.truncated });
  };
  const selectedTrip = () => {
    if (st.trip == null) return null;
    const nav = tripNav(dayRows(), st.trip);
    return nav.at >= 0 ? nav.list[nav.at] : null;
  };

  /** The tapped stop's place, or null (none tapped, or the row has since changed). */
  const selectedStop = () => {
    if (st.stop == null) return null;
    for (const r of dayRows()) {
      if (tripKey(r.v) !== st.stop) continue;
      const t = stopTarget(r, st.places);
      return t ? { ...t, row: r } : null;
    }
    return null;
  };

  /**
   * THE DAY'S JOURNEYS, drawn as what they are.
   *
   * Each journey is one smooth line through the readings that were good
   * enough to draw through, broken where the phone went quiet: the quiet
   * stretch is a straight, faded, dotted line between the last reading before
   * it and the first after, so a hole in coverage never reads as a road. See
   * route-line.js for the method and the numbers.
   *
   * There are no dots on the readings any more. With casa's own app reporting
   * every few seconds on a drive they had become a bead necklace that hid the
   * road; the honesty they carried now lives in the dashes, which mark
   * exactly the stretches where the line is a guess.
   *
   * A selected trip is drawn bright, with a ring where it started and a dot
   * where it ended, and the rest of the day goes grey behind it. Every
   * journey — dim or not — can be tapped on the map to select it, through a
   * wide invisible line laid over it, because a 2.5 px grey line is not
   * something a thumb can hit.
   */
  function syncRoutes(L) {
    const rows = dayRows();
    // Rebuilding the vectors on every 20-second poll would flicker them, so
    // the day's identity, its length and the selection are the signature.
    const sig = `${st.key || ''}@${st.tlFor || ''}@${rows.length}@${
      (st.tl?.track || []).length}@${st.trip ?? ''}@${st.stop ?? ''}@${st.cut ?? ''}`;
    if (st.routeSig === sig) return;
    st.routeSig = sig;
    for (const r of st.routes) r.remove();
    for (const d of st.dots) d.remove();
    st.routes = []; st.dots = [];

    const open = selectedTrip();
    const stop = open ? null : selectedStop();
    const add = (layer) => { st.routes.push(layer.addTo(st.map)); return layer; };
    const draw = (r, dim) => {
      const line = routeLine(r.pts);
      if (!line) return null;
      for (const piece of line.pieces) {
        add(L.polyline(piece.line, {
          className: `map-route${piece.gap ? ' rough' : ''}${dim ? ' dim' : ''}`,
          interactive: false, smoothFactor: 1,
        }));
      }
      const hit = add(L.polyline(line.pieces.flatMap((p, i) => (i ? p.line.slice(1) : p.line)), {
        className: 'map-hit', interactive: true, smoothFactor: 2, bubblingMouseEvents: false,
      }));
      hit.on('click', () => pickTrip(st.trip === r.key ? null : r.key));
      return line;
    };
    const journeys = rows.filter((r) => r.kind === 'journey');
    for (const r of journeys) if (!open || r.key !== open.key) draw(r, !!open || !!stop);
    if (stop) {
      /* A pin with the row's label, whether or not the place is saved. Not
         interactive: it must never swallow a map tap or a long-press. */
      add(L.marker([stop.lat, stop.lon], {
        interactive: false, keyboard: false, zIndexOffset: 1000,
        icon: L.divIcon({
          className: 'map-stopmark', iconSize: [0, 0],
          html: `<span class="pin">${svg('place')}</span><span class="lab">${esc(stop.label)}</span>`,
        }),
      }));
      return;
    }
    if (open) {
      const line = draw(open, false);
      if (line) {
        add(L.circleMarker(line.start, { radius: 5.5, className: 'map-end start', interactive: false }));
        /* A trip still going ends at the person's own pin, which is already
           on the map; a second mark under it would be noise. */
        if (open.v.left_ms != null) {
          add(L.circleMarker(line.end, { radius: 6, className: 'map-end', interactive: false }));
        }
      }
      return;
    }
    if (!st.key || !st.tl) return;
    for (const v of st.tl.visits || []) {
      if (num(v.lat) == null || !v.place_id || v.gap) continue;
      st.dots.push(L.circleMarker([v.lat, v.lon], {
        radius: 5, className: 'people-stop', interactive: false,
      }).addTo(st.map));
    }
  }

  /* ------------------------------------------------- map interactions -- */

  function wireMap(L) {
    /*
     * ANY MANUAL PAN OR PINCH CANCELS FOLLOW, immediately.
     *
     * casa's own `panTo` and `fitBounds` carry no originalEvent and happen
     * with no finger down, so follow does not cancel itself.
     */
    /* Leaflet's own `dragstart` and a pinch's `zoomstart` carry no
       originalEvent, so a finger (or wheel) on the map is noted as well. */
    const bail = (ev) => {
      if (ev.type !== 'dragstart' && !ev.originalEvent && !st.touching) return;
      st.moved = true; st.sel.userMoved();
      st.follow = false;
    };
    st.map.on('dragstart', bail);
    st.map.on('zoomstart', bail);
    /* Two people a street apart overlap when zoomed out and not when zoomed
       in, so the fan-out is re-measured at every zoom. */
    st.map.on('zoomend', () => { if (st.lastMarks) syncMarks(L, ...st.lastMarks); });
    /* A tap on the bare map closes the open card. Taps on pins, places and
       routes are theirs: they are `.leaflet-interactive` or marker icons. */
    st.map.on('click', (ev) => {
      if (!st.key || st.edit || st.sheet) return;
      if (ev.originalEvent?.target?.closest?.('.leaflet-interactive, .leaflet-marker-icon')) return;
      closeCard();
    });

    /* Long-press to drop a pin.
     *
     * Leaflet's own TapHold raises `contextmenu` on iOS Safari (and a real
     * right-click raises it on a desktop), but not on every Android browser,
     * so there is a pointer-timer as well. Both land in dropPin(), which
     * ignores a second call inside a second — belt and braces, not two pins.
     */
    st.map.on('contextmenu', (ev) => {
      if (ev.originalEvent?.target?.closest?.('.leaflet-marker-icon')) return;
      ev.originalEvent?.preventDefault?.();
      dropPin(ev.latlng);
    });

    const el = st.map.getContainer();
    let touchEnd = 0;
    const touch = () => { st.touching = true; clearTimeout(touchEnd); };
    const untouch = () => { clearTimeout(touchEnd); st.touching = false; };
    el.addEventListener('pointerdown', touch);
    el.addEventListener('wheel', () => { touch(); touchEnd = setTimeout(untouch, 300); }, { passive: true });
    for (const e of ['pointerup', 'pointercancel']) el.addEventListener(e, untouch);
    const clear = () => { if (st.press) { clearTimeout(st.press.t); st.press = null; } };
    el.addEventListener('pointerdown', (ev) => {
      // A second finger means a pinch, not a hold.
      if (!ev.isPrimary) { clear(); return; }
      if (!canEdit() || ev.button === 2 || st.edit || st.sheet) return;
      /* A press that starts ON A PIN or a place label is that marker's tap,
         not a new place where the marker happens to be. Nor is a press that
         starts while the dock is being dragged. */
      if (ev.target?.closest?.('.leaflet-marker-icon') || st.drag) return;
      const at = { x: ev.clientX, y: ev.clientY };
      st.press = {
        at,
        t: setTimeout(() => {
          st.press = null;
          try { dropPin(st.map.mouseEventToLatLng({ clientX: at.x, clientY: at.y })); } catch { /* off the map */ }
        }, 550),
      };
    });
    el.addEventListener('pointermove', (ev) => {
      if (st.press && (Math.abs(ev.clientX - st.press.at.x) > 10 || Math.abs(ev.clientY - st.press.at.y) > 10)) clear();
    });
    for (const e of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(e, clear);
  }

  let lastDrop = 0;
  function dropPin(latlng) {
    if (!canEdit() || !latlng || st.edit) return;
    const now = Date.now();
    if (now - lastDrop < 1000) return;
    lastDrop = now;
    openEditor(null, { lat: latlng.lat, lon: latlng.lng });
  }

  /* -------------------------------------------------------- selection -- */

  /**
   * Tapping a pin or a row opens that member's card. The map frames them above
   * the card and quietly keeps them in view as fixes land until a finger
   * touches the map (no label, no lock). Tapping the same person again, the
   * bare map, Close, or swiping the card down goes back — to the map as it was
   * if it has not been moved since (map-select.js). The route is `#map/<key>`,
   * so the phone's back gesture does the same thing.
   */
  function select(key) {
    if (st.key === key) { closeCard(); return; }
    st.follow = true;
    go(`map/${key}`);
  }

  /**
   * Show one trip, or the whole day with null.
   *
   * Picking a trip stops follow: the reader has asked to look at the past,
   * and a map that panned back to the live dot every 20 seconds would take
   * the route away from them.
   */
  function pickTrip(key) {
    const k = key == null || key === '' ? null : Number(key);
    st.trip = Number.isFinite(k) ? k : null;
    if (st.trip != null) { st.follow = false; st.stop = null; st.noLoc = null; }
    st.fitFor = null;
    remember();
    paint();
  }

  /**
   * Show one stop's place on the map, or the whole day with null. Same shape
   * as pickTrip: it stops follow, and the dock shrinks to a card so the pin
   * is visible; "Whole day" is the way back.
   */
  function pickStop(key) {
    const k = key == null || key === '' ? null : Number(key);
    st.stop = Number.isFinite(k) ? k : null;
    st.noLoc = null;
    if (st.stop != null) { st.follow = false; st.trip = null; }
    st.fitFor = null;
    paint();
  }

  /** A hatched hole has no position: say so under the row instead of doing nothing. */
  function noLocation(key) {
    const k = Number(key);
    st.noLoc = st.noLoc === k ? null : k;
    paint();
  }

  /**
   * THE SELECTION SURVIVES A RELOAD — the person, the day and the trip.
   *
   * Session storage, not local: it is "where was I", for this app session
   * only. Restored only when the same person's page is opened again within
   * half an hour, so an old trip is not waiting on the screen the next
   * morning. Every access is guarded, because private browsing and a
   * cleared WebView both make storage throw, and the tab must work without
   * it.
   */
  const SEL_KEY = 'casa.map.selection';
  function remember() {
    try {
      if (!st.key) return;
      sessionStorage.setItem(SEL_KEY, JSON.stringify({ key: st.key, day: st.day, trip: st.trip, at: Date.now() }));
    } catch { /* storage is a convenience */ }
  }
  function recall(key) {
    try {
      const s = JSON.parse(sessionStorage.getItem(SEL_KEY) || 'null');
      if (!s || s.key !== key || !(Date.now() - Number(s.at) < 30 * 60_000)) return null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s.day)) || s.day > peopleToday()) return null;
      return { day: s.day, trip: Number.isFinite(Number(s.trip)) && s.trip !== null ? Number(s.trip) : null };
    } catch { return null; }
  }

  function setDay(day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day)) || day > peopleToday() || day === st.day) return;
    st.day = day;
    st.tl = null; st.tlFor = null; st.tlErr = null; st.fitFor = null; st.trip = null; st.stop = null; st.noLoc = null;
    remember();
    paint();
    loadTimeline().then(paint);
  }

  /** The trip before or after the selected one; nothing at either end. */
  function stepTrip(by) {
    const nav = tripNav(dayRows(), st.trip);
    const to = by < 0 ? nav.prev : nav.next;
    if (to) pickTrip(to.key);
  }

  /* ------------------------------------------------------- the editor -- */

  function openEditor(id, seed) {
    if (!canEdit()) return;
    // A long press that drops a pin on top of an existing place is followed
    // by that circle's own click, which would swap the new pin for an edit of
    // the place underneath it. The press wins.
    if (id && Date.now() - lastDrop < 500) return;
    const pl = id ? (st.places || []).find((p) => p.id === id) : null;
    if (id && !pl) return;
    /* `mirrored` rather than `locked`: routes.ts deliberately ALLOWS a PATCH
       of a place seeded from an HA zone — renaming one in casa without
       touching Home Assistant's own zone is the point of casa owning a places
       table — and only DELETE is refused. So the Delete button is taken away
       and nothing is said about why: this tab neither knows nor mentions a
       Home Assistant zone, and the refusal has its own message if it is ever
       reached. */
    st.edit = pl
      ? { id: pl.id, name: pl.name, lat: pl.lat, lon: pl.lon, icon: pl.icon || null, mirrored: !!pl.ha_zone }
      : { id: null, name: '', lat: seed.lat, lon: seed.lon, icon: null, mirrored: false };
    st.sheet = null;
    const sheet = $id('map-sheet');
    sheet.classList.remove('mi-open');
    sheet.innerHTML = editorSheetHtml(st.edit);
    sheet.hidden = false;
    syncMap();
    // A pin dropped on the map wants the keyboard; an edit does not steal it.
    if (!st.edit.id) setTimeout(() => $id('map-name')?.focus(), 60);
  }

  function closeSheets() {
    st.edit = null;
    st.sheet = null;
    st.lookEdit = null;
    const sheet = $id('map-sheet');
    if (sheet) { sheet.hidden = true; sheet.innerHTML = ''; sheet.classList.remove('mi-open'); }
    dropEditLayers();
    paint();
  }

  function dropEditLayers() {
    if (st.editMark) { st.editMark.remove(); st.editMark = null; }
    if (st.editCircle) { st.editCircle.remove(); st.editCircle = null; }
  }

  /** The pin you drag, and the one circle every place is. */
  function syncEditLayers(L) {
    const e = st.edit;
    if (!e) { dropEditLayers(); return; }
    const ll = [e.lat, e.lon];
    if (!st.editCircle) {
      st.editCircle = L.circle(ll, {
        radius: PLACE_RADIUS_M, className: 'people-editring', interactive: false,
      }).addTo(st.map);
    } else { st.editCircle.setLatLng(ll); }
    /* The pin takes the chosen glyph the moment it is picked, so the icon is
       something you choose by looking at the map rather than at the tiles. */
    const html = `<i class="place-mk"><b>${svg(placeGlyph(e.icon || PLACE_DEFAULT))}</b></i>`;
    if (!st.editMark) {
      st.editMark = L.marker(ll, {
        icon: placePinIcon(L, html), draggable: true, autoPan: true, zIndexOffset: 900,
      }).addTo(st.map);
      st.editMark.on('drag', () => {
        const p = st.editMark.getLatLng();
        st.edit.lat = p.lat; st.edit.lon = p.lng;
        st.editCircle?.setLatLng(p);
      });
    } else {
      st.editMark.setLatLng(ll);
      if (st.editMark._mapHtml !== html) st.editMark.setIcon(placePinIcon(L, html));
    }
    st.editMark._mapHtml = html;
    if (!st.hasView) fitTo(L, [ll]);
  }

  function sheetErr(msg) {
    const p = $id('map-err');
    if (!p) return;
    p.textContent = msg || '';
    p.hidden = !msg;
  }

  /*
   * Why a write failed, in words rather than a status code.
   *
   * 400 and 409 carry a deliberate, user-facing `message` from routes.ts and
   * it is better copy than a second version of the same sentence written
   * here. Everything else gets house words: a 404 is "not for you", and that
   * is all it says.
   */
  function writeMsg(status, name, body) {
    const own = typeof body?.message === 'string' ? body.message : null;
    if (status === 404) return 'That is not something you can change.';
    if (status === 409) return own || `${name} stays where it is.`;
    if (status === 400 || status === 422) return own || 'That name or position was refused.';
    return 'That did not save. Nothing changed.';
  }
  const bodyOf = async (r) => { try { return await r.json(); } catch { return {}; } };

  const pickPlace = (d) => {
    if (!d || typeof d !== 'object') return null;
    if (d.place && typeof d.place === 'object') return d.place;
    return typeof d.id === 'string' && d.radius_m !== undefined ? d : null;
  };
  function absorb(d) {
    if (!Array.isArray(d?.people)) return false;
    st.people = d.people;
    st.asof = Date.now();
    return true;
  }

  async function save() {
    const e = st.edit;
    if (!e || e.saving) return;
    const name = ($id('map-name')?.value || '').trim();
    if (!name) { sheetErr('Give it a name.'); return; }
    /* ONE RADIUS, and the server is the one that applies it: it is sent so an
       older server still gets a valid body, and `upsertPlace` normalises every
       write to the one number whatever arrives. Existing rows normalise ON
       SAVE rather than in a migration — silently resizing a geofence somebody
       is relying on is a change they never asked for and cannot see. */
    const body = {
      name, lat: Number(e.lat), lon: Number(e.lon),
      radius_m: PLACE_RADIUS_M, icon: e.icon || PLACE_DEFAULT,
    };
    e.saving = true;
    const before = st.places.slice();
    const tmp = e.id || `map-new-${Date.now()}`;
    // Optimistic: the circle and the row appear now. A refusal puts the old
    // list straight back and says so.
    st.places = sortPlaces(e.id
      ? st.places.map((p) => (p.id === e.id ? { ...p, ...body } : p))
      : [...st.places, { id: tmp, ha_zone: null, ...body }]);
    closeSheets();

    const r = await api(e.id ? `/api/v1/places/${encodeURIComponent(e.id)}` : '/api/v1/places', {
      method: e.id ? 'PATCH' : 'POST', body: JSON.stringify(body),
    });
    const d = await bodyOf(r);
    if (!r.ok) { st.places = before; paint(); banner(writeMsg(r.status, name, d)); return; }
    const saved = pickPlace(d);
    st.places = sortPlaces(saved
      ? [...st.places.filter((p) => p.id !== tmp && p.id !== saved.id), saved]
      : st.places);
    const fresh = absorb(d);
    paint();
    // A place dropped where someone is standing flips their row to "Work"
    // from this very response — that is what the `people` in the envelope is
    // for. `load()` is the fallback for a server that did not send one.
    if (!fresh) load();
    banner(`${name} saved.`, 'ok');
  }

  function askDelete() {
    const e = st.edit;
    if (!e || !e.id || e.mirrored) return;
    const { id, name } = e;
    confirmSheet({
      title: `Delete ${name}?`,
      body: 'This spot stops being named on the map. It cannot be undone.',
      yes: 'Delete',
      onYes: () => remove(id, name),
    });
    closeSheets();
  }

  async function remove(id, name) {
    const before = st.places.slice();
    st.places = st.places.filter((p) => p.id !== id);
    paint();
    const r = await api(`/api/v1/places/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const d = await bodyOf(r);
    if (!r.ok) { st.places = before; paint(); banner(writeMsg(r.status, name, d)); return; }
    if (!absorb(d)) load();
    banner(`${name} deleted.`, 'ok');
  }

  /* ------------------------------------------------------------- events */

  /* ------------------------------------------------------ the look sheet -- */

  /** The person with the draft accent applied, for the live preview. */
  function withDraft(p) {
    const e = st.lookEdit;
    const r = e.ring ? (st.accents.rings || []).find((x) => x.key === e.ring) : null;
    return { ...p, ring: r ? { key: r.key, hue: r.hue } : null };
  }

  /** The marker exactly as the map will draw it, on a light and a dark tile. */
  function previewNow() {
    const ps = st.people || [];
    const idx = ps.findIndex((x) => x.key === st.lookEdit.key);
    const p = withDraft(ps[idx]);
    const ini = peopleInitials(ps).get(p.key) || '?';
    /* Drawn as recent, unpaused and selected whatever the person's real
       state: it is showing the look, not where they are. The label reads
       "now" for the same reason. */
    const shown = { ...p, stale: false, paused: null, last_ms: st.now || Date.now(), speed_mps: null, fun: null, since_ms: null };
    return previewHtml(pinHtml(shown, hueOf(p, idx), ini, st.now || Date.now(), { key: p.key }));
  }

  function renderLookSheet() {
    const e = st.lookEdit;
    const ps = st.people || [];
    const p = ps.find((x) => x.key === e.key);
    const ini = peopleInitials(ps);
    const sheet = $id('map-sheet');
    sheet.innerHTML = lookSheetHtml({
      person: p,
      people: lookPeople().length > 1 ? lookPeople().map((x) => ({ key: x.key, name: x.name, pet: isPet(x), glyph: glyphHtml(x, ini.get(x.key) || '?'),
        hue: hueOf(x, ps.findIndex((y) => y.key === x.key)) })) : [],
      rings: st.accents.rings, draft: e, preview: previewNow(),
      glyph: glyphHtml(p, ini.get(p.key) || '?'), hue: hueOf(withDraft(p), ps.indexOf(p)), uploading: !!e.uploading,
    });
    sheet.classList.add('mi-open');
    sheet.hidden = false;
  }

  async function openLookSheet(key) {
    const p = (st.people || []).find((x) => x.key === key);
    if (!p || !p.can_look) return;
    if (!st.accents) {
      try { st.accents = await apiJson('/api/v1/people/accents'); } catch { st.accents = null; }
      if (!st.accents || !Array.isArray(st.accents.rings)) { st.accents = null; banner('Couldn’t load the colours. Try again.'); return; }
    }
    const switching = !!st.lookEdit;
    st.edit = null;
    dropEditLayers();
    st.sheet = null;
    st.lookEdit = { key, ring: p.ring?.key || null, uploading: false, saving: false };
    renderLookSheet();
    /* The dialog takes focus (on the person's tab when switching), so the
       keyboard works from the first press. */
    const target = switching ? host().querySelector(`[data-mi-person="${CSS.escape(key)}"]`) : host().querySelector('.mi-sheet');
    target?.focus({ preventScroll: true });
  }

  /** Redraw the parts the accent and an upload change; the header does not move. */
  function repaintChoice() {
    const e = st.lookEdit, el = host();
    for (const b of el.querySelectorAll('[data-mi-ring]')) {
      const on = b.dataset.miRing === (e.ring || '');
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    const row = $id('mi-photo');
    if (row) {
      const ps = st.people || [];
      const p = ps.find((x) => x.key === e.key);
      row.outerHTML = photoRowHtml(p, glyphHtml(p, peopleInitials(ps).get(p.key) || '?'), hueOf(withDraft(p), ps.indexOf(p)), !!e.uploading);
    }
    const pv = $id('mi-preview');
    if (pv) pv.innerHTML = previewNow();
  }

  /**
   * A picked file, shrunk in the browser to ≤1600 px JPEG before it goes up:
   * a camera-roll original is 3–6 MB and, on an iPhone, HEIC — which the
   * browser decodes and the server's image library does not. If the browser
   * cannot decode it either, the original goes as it is and the server says
   * what is wrong with it.
   */
  async function shrinkForUpload(file) {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
      const g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      g.drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close?.();
      const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
      return blob || file;
    } catch { return file; }
  }

  const photoErr = (msg) => { const err = $id('mi-err'); if (err) { err.hidden = false; err.textContent = msg; } };

  /** Upload (or replace) the person's photo. It is saved, and on the map, at once. */
  async function uploadPhoto(file) {
    const e = st.lookEdit;
    if (!e || !file || e.uploading) return;
    e.uploading = true; repaintChoice();
    let r = null, d = null;
    try {
      const blob = await shrinkForUpload(file);
      const type = /^image\/(jpeg|png|webp)$/.test(blob.type) ? blob.type : 'application/octet-stream';
      r = await api(`/api/v1/people/${encodeURIComponent(e.key)}/photo`, { method: 'PUT', body: blob, headers: { 'Content-Type': type } });
      d = await bodyOf(r);
    } catch { r = null; }
    e.uploading = false;
    if (!r || !r.ok || !d?.photo) {
      repaintChoice();
      photoErr(r && r.status === 403 ? 'Only they or an admin can change this.'
        : r && r.status === 413 ? 'That photo is too big.'
          : `Couldn’t upload the photo${d?.reason ? `: ${d.reason}` : ''}. Try again.`);
      return;
    }
    st.people = (st.people || []).map((p) => (p.key === e.key ? { ...p, photo: d.photo } : p));
    renderLookSheet();
    banner('Photo saved. It’s on the map.', 'ok');
    paint();
  }

  /** Delete the stored photo; the map goes back to the initials. */
  async function removePhoto() {
    const e = st.lookEdit;
    if (!e || e.uploading) return;
    let r = null;
    try { r = await api(`/api/v1/people/${encodeURIComponent(e.key)}/photo`, { method: 'DELETE' }); } catch { r = null; }
    if (!r || !r.ok) { photoErr(r && r.status === 403 ? 'Only they or an admin can change this.' : 'Couldn’t remove the photo. Try again.'); return; }
    st.people = (st.people || []).map((p) => (p.key === e.key ? { ...p, photo: null } : p));
    renderLookSheet();
    banner('Photo removed.', 'ok');
    paint();
  }

  /** Escape closes the look sheet. True if handled. */
  function lookKey(ev) {
    if (!st.lookEdit || ev.key !== 'Escape') return false;
    ev.preventDefault();
    closeSheets();
    return true;
  }

  /** Pause (`choice` = '1h' | 'morning' | 'resume') or resume (null). */
  async function setPause(key, choice) {
    if (st.pausing) return;
    st.pausing = key; st.pauseErr = null; paint();
    let r, d;
    try {
      r = await api(`/api/v1/people/${encodeURIComponent(key)}/pause`, choice
        ? { method: 'POST', body: JSON.stringify({ for: choice }) }
        : { method: 'DELETE' });
      d = await bodyOf(r);
    } catch { r = null; }
    st.pausing = null;
    if (!r || !r.ok) {
      /* Fail visibly: the card says it did not happen, and the state shown
         stays what the server last said. */
      st.pauseErr = { key, msg: r && r.status === 403 ? 'Only they or an admin can change this.'
        : `Couldn’t ${choice ? 'pause' : 'resume'} sharing${d?.reason ? `: ${d.reason}` : ''}. Try again.` };
      paint();
      return;
    }
    st.pauseMenu = null;
    st.people = (st.people || []).map((p) => (p.key === key ? { ...p, paused: d?.paused ?? null } : p));
    paint();
    banner(choice ? 'Sharing paused.' : 'Sharing resumed.', 'ok');
    void load();
  }

  async function saveLook() {
    const e = st.lookEdit;
    if (!e || e.saving) return;
    e.saving = true;
    let r = null, d = null;
    try {
      r = await api(`/api/v1/people/${encodeURIComponent(e.key)}/icon`, { method: 'PUT', body: JSON.stringify({ ring: e.ring }) });
      d = await bodyOf(r);
    } catch { r = null; }
    if (!r || !r.ok) {
      e.saving = false;
      const err = $id('mi-err');
      if (err) { err.hidden = false; err.textContent = r && r.status === 403 ? 'Only they or an admin can change this.' : 'Couldn’t save. Try again.'; }
      return;
    }
    st.people = (st.people || []).map((p) => (p.key === e.key ? { ...p, ring: d?.ring ?? null } : p));
    closeSheets();
    banner('Saved.', 'ok');
  }

  /** Every tap that belongs to the look sheet or opens it. True if handled. */
  function lookClick(ev) {
    const open = ev.target.closest('[data-map-lookfor]');
    if (open) { openLookSheet(open.dataset.mapLookfor); return true; }
    const e = st.lookEdit;
    if (!e) return false;
    const who = ev.target.closest('[data-mi-person]');
    if (who) { if (who.dataset.miPerson !== e.key) openLookSheet(who.dataset.miPerson); return true; }
    if (ev.target.closest('[data-mi-photodel]')) { removePhoto(); return true; }
    const ring = ev.target.closest('[data-mi-ring]');
    if (ring) { e.ring = ring.dataset.miRing || null; repaintChoice(); return true; }
    if (ev.target.closest('[data-mi-save]')) { saveLook(); return true; }
    /* A tap on the dim backdrop around the desktop panel is Cancel. */
    if (ev.target.id === 'map-sheet' && $id('map-sheet').classList.contains('mi-open')) { closeSheets(); return true; }
    return false;
  }

  function wire() {
    const el = host();
    el.addEventListener('click', (ev) => {
      // The sheets' own taps, before anything underneath them.
      if (ev.target.closest('[data-map-cancel]')) { closeSheets(); return; }
      if (lookClick(ev)) return;
      if (msgs.click(ev)) return;
      if (find.click(ev)) return;
      if (liveShare.click(ev)) return;
      if (ev.target.closest('[data-map-save]')) { save(); return; }
      if (ev.target.closest('[data-map-del]')) { askDelete(); return; }
      const ic = ev.target.closest('[data-map-icon]');
      if (ic) {
        if (!st.edit) return;
        /* Always a kind, never null: the picker has a generic pin in it, so
           there is no such thing as a place with no icon to choose. */
        st.edit.icon = ic.dataset.mapIcon;
        for (const b of el.querySelectorAll('[data-map-icon]')) {
          b.classList.toggle('on', b.dataset.mapIcon === st.edit.icon);
        }
        syncMap();
        return;
      }
      if (ev.target.closest('[data-map-more]')) { st.more = !st.more; paint(); return; }
      /* Any choice in More, or a tap anywhere else, closes it. */
      if (st.more && !ev.target.closest('#map-more')) { st.more = false; paint(); }
      if (st.more && ev.target.closest('#map-more [data-map-places], #map-more [data-map-alerts], #map-more [data-map-history], #map-more [data-map-fun]')) st.more = false;
      if (ev.target.closest('[data-map-places]')) {
        st.sheet = st.sheet === 'places' ? null : 'places';
        paint();
        return;
      }
      const place = ev.target.closest('[data-map-place]');
      if (place) { openEditor(place.dataset.mapPlace); return; }
      if (ev.target.closest('[data-map-here]')) {
        const mine = mePerson();
        if (mine && hasFix(mine)) openEditor(null, { lat: mine.lat, lon: mine.lon });
        return;
      }

      if (ev.target.closest('[data-map-alerts]')) { closeSheets(); go('map/alerts'); return; }
      if (ev.target.closest('[data-map-fun]')) { closeSheets(); go('map/fun'); return; }
      if (ev.target.closest('[data-fun-open]')) { closeSheets(); go('map/fun/status'); return; }
      const fc = ev.target.closest('[data-fun-clear]');
      if (fc) { clearStatus(fc.dataset.funClear); return; }
      const hist = ev.target.closest('[data-map-history]');
      if (hist) {
        /* The hero's and the card's History name their person; More's names nobody. */
        const k = hist.dataset.mapHistory && hist.dataset.mapHistory !== '1' ? hist.dataset.mapHistory : st.key;
        closeSheets(); go(k ? `map/history/${k}/${peopleToday()}` : 'map/history'); return;
      }
      if (ev.target.closest('[data-map-layer]')) { setBase((st.base || readBase()) === 'sat' ? 'map' : 'sat'); return; }
      if (ev.target.closest('[data-map-fit]')) {
        /* Recenter: the partner, Miley and Home; tapped again straight away
           (the map untouched since), everyone. On a person's page, them. */
        if (!st.key) {
          const again = st.frame === 'pair' && st.lastFitAt && Date.now() - st.lastFitAt < 8000 && !st.moved;
          st.frame = again ? 'all' : 'pair';
        }
        st.expanded = null;
        st.fitFor = null; syncMap();
        st.lastFitAt = Date.now();
        return;
      }
      if (ev.target.closest('[data-map-raise]')) { st.detent = 'rest'; paint(); return; }
      if (ev.target.closest('[data-map-close]')) { closeCard(); return; }

      const day = ev.target.closest('[data-map-day]');
      if (day) {
        if (day.disabled) return;
        setDay(day.dataset.mapDay);
        return;
      }

      const pz = ev.target.closest('[data-map-pause]');
      if (pz) { st.pauseMenu = pz.dataset.mapPause; st.pauseErr = null; paint(); return; }
      if (ev.target.closest('[data-map-pausecancel]')) { st.pauseMenu = null; paint(); return; }
      const pf = ev.target.closest('[data-map-pausefor]');
      if (pf) { setPause(pf.dataset.mapPausefor, pf.dataset.for); return; }
      const rs = ev.target.closest('[data-map-resume]');
      if (rs) { setPause(rs.dataset.mapResume, null); return; }

      const askBtn = ev.target.closest('[data-map-ask]');
      if (askBtn) {
        const k = askBtn.dataset.mapAsk;
        if (k === '*') {
          /* "Ask the phones" asks the one the household floor will actually
             let through. See askOnOpen(). */
          const first = (st.people || []).filter(canAsk)
            .sort((a, b) => (num(a.last_ms) ?? 0) - (num(b.last_ms) ?? 0))[0];
          if (first) ask(first.key);
        } else ask(k);
        return;
      }

      const live = ev.target.closest('[data-map-live]');
      if (live) { turnOnLive(live.dataset.mapLive === 'reconnect'); return; }

      const trip = ev.target.closest('[data-map-trip]');
      if (trip) {
        if (trip.disabled) return;
        pickTrip(trip.dataset.mapTrip);
        return;
      }

      const stopEl = ev.target.closest('[data-map-stop]');
      if (stopEl) { pickStop(stopEl.dataset.mapStop); return; }
      const nl = ev.target.closest('[data-map-noloc]');
      if (nl) { noLocation(nl.dataset.mapNoloc); return; }

      const name = ev.target.closest('[data-map-name]');
      if (name) {
        const p = (st.people || []).find((x) => x.key === name.dataset.mapName);
        if (p && hasFix(p)) openEditor(null, { lat: p.lat, lon: p.lon });
        return;
      }

      const who = ev.target.closest('[data-map-person]');
      if (who) select(who.dataset.mapPerson);
    });

    // Done on the keyboard saves it, like any one-field form.
    el.addEventListener('keydown', (ev) => {
      if (lookKey(ev)) return;
      if (ev.key === 'Enter' && ev.target.id === 'map-name') { ev.preventDefault(); save(); }
      /* The row is a div so it can carry the Ask pill, which means it has to
         answer the keyboard itself. */
      const row = ev.target.closest?.('[data-map-person]');
      if (row && (ev.key === 'Enter' || ev.key === ' ')) {
        ev.preventDefault();
        select(row.dataset.mapPerson);
      }
      const tripLi = ev.target.closest?.('li[data-map-trip]');
      if (tripLi && (ev.key === 'Enter' || ev.key === ' ')) {
        ev.preventDefault();
        pickTrip(tripLi.dataset.mapTrip);
      }
      const rowLi = ev.target.closest?.('li[data-map-stop], li[data-map-noloc]');
      if (rowLi && (ev.key === 'Enter' || ev.key === ' ')) {
        ev.preventDefault();
        if (rowLi.dataset.mapStop) pickStop(rowLi.dataset.mapStop); else noLocation(rowLi.dataset.mapNoloc);
      }
      if (ev.key === 'Escape' && st.stop != null) { pickStop(null); return; }
      if (ev.key === 'Escape' && st.more) { st.more = false; paint(); return; }
      if (st.trip != null && !ev.target.closest?.('input')) {
        if (ev.key === 'ArrowLeft') stepTrip(-1);
        else if (ev.key === 'ArrowRight') stepTrip(1);
        else if (ev.key === 'Escape') pickTrip(null);
      }
    });

    /* The day's name is a native date input. `change` fires once the wheel
       settles on iOS, and on every pick elsewhere. */
    el.addEventListener('submit', (ev) => { msgs.submit(ev); });
    el.addEventListener('pointerup', (ev) => { if (st.key) msgs.pointerUp(ev, st.key); });
    el.addEventListener('input', (ev) => { msgs.input(ev); });

    el.addEventListener('change', (ev) => {
      if (ev.target.matches?.('[data-map-date]') && ev.target.value) setDay(ev.target.value);
      if (ev.target.matches?.('[data-mi-upload]')) {
        const f = ev.target.files && ev.target.files[0];
        ev.target.value = '';
        if (f) uploadPhoto(f);
      }
    });

    /* A photo that will not load (deleted, offline, signed out) is never a
       broken-image box: remember it and redraw, and every pin, row and tile
       falls back to the initials. `error` does not bubble, so this
       listens in the capture phase. */
    el.addEventListener('error', (ev) => {
      const img = ev.target;
      if (!(img && img.tagName === 'IMG' && img.dataset && img.dataset.pho)) return;
      if (photoFailed(img.getAttribute('src'))) {
        paint();
      }
    }, true);

    wireSwipe();

    wireDrag();
  }

  /**
   * SWIPE THE TRIP CARD for the trip before or after.
   *
   * Horizontal only, on the card only: `touch-action: pan-y` on the card in
   * styles.css leaves vertical movement to the list, and the dock's own drag
   * lives on the handle, so the two gestures cannot be confused. A swipe
   * must be mostly sideways and at least 44 px, which is a thumb meaning it.
   */
  function wireSwipe() {
    const el = host();
    let from = null;
    el.addEventListener('pointerdown', (ev) => {
      if (!ev.isPrimary || !ev.target.closest?.('[data-map-tripcard]')) return;
      if (ev.target.closest('button')) return;
      from = { x: ev.clientX, y: ev.clientY };
    });
    const end = (ev) => {
      if (!from) return;
      const dx = ev.clientX - from.x, dy = ev.clientY - from.y;
      from = null;
      if (Math.abs(dx) < 44 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      stepTrip(dx < 0 ? 1 : -1);
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', () => { from = null; });
  }

  /**
   * THE DOCK'S TWO POSITIONS, and the drag between them.
   *
   * `up` is the dock at its CONTENT HEIGHT, capped in CSS so the map is never
   * fully covered — a sheet sized to its content cannot have empty space in
   * it and cannot be the wrong size for a list that grows. `tucked` is down to
   * the grabber, 30 px, and never to zero.
   *
   * Visibility is `transform: translateY()` only, never a class that sets
   * `display`: `.view` and `.sheet` class selectors already out-rank the UA's
   * `[hidden]` rule, which is why styles.css opens with
   * `[hidden]{display:none!important}` — a trap this project has fallen into
   * twice.
   *
   * The gesture is on the handle. Promoting an upward drag that STARTS IN THE
   * LIST into a sheet drag — only when the list is scrolled to the top, while
   * leaving Leaflet's own pan alone underneath — wants a real device to tune
   * and is deliberately not guessed at here; `overscroll-behavior: contain` on
   * the scroller is what keeps a list drag from becoming a page drag in the
   * meantime.
   */
  function wireDrag() {
    const handle = $id('map-handle');
    const dock = $id('map-dock');
    if (!handle || !dock) return;
    /* The cards: the grabber and the top lines are the handle. Down far or
       fast closes the card, a short pull steps full -> peek, up opens it, a
       tap on the grabber toggles. Only `transform` changes while the finger is
       down. The list keeps its own two states (rest / tuck). */
    handle.addEventListener('pointerdown', (ev) => {
      /* Not the scrubber's buttons or its day picker, which live in the handle. */
      if (ev.target.closest('button, label, input')) return;
      const card = !!st.key && !st.leaving;
      const from = card ? (host().dataset.card === 'full' ? 'full' : 'peek') : st.detent;
      st.drag = { y: ev.clientY, t: ev.timeStamp, from, card, last: ev.clientY };
      dock.classList.add('dragging');
      handle.setPointerCapture?.(ev.pointerId);
    });
    handle.addEventListener('pointermove', (ev) => {
      if (!st.drag) return;
      st.drag.last = ev.clientY;
      const hide = parseFloat(dock.style.getPropertyValue('--dock-hide')) || 0;
      const base = st.drag.card ? (st.drag.from === 'peek' ? hide : 0)
        : st.drag.from === 'tuck' ? dock.getBoundingClientRect().height - TUCK_PX : 0;
      dock.style.transform = `translate3d(0,${Math.max(0, base + (ev.clientY - st.drag.y))}px,0)`;
    });
    const end = (ev) => {
      if (!st.drag) return;
      const d = st.drag;
      st.drag = null;
      const dy = ev.clientY - d.y;
      dock.classList.remove('dragging');
      if (d.card) {
        const out = swipeOutcome(dy, Math.max(1, ev.timeStamp - d.t), d.from);
        if (out === 'dismiss') { closeCard(); return; }
        dock.style.transform = '';
        st.card = out === 'tap' ? (d.from === 'peek' ? 'full' : 'peek') : out;
        paint();
        return;
      }
      dock.style.transform = '';
      if (dy < -40) st.detent = 'rest';
      else if (dy > 40) st.detent = 'tuck';
      paint();
    };
    for (const e of ['pointerup', 'pointercancel']) handle.addEventListener(e, end);
  }

  /* -------------------------------------------------------------- shell */

  function mount() {
    if (st.built) return;
    host().innerHTML = mapShellHtml();
    st.built = true;
    wire();
    watchDock();
  }

  return {
    /** Called by show_() whenever the route lands on this tab. */
    show(key, route) {
      const k = key || null;
      if (st.key !== k) {
        /* Selection rules live in map-select.js; the map is moved below. */
        let back = null, hadSaved = false;
        if (k && !st.key) { st.sel.open(k, cameraNow()); st.card = 'peek'; st.detent = 'rest'; }
        else if (k) st.sel.switchTo(k);
        else { hadSaved = !!st.sel.saved; back = st.sel.close(); }
        st.leaving = false;
        $id('map-dock')?.classList.remove('leaving');
        st.key = k;
        st.tl = null; st.tlFor = null; st.tlErr = null; st.stop = null; st.noLoc = null;
        const recalled = k ? recall(k) : null;
        /* The card is now + today (§4.5); past days are History's. */
        st.day = peopleToday();
        st.fitFor = null; st.trip = recalled && recalled.day === st.day ? recalled.trip : null;
        /* Back to the list: fly to the saved map, or stay where the reader put it. */
        if (!k && hadSaved) {
          st.fitFor = 'pair@@@';
          /* The sheet changing height is not the dock settling: no re-frame for it. */
          st.lastFit = null;
          if (back && st.map) st.map.setView([back.lat, back.lon], back.zoom, { animate: !reducedMotion(), duration: 0.5 });
        }
        st.more = false; st.expanded = null;
        /* Leaving the person page leaves follow behind with it. */
        if (!k) { st.follow = false; st.frame = 'pair'; }
        if (st.edit || st.sheet) closeSheets();
      }
      mount();
      msgs.show(k, route);
      /* Immediately, before the first fetch returns: an age frozen at "12 min
         ago" while twenty minutes pass is the lie this tab exists to prevent,
         so the first thing that happens is a re-stamp of `now`. */
      paint();
      load();
      /* Live location is about the phone in your hand, so the app is asked
         once, the first time a person's own card is opened — never on the
         list, and never in a browser, where `bridge()` is null and this
         returns without doing anything. */
      if (k) readCollector();
      clearTimeout(st.timer);
      /* The fallback poll. casa's own push (onPush) delivers a landed fix at
         once; this only matters when that socket is down. Twenty seconds
         while nobody on the map is moving, five while somebody is: a missed
         push during a drive costs one short tick, not a third of a minute.
         Suspended the moment the tab or the whole page goes away. The ages
         re-render on every tick whether the payload changed or not. */
      const gen = st.pollGen = (st.pollGen || 0) + 1;
      const poll = () => {
        st.timer = setTimeout(async () => {
          if (visible()) await load(); else paint();
          /* A newer show() or a hide() owns the poll now. */
          if (st.pollGen === gen) poll();
          /* Before the first payload nobody is known to be still: short. */
        }, !st.people || anyMoving() ? POLL_MOVING_MS : POLL_MS);
      };
      poll();
    },

    hide() {
      clearTimeout(st.timer);
      st.timer = 0;
      st.pollGen = (st.pollGen || 0) + 1;
      if (st.raf) { cancelAnimationFrame(st.raf); st.raf = 0; }
      st.follow = false;
      st.askedOnOpen = false;
      // A half-written place must not be waiting behind another tab, and its
      // bright circle must not be left on the map for the next visit.
      if (st.edit || st.sheet) closeSheets();
    },

    denied: () => st.denied,

    /**
     * A live state change for a person or a tracker.
     *
     * The filtered stream carries `person.*` for every role but
     * `device_tracker.*` only for an admin, so a tracker event is a bonus
     * that may never arrive — and neither one is ever rendered directly: a
     * person entity can have no coordinates at all, because one driven by a
     * router-based tracker has no GPS to report. The event means "ask the
     * server again, now", nothing more.
     */
    onState(entityId) {
      if (!/^(person|device_tracker)\./.test(String(entityId))) return;
      if (!visible()) return;
      clearTimeout(st.bump);
      st.bump = setTimeout(load, 250);
    },

    /**
     * casa's own push: a point just landed in casa's own store.
     *
     * `onState` above only ever hears from Home Assistant, and there were two
     * holes in that. A `casa:ios` point does not pass through Home Assistant at
     * all, so it produced no event for anybody; and `device_tracker.*` is not
     * readable by the `member` role, so a tracker-only dot — the dog's —
     * produced none for them either. Between them, during a drive the dot moved
     * on the twenty-second timer and nothing else, which is the opposite of
     * live.
     *
     * The server sends only the people this viewer may already see, and sends
     * no coordinates with them: like `onState`, the event means "ask the server
     * again, now" and nothing more. It is an OPTIMISATION — the timer above is
     * untouched and is still what makes this converge, so a missed frame costs
     * at most one tick.
     */
    onPush(keys) {
      if (!Array.isArray(keys) || keys.length === 0) return;
      if (!visible()) return;
      clearTimeout(st.bump);
      /* Short: the server already coalesced for NUDGE_COALESCE_MS. */
      st.bump = setTimeout(load, PUSH_DEBOUNCE_MS);
    },
  };
}
