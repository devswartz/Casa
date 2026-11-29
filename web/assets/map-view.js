/*
 * Map — where everyone is, and where they have been.
 *
 * Renamed from people-view.js. THE TAB IS CALLED Map AND THE API IS CALLED
 * `people`, and the asymmetry is deliberate rather than half a rename: the
 * resource is people and a map is one view of them. More to the point, the
 * tab is rendered only when the session carries the `people` SURFACE and a
 * 404 HIDES it, and config/policy.yaml is gitignored config that lives on
 * the box — so a surface rename out of step with a deploy would not error,
 * the tab would silently vanish. The surface, the routes, the audit strings,
 * the tables and this file's `people-` CSS prefix all keep the old word.
 *
 * The front half of casa's Life360 replacement. Everything this tab does
 * lives in this one file: the markup, the arithmetic, the Leaflet map and the
 * place editor. app.js keeps only a route, a tab and a state hook, because
 * three sessions are editing that file and the smallest possible footprint
 * there is worth a long file here.
 *
 * What it draws arrives shaped from /api/v1/people, /api/v1/places and
 * /api/v1/people/:key/timeline — see docs/design/people.md. This file knows
 * no entity ids and no zone radii of its own, and it never asks the browser
 * for a geolocation: the point of the feature is that the HOUSE knows where
 * you are. The only outbound request a visitor's browser makes is a map tile,
 * through casa's own proxy.
 *
 * Times are 12-hour, explicitly (`hour12: true`) — a 24-hour browser locale
 * does not get to make this the one page in the house that reads 17:04.
 */
import { svg } from './icons.js?v=21';
/* Places are their own vocabulary — a kind key, not a glyph name. See
   places.js for why the two are kept apart. */
import { PLACE_KINDS, placeGlyph } from './places.js?v=21';
import { detailHead, esc, statsHtml } from './parts.js?v=21';

/* One hue per person, so the dot on the map and the chip on the card are
   plainly the same object. Red and amber are left out on purpose: in this app
   they mean "something is wrong", not "this is somebody". */
const HUES = ['200 85%', '322 60%', '150 52%', '268 70%', '186 70%', '42 92%'];
export const peopleHue = (i) => HUES[i % HUES.length];


/* The radius ladder, in feet, so the control always lands on a round number.
   Ends clamp inside the API's 25–20000 m: 100 ft is 30 m, 65600 ft is 20 km. */
const RADII_FT = [100, 150, 200, 250, 330, 400, 500, 650, 800, 1000, 1300, 1600,
  2000, 2600, 3300, 5280, 7920, 10560, 15840, 26400, 42240, 65600];
const FT = 0.3048;
const DEFAULT_FT = 330;             // ≈100 m, the same as a default HA home zone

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

/** "40 min ago" — what the stale treatment leans on. */
export function peopleAgo(ms, now = Date.now()) {
  if (num(ms) == null) return 'at some point';
  const delta = now - Number(ms);
  if (delta < 60_000) return 'just now';
  return `${peopleDur(delta)} ago`;
}

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const peopleToday = () => ymd(new Date());

/** Midnight local, from a YYYY-MM-DD. */
export function peopleDayStart(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1).getTime();
}
const dayShift = (iso, by) => ymd(new Date(peopleDayStart(iso) + by * 86_400_000 + 43_200_000));

export function peopleDayWord(iso) {
  const diff = Math.round((peopleDayStart(peopleToday()) - peopleDayStart(iso)) / 86_400_000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return D(peopleDayStart(iso)).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

/* ------------------------------------------------------------- distances */

/** Miles and feet, because this is the household with the °F thermostat. */
export function peopleDist(m) {
  const n = num(m);
  if (n == null) return '';
  const mi = n / 1609.344;
  if (mi < 0.1) return `${Math.max(10, Math.round((n * 3.28084) / 10) * 10)} ft`;
  if (mi < 10) return `${mi.toFixed(1)} mi`;
  return `${Math.round(mi)} mi`;
}

/* A radius in the units the rest of this tab speaks. Rounded to the nearest
   ten above a thousand feet, because the API stores metres: pick 1000 ft, and
   305 m comes back as 1001, which reads like a typo rather than a radius. */
const ftWord = (ft) => {
  const n = ft >= 1000 ? Math.round(ft / 10) * 10 : ft;
  return n < 2000 ? `${n} ft` : `${(n / 5280).toFixed(1)} mi`;
};

/* The one number the API does not carry: how far a day's track actually ran.
   Thinning upstream can only make this smaller, never larger. */
function haversineM(aLat, aLon, bLat, bLon) {
  const r = Math.PI / 180;
  const dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r;
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(s)));
}
/**
 * The windows the day has no data for, from the timeline's own gap rows.
 *
 * A gap is not a journey and not a stay. The store writes it as its own row
 * rather than letting a stay swallow it, and everything derived from the
 * track here has to respect that or it invents movement that was never
 * recorded.
 */
export function peopleGaps(visits) {
  return (visits || [])
    .filter((v) => v.gap)
    .map((v) => ({ from: num(v.arrived_ms), to: num(v.left_ms) ?? Infinity }))
    .filter((g) => g.from != null);
}

/* Strict on both ends: a segment that merely ENDS where a silence begins (or
   begins where one ends) is the last thing actually observed, and dropping it
   would under-count the day by one leg. Only a segment that genuinely
   straddles the hole is thrown away. */
const spansGap = (a, b, gaps) => gaps.some((g) => a < g.to && b > g.from);

/**
 * The day's track, cut into runs wherever it crosses a window with no data.
 *
 * One continuous polyline through a four-hour hole draws a confident straight
 * line across town that nothing ever observed. Breaking it is the honest
 * picture: two runs with a hole between them.
 */
export function peopleRuns(track, gaps) {
  const runs = [];
  let run = [];
  for (let i = 0; i < (track || []).length; i++) {
    const t = track[i];
    if (i && spansGap(track[i - 1].ts, t.ts, gaps)) { if (run.length > 1) runs.push(run); run = []; }
    run.push([t.lat, t.lon]);
  }
  if (run.length > 1) runs.push(run);
  return runs;
}

/** Metres along the track, never across a hole in it. */
function trackLength(track, gaps = []) {
  let sum = 0;
  for (let i = 1; i < (track || []).length; i++) {
    const a = track[i - 1], b = track[i];
    if (spansGap(a.ts, b.ts, gaps)) continue;
    sum += haversineM(a.lat, a.lon, b.lat, b.lon);
  }
  return sum;
}

/* ---------------------------------------------------------------- people */

const titled = (s) => String(s || '').replace(/[_-]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const firstName = (p) => String(p.name || p.key || '').split(/\s+/)[0];
const hasFix = (p) => num(p.lat) != null && num(p.lon) != null;

/**
 * Where someone is, in one phrase.
 *
 * Inside a place it is the place's name. Outside one it is distance and
 * bearing from home, computed in the house — there is no geocoder in this
 * app and household coordinates never leave the building.
 */
function locWord(p) {
  if (p.place_name) return p.place_name;
  if (num(p.distance_m) != null) {
    const d = peopleDist(p.distance_m);
    return p.bearing ? `${d} ${p.bearing} of home` : `${d} from home`;
  }
  return p.geocode || null;
}

export function peopleWhere(p) {
  const loc = locWord(p);
  if (loc) return loc;
  if (!p.state || p.state === 'unknown') return 'No fix yet';
  return titled(p.state);
}

/**
 * The one phrase that goes first on a card.
 *
 * `gap` is not `stale` and the difference is the whole point of this
 * function. `stale` means the reading is not fresh — an hour-old fix out on a
 * road is still a whereabouts, and it renders as one. `gap` means there is no
 * whereabouts to report at all: the phone has gone quiet somewhere unnamed,
 * and `since_ms` is when the SILENCE began rather than an arrival. So a gap
 * says "No data since 10:04 PM" and never names a place and never says Away —
 * ten days of quiet once derived as a single open away row, which would have
 * read "away since ten days ago" about somebody who slept at home every one
 * of those nights.
 *
 * A named place is exempt, however quiet it goes: "Home since 10 PM" is
 * honest, because a named place does bridge a silence. The store will not set
 * `gap` in that case, and the place still wins here if it ever does.
 */
export function peopleHeadline(p) {
  if (p.place_name) return p.place_name;
  if (p.gap) {
    const began = peopleClock(p.since_ms);
    return began ? `No data since ${began}` : 'No data';
  }
  return peopleWhere(p);
}

/** The short form, for the one-line verdict at the top. */
function shortWhere(p) {
  if (p.place_name) return p.place_name.toLowerCase();
  if (p.gap) return 'no data';
  if (num(p.distance_m) != null) return `${peopleDist(p.distance_m)} away`;
  if (!p.state || p.state === 'unknown') return 'no fix';
  return String(p.state).toLowerCase();
}

/** How long they have been there — or how long ago we last heard anything. */
export function peopleSince(p, now = Date.now()) {
  /* In a gap the coordinates are still the one fact the silence contains, and
     they are worth showing — as a last sighting, explicitly, never as a
     current position. The line above has already said there is no data. */
  if (p.gap && !p.place_name) {
    const where = locWord(p);
    const when = num(p.last_ms) != null ? peopleAgo(p.last_ms, now) : null;
    if (where && when) return `Last seen ${where}, ${when}`;
    if (where) return `Last seen ${where}`;
    if (when) return `Last seen ${when}`;
    return 'No position has been reported';
  }
  /* Not fresh, and no named place to vouch for the position: say how old it
     is rather than presenting a coordinate as current.
     A NAMED place is exempt. It bridges a silence — that is the store's own
     rule and the reason `gap` is never set at one — so a quiet stay there is
     still a stay, and the honest line is "9h · since 9:30 PM" rather than a
     last-seen warning about somebody sitting in their own living room. At the
     real cadence (a burst while moving, nothing while still) every evening at
     home would otherwise read as an alarm. */
  if (p.stale && !p.place_name) {
    if (num(p.last_ms) == null) return '';
    return `Last seen ${peopleAgo(p.last_ms, now)}`;
  }
  const since = num(p.since_ms);
  if (since == null) return '';
  const when = ymd(D(since)) === peopleToday()
    ? peopleClock(since)
    : `${peopleDayWord(ymd(D(since))).toLowerCase()} ${peopleClock(since)}`;
  return `${peopleDur(now - since)} · since ${when}`;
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

/*
 * Is this position actually in doubt?
 *
 * `stale` alone is neither necessary nor sufficient. At a NAMED place a
 * silence is bridged by the place itself, so the amber "last seen" treatment
 * there would put a warning on somebody sitting in their own living room — at
 * the real reporting cadence, every quiet evening. Away from one, a stale
 * coordinate is exactly the thing that needs marking, and a `gap` is doubt by
 * definition whether or not the shorter fuse has also blown.
 */
const inDoubt = (p) => (!!p.stale || !!p.gap) && !p.place_name;

const charging = (p) => {
  const s = String(p.battery_state || '');
  return /charg|full/i.test(s) && !/not[_ ]?charg|discharg/i.test(s);
};

/**
 * Battery, or nothing at all.
 *
 * A phone whose companion app has its sensors switched off at the app level
 * exposes no battery entity at all, and that is a normal configuration here.
 * A person with no battery shows no battery — not "unknown", not 0%.
 */
function batteryHtml(p) {
  const b = num(p.battery);
  if (b == null) return '';
  const pct = Math.max(0, Math.min(100, Math.round(b)));
  const chg = charging(p);
  return `<span class="people-batt${pct <= 20 && !chg ? ' low' : ''}">
      <b>${pct}<i>%</i></b>
      <span class="people-bar"><i style="width:${Math.max(4, pct)}%"></i></span>
      ${chg ? `<s>${svg('bolt')}charging</s>` : ''}
    </span>`;
}

/*
 * A marker's inner HTML — wrapped in an L.divIcon by the controller.
 *
 * A person in a gap gets a hollow mark rather than a solid dot: what is on
 * the map is where they were last SEEN, not where they are, and a filled dot
 * identical to everyone else's would assert the second. Painted inline
 * because styles.css belongs to a section this change may not touch.
 */
const GHOST_PAINT = 'background:transparent;opacity:.62;color:hsl(var(--h) 74%);'
  + 'box-shadow:inset 0 0 0 2px hsl(var(--h) 52%)';

function markerHtml(p, hue, initials) {
  return `<i class="people-mk${inDoubt(p) ? ' stale' : ''}"
    style="--h:${esc(hue)}${p.gap ? `;${GHOST_PAINT}` : ''}"><b>${esc(initials)}</b></i>`;
}

/* ------------------------------------------------------------- the shell */

/*
 * Written once, then left alone.
 *
 * Everything that changes lives in #people-top and #people-body; the map
 * between them is a live Leaflet instance that has to survive a repaint, or
 * the 20-second poll would snatch the map out from under a finger mid-pan.
 *
 * The attribution is ours rather than Leaflet's own control: OpenStreetMap's
 * credit is required and stays visible, and writing it by hand means the page
 * emits no link to anywhere outside this house.
 */
export function peopleShellHtml() {
  return `<div id="people-top" class="people-top"></div>
    <div class="people-mapwrap">
      <div id="people-map" class="people-map"></div>
      <div class="people-mapacts">
        <button class="people-mapbtn" data-people-zoom="1" type="button" aria-label="Zoom in">+</button>
        <button class="people-mapbtn" data-people-zoom="-1" type="button" aria-label="Zoom out">−</button>
        <button class="people-mapbtn" data-people-fit="1" type="button" aria-label="Fit the map">${svg('search')}</button>
      </div>
      <span class="people-attr">© OpenStreetMap contributors</span>
      <p class="people-mapnote" id="people-mapnote" hidden></p>
    </div>
    <div id="people-body" class="people-body"></div>
    <div id="people-sheet" class="people-sheet" hidden></div>`;
}

/** The one-line verdict above the map, or a person page's head and scrubber. */
export function peopleTopHtml(st) {
  if (st.key) return personTopHtml(st);
  const ps = st.people || [];
  if (!ps.length) return '';
  const atHome = ps.filter((p) => p.place_id === 'home' || /^home$/i.test(p.state || ''));
  // Amber for a position actually in doubt, not merely for a quiet phone: a
  // whole household at home all evening is the normal state of this house,
  // not a warning.
  const doubtful = ps.filter(inDoubt);
  const line = atHome.length === ps.length
    ? (ps.length === 1 ? 'Home' : ps.length === 2 ? 'Both home' : 'Everyone home')
    : ps.map((p) => `${firstName(p)} ${shortWhere(p)}`).join(' · ');
  return `<div class="labhd ${doubtful.length ? 'warn' : 'ok'}"><i></i>
    <b>${esc(line)}</b><s>${esc(st.asof ? peopleClock(st.asof) : '')}</s></div>`;
}

function personTopHtml(st) {
  const p = (st.people || []).find((x) => x.key === st.key);
  // The headline and the since line, in that order, the same two facts the
  // card shows. peopleSince() already says its own piece about a stale
  // reading or a silence, so there is no third branch for staleness here.
  const sub = p ? [peopleHeadline(p), peopleSince(p, st.now)].filter(Boolean).join(' · ') : '';
  return detailHead(p ? p.name : titled(st.key), sub, 'People') + scrubHtml(st.day);
}

/** Prev, next, and today always one tap away. */
function scrubHtml(day) {
  const today = peopleToday();
  const atToday = day === today;
  return `<div class="people-scrub">
    <button class="people-mapbtn" data-people-day="${esc(dayShift(day, -1))}" type="button"
      aria-label="Previous day">${svg('chevron_left')}</button>
    <b>${esc(peopleDayWord(day))}</b>
    <button class="people-mapbtn" data-people-day="${esc(dayShift(day, 1))}" type="button"
      aria-label="Next day"${atToday ? ' disabled' : ''}>${svg('chevron_right')}</button>
    ${atToday ? '' : `<button class="pill" data-people-day="${esc(today)}" type="button">Today</button>`}
  </div>`;
}

/* ----------------------------------------------------------- the overview */

function personCard(p, hue, initials, now) {
  // The street, when it is not already the line above it — distance-and-
  // bearing and an address are two different facts, and a person in a gap
  // deserves both as a last sighting; but when there are no coordinates to
  // measure, the line above IS the geocode and repeating it says nothing.
  const geo = !p.place_name && p.geocode && locWord(p) !== p.geocode ? p.geocode : '';
  return `<button class="people-card${inDoubt(p) ? ' stale' : ''}" data-person="${esc(p.key)}"
      style="--h:${esc(hue)}" type="button">
    <span class="people-av"><b>${esc(initials)}</b></span>
    <span class="people-who">
      <b>${esc(p.name)}</b>
      <s class="people-at">${esc(peopleHeadline(p))}</s>
      <s>${esc(peopleSince(p, now))}</s>
      ${geo ? `<s class="people-geo">${esc(geo)}</s>` : ''}
    </span>
    ${batteryHtml(p)}
    <span class="people-go">${svg('chevron_right')}</span>
  </button>`;
}

/**
 * The places list.
 *
 * Everyone who can open this tab sees the geofences, and everyone who can see
 * them can name one: place writes follow the `people` surface rather than a
 * role, so the rows open for anyone the tab opened for. Knowing which circle
 * "Work" actually means is the whole point of the place names on the cards.
 *
 * The non-interactive branch stays for a caller with no session at all, so
 * this never renders a row that would 404 — the house convention is that a
 * thing you may not do does not appear as a button.
 */
function placesHtml(places, canEdit, meHasFix, meOnMap) {
  const rows = (places || []).map((pl) => {
    const ft = Math.round(Number(pl.radius_m || 0) / FT);
    const mirrored = !!pl.ha_zone;
    const [open, close] = canEdit
      ? [`<button class="people-place-row" data-people-place="${esc(pl.id)}" type="button">`, '</button>']
      : ['<div class="people-place-row flat">', '</div>'];
    return `${open}
      <span class="people-plg">${svg(placeGlyph(pl.icon))}</span>
      <span class="people-who"><b>${esc(pl.name)}</b><s>${esc(ftWord(ft))} radius${mirrored ? ' · mirrors a Home Assistant zone' : ''}</s></span>
      ${mirrored ? `<span class="people-lk">${svg('lock')}</span>` : ''}
      ${canEdit ? `<span class="people-go">${svg('chevron_right')}</span>` : ''}
    ${close}`;
  }).join('');
  return `<section class="block"><h3>Places<span>${(places || []).length} on the map</span></h3>
    ${canEdit && meOnMap ? `<div class="pacts">
      <button class="pact" data-people-here="1" type="button"${meHasFix ? '' : ' disabled'}>
        ${svg('home')}<span><b>Add where I am</b>
        <s>${meHasFix ? 'Names the spot your own phone is reporting right now.'
          : 'Needs a fix from your own phone first.'}</s></span></button>
    </div>` : ''}
    ${rows ? `<div class="people-places">${rows}</div>`
      : `<p class="empty">No places yet.${canEdit ? ' Home arrives on its own from the Home Assistant zone.' : ''}</p>`}
    ${canEdit ? '<p class="note">Press and hold anywhere on the map to add a place there.</p>' : ''}
  </section>`;
}

export function peopleBodyHtml(st) {
  if (st.key) return personBodyHtml(st);
  if (st.err) return `<p class="empty">${esc(st.err)}</p>`;
  const ps = st.people;
  if (!ps) return '<p class="empty">loading…</p>';
  const now = st.now || Date.now();
  const ini = peopleInitials(ps);
  const cards = ps.length
    ? `<div class="people-list">${ps.map((p, i) => personCard(p, peopleHue(i), ini.get(p.key) || '?', now)).join('')}</div>`
    : '<p class="empty">Nobody is on the map yet.</p>';
  return cards
    + placesHtml(st.places, st.canEdit, st.meHasFix, st.meOnMap)
    + (st.staleSec ? `<p class="note">A fix older than ${peopleDur(st.staleSec * 1000)} is called out as stale.</p>` : '');
}

/* -------------------------------------------------------------- a person */

/*
 * A hole in the record, dimmed and hatched.
 *
 * The treatment is inline rather than a class because styles.css belongs to
 * a section this change may not touch; it is the one place in this file that
 * carries its own paint. A gap must not look like a place and must not look
 * like Away — it is the phone having said nothing, which is a different fact
 * from somebody having been out.
 */
const GAP_PAINT = 'opacity:.62;background:repeating-linear-gradient(135deg,'
  + 'transparent 0 5px,rgba(255,255,255,.04) 5px 10px)';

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
     line: "6:04 PM – 10:04 PM · last seen at Home". */
  const lastSeen = v.gap && v.last_place_name ? ` · last seen at ${v.last_place_name}` : '';
  return {
    name: v.gap ? (v.place_name || 'No data') : (v.place_name || (v.place_id ? titled(v.place_id) : 'Away')),
    sub: sub + lastSeen,
    value: peopleDur(ms),
    state: v.place_id ? '' : 'idle',
    paint: v.gap ? GAP_PAINT : '',
  };
}

/**
 * Today's open away row, cut at the moment the phone went quiet.
 *
 * `timeline()` renders the stored table faithfully and deliberately does not
 * split a row at read time, so today can come back as "Away 10:04 PM – now"
 * for the very person whose card says "No data since 10:04 PM". Both are true
 * of the table; only one is true of the day. The wall-clock rule is applied
 * here instead: the part of an open away stretch that follows the last fix is
 * a hole, not time spent out, and it is kept out of the Away figure the same
 * way a stored gap row is.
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
    place_id: null,
    place_name: 'No data',
    last_place_id: null,
    last_place_name: null,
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

/*
 * The day, as a list.
 *
 * Deliberately the same `.rows` markup parts.js emits — the same list, the
 * same two-line name, the same right-hand value — written out here only so a
 * gap row can carry the inline paint above. parts.js belongs to another
 * section, and `rowsHtml` has no hook for it.
 */
function visitsHtml(visits, from) {
  const items = visits.map((v) => {
    const r = visitRow(v, from);
    return `<li class="${r.state}"${r.paint ? ` style="${r.paint}"` : ''}>
      <span class="rn"><b>${esc(r.name)}</b>${r.sub ? `<s>${esc(r.sub)}</s>` : ''}</span>
      <span class="rv">${esc(r.value)}</span></li>`;
  }).join('');
  return `<ul class="rows">${items}</ul>`;
}

/**
 * One line, under the track, about how much to trust the numbers above it.
 *
 * Thinning and gaps are the same kind of admission, so they are said once
 * together rather than as two separate apologies.
 */
function dayNote(tl, track, gapMin) {
  const bits = [];
  if (track.length) {
    bits.push(`${track.length} fix${track.length === 1 ? '' : 'es'}${tl.truncated ? ', simplified for this view' : ''}${tl.tz ? ` · ${esc(tl.tz)}` : ''}.`);
    bits.push('Travelled follows the track as stored and never crosses a stretch with no data, so it reads low rather than high.');
  } else {
    bits.push('Visits only — no individual fixes were kept for this day.');
  }
  if (gapMin) bits.push(`${peopleDur(gapMin * 60_000)} of the day has no data at all, and is counted nowhere above.`);
  return `<p class="note">${bits.join(' ')}</p>`;
}

function personBodyHtml(st) {
  if (st.tlErr) return `<p class="empty">${esc(st.tlErr)}</p>`;
  const tl = st.tl;
  if (!tl) return '<p class="empty">loading…</p>';
  const person = (st.people || []).find((x) => x.key === st.key);
  const visits = peopleSplitTail(tl.visits || [], person, st.day, st.now || Date.now());
  const track = tl.track || [];
  if (!visits.length && !track.length) {
    const word = peopleDayWord(st.day);
    const when = word === 'Today' ? 'yet today' : word === 'Yesterday' ? 'yesterday' : `on ${word}`;
    return `<p class="empty">No location recorded ${when}. Nothing was kept for this day.</p>`;
  }
  const from = peopleDayStart(st.day);

  /* Gaps are excluded from every figure here. A four-hour hole is not four
     hours Away, it is not a stop, and the straight line across it is not
     distance travelled — counting any of those turns an absence of data into
     a confident claim, which is the whole bug this row type exists to fix. */
  const real = visits.filter((v) => !v.gap);
  const mins = (vs) => vs.reduce((s, v) => s + (num(v.minutes) || 0), 0);
  const gapMin = mins(visits.filter((v) => v.gap));
  const awayMin = mins(real.filter((v) => !v.place_id));
  const covered = mins(visits);

  const head = `<section class="block"><h3>The day<span>${esc(peopleDayWord(st.day))}</span></h3>
      ${visitsHtml(visits, from)}</section>`;

  /* Mostly hole: the three figures would be arithmetic on almost nothing, so
     they are replaced by the one sentence that is actually true about the day. */
  if (gapMin && covered && gapMin / covered > 0.5) {
    return `<div class="labhd warn"><i></i><b>Mostly no data — nothing was reported for ${esc(peopleDur(gapMin * 60_000))} of this day</b></div>`
      + head + dayNote(tl, track, gapMin);
  }

  const stats = [
    { label: 'Stops', value: String(real.filter((v) => v.place_id).length) },
    { label: 'Away', value: awayMin ? peopleDur(awayMin * 60_000) : '—' },
    { label: 'Travelled', value: track.length > 1 ? peopleDist(trackLength(track, peopleGaps(visits))) : '—' },
  ];
  return statsHtml(stats) + head + dayNote(tl, track, gapMin);
}

/* ------------------------------------------------------- the place editor */

/**
 * The sheet. Rendered ONCE when it opens: the radius readout, the icon
 * selection and the live circle are all updated in place afterwards, because
 * re-rendering would throw away whatever is half-typed in the name field.
 */
function editorHtml(e) {
  const idx = nearestFt(e.radius_m);
  return `<div class="people-card-sheet">
    <h3>${e.id ? 'Edit place' : 'New place'}</h3>
    ${e.mirrored ? `<p class="people-lockmsg">${svg('lock')} This one mirrors the Home Assistant zone
      <b>${esc(e.ha_zone || '')}</b>. Renaming or resizing it here changes casa only — Home
      Assistant's own zone, and the automations that key off it, are untouched. It cannot be
      deleted here: the zone would put it straight back.</p>` : ''}
    <label class="people-field"><em>Name</em>
      <input id="people-name" type="text" value="${esc(e.name || '')}" maxlength="40"
        placeholder="Work, Gym, School" autocomplete="off" enterkeyhint="done"></label>
    <label class="people-field"><em>Radius<b id="people-radv">${esc(ftWord(RADII_FT[idx]))}</b></em>
      <input id="people-rad" type="range" min="0" max="${RADII_FT.length - 1}" step="1" value="${idx}"></label>
    <div class="people-icons">${PLACE_KINDS.map(({ key, word, glyph }) => `
      <button class="people-ic${e.icon === key ? ' on' : ''}" data-people-icon="${key}" type="button">
        ${svg(glyph)}<s>${word}</s></button>`).join('')}</div>
    <p class="people-coord" id="people-coord">${esc(coordWord(e))}</p>
    <p class="people-err" id="people-err" hidden></p>
    <div class="acts">
      <button class="no" data-people-cancel="1" type="button">Cancel</button>
      <button class="yes" data-people-save="1" type="button">Save</button>
    </div>
    ${e.id && !e.mirrored ? '<button class="people-del" data-people-del="1" type="button">Delete this place</button>' : ''}
  </div>`;
}

const coordWord = (e) => `${Number(e.lat).toFixed(5)}, ${Number(e.lon).toFixed(5)} · drag the pin to move it`;

function nearestFt(radiusM) {
  const ft = Number(radiusM) / FT;
  let best = 0;
  for (let i = 1; i < RADII_FT.length; i++) {
    if (Math.abs(RADII_FT[i] - ft) < Math.abs(RADII_FT[best] - ft)) best = i;
  }
  return Number.isFinite(ft) ? best : RADII_FT.indexOf(DEFAULT_FT);
}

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
    css.href = '/assets/vendor/leaflet.css?v=21';
    const js = document.createElement('script');
    js.src = '/assets/vendor/leaflet.js?v=21';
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
 * The whole tab, as one object. app.js holds the route and the tab button and
 * calls show/hide/onState; nothing else about People lives over there.
 *
 * deps: { host, api, apiJson, banner, confirmSheet, me, visible, go, onDenied }
 */
export function createMapTab(deps) {
  const { host, api, apiJson, banner, confirmSheet, me, visible, go, onDenied } = deps;
  /* Scoped to this tab's own host, not the whole document.
     The ids are all `people-`-prefixed and the live app has exactly one of
     these, so a document-wide lookup worked — right up until a second
     instance existed (a design harness rendering two states side by side),
     at which point the second one silently painted into the first one's
     shell. Falling back to the document keeps it working if the host is
     somehow not an ancestor. */
  const $id = (id) => host()?.querySelector(`#${id}`) || document.getElementById(id);

  const st = {
    people: null, asof: 0, staleSec: 0, places: [], placesLoaded: false,
    err: null, denied: false, now: Date.now(),
    key: null, day: peopleToday(), tl: null, tlFor: null, tlErr: null,
    built: false, timer: 0, bump: 0, fitFor: null, hasView: false,
    L: null, map: null, tiles: null, mapErr: null,
    marks: new Map(), halos: new Map(), circles: new Map(), labels: new Map(),
    line: null, lineSig: "", dots: [], edit: null, editMark: null, editCircle: null, press: null,
  };

  // Anyone who can open this tab can name a place — the owner's own call,
  // 2026-11-28. The server agrees: place writes follow the `people` surface
  // rather than a role, so there is nothing here to keep in step with it.
  const canEdit = () => !!me();

  /**
   * Which row is the signed-in person.
   *
   * `is_me` is set server-side from the session, so this file does not have
   * to work out that a casa username and a person key refer to the same
   * human. An earlier pass matched the username against the key and then
   * against a first name, which held only for as long as nobody's casa login
   * differed from their name.
   *
   * A signed-in user who is not a configured person has no row at all, and
   * "Add where I am" is then not offered rather than guessing at somebody
   * else's coordinates.
   */
  const mePerson = () => (st.people || []).find((p) => p.is_me === true) || null;

  /* ---------------------------------------------------------- fetching -- */

  async function load() {
    try {
      const d = await apiJson('/api/v1/people');
      st.people = d.people || [];
      st.asof = d.asof_ms || Date.now();
      st.staleSec = d.stale_sec || st.staleSec;
      st.err = null;
    } catch (err) {
      // 404 is the house's "not for you". Hide the tab rather than show a
      // broken one; a 403 would have confirmed the thing exists.
      if (/404/.test(err.message)) { st.denied = true; onDenied?.(); return; }
      st.err = st.people ? null : 'People is unavailable right now.';
    }
    if (!st.placesLoaded) {
      try { st.places = sortPlaces((await apiJson('/api/v1/places')).places || []); st.placesLoaded = true; }
      catch { st.places = []; }
    }
    if (st.key) await loadTimeline();
    paint();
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

  /* ------------------------------------------------------------ painting */

  function paint() {
    if (!st.built) return;
    st.now = Date.now();
    const top = $id('people-top'), body = $id('people-body');
    if (!top || !body) return;
    const mine = mePerson();
    const view = { ...st, canEdit: canEdit(), meOnMap: !!mine, meHasFix: !!(mine && hasFix(mine)) };
    top.innerHTML = peopleTopHtml(view);
    body.innerHTML = peopleBodyHtml(view);
    syncMap();
  }

  function note(msg) {
    const n = $id('people-mapnote');
    if (!n) return;
    n.textContent = msg || '';
    n.hidden = !msg;
  }

  /* ----------------------------------------------------------- the map -- */

  async function syncMap() {
    const el = $id('people-map');
    if (!el || st.mapErr) return;
    let L = st.L;
    if (!L) {
      try { L = st.L = await loadLeaflet(); }
      catch { st.mapErr = true; note('The map could not load.'); return; }
      if (!$id('people-map')) return;
    }
    if (!st.map) {
      st.map = L.map(el, {
        attributionControl: false,        // ours is in the shell, and links nowhere
        zoomControl: false,               // ours is in the house's own buttons
        minZoom: 3, maxZoom: 19, zoomSnap: 0.5,
        /* Pinch, pan and inertia are exactly why Leaflet is vendored rather
           than hand-rolled. All three are Leaflet defaults; they are named
           here so nobody switches them off tidying up. */
        touchZoom: true, dragging: true, inertia: true, tapHold: true,
      });
      st.tiles = L.tileLayer('/api/v1/tiles/{z}/{x}/{y}.png', {
        minZoom: 3, maxZoom: 19, keepBuffer: 2, className: 'people-tile',
        /* Attribution is rendered in the shell, not by a control — but the
           option is honest about where the pixels come from. */
        attribution: '© OpenStreetMap contributors',
      }).addTo(st.map);
      wireMap(L);
    }
    // The container is display:none while another tab is up, so Leaflet can
    // have measured it at zero. Only re-measure when there is something to
    // measure — telling it the map is 0 px wide helps nobody.
    if (el.clientWidth && st.map.getSize().x !== el.clientWidth) st.map.invalidateSize({ animate: false });

    const people = (st.people || []).filter(hasFix);
    const shown = st.key ? people.filter((p) => p.key === st.key) : people;
    const hues = new Map((st.people || []).map((p, i) => [p.key, peopleHue(i)]));
    const ini = peopleInitials(st.people || []);

    /* Nothing has a position and there is not even a place to centre on, so
       there is no view to set yet — Leaflet refuses a marker without one, and
       it loads no tiles until it has one either. */
    const pts = collect(shown);
    if (!st.hasView && !pts.length) { note('Waiting for a position.'); return; }
    note('');

    /* The map re-frames itself when the PAGE changes — overview to a person,
       one day to another, or the Fit button — and never otherwise. An earlier
       pass keyed this off the number of points too, which looked tidier and
       meant a fix arriving mid-pan snatched the map back; a map that moves
       under your finger is worse than one that needs a tap to re-centre.
       It happens before the layers go on, because Leaflet will not take a
       marker until the map has a view at all. */
    const fitFor = `${st.key || 'all'}@${st.key ? st.day : ''}`;
    if (pts.length && (!st.hasView || st.fitFor !== fitFor)) { fitTo(L, pts); st.fitFor = fitFor; }

    syncPlaces(L);
    syncTrack(L);
    syncMarks(L, shown, hues, ini);
    syncEditLayers(L);
  }

  /** Everything the map should try to hold in view. */
  function collect(shown) {
    const pts = shown.map((p) => [p.lat, p.lon]);
    if (st.key && st.tl) {
      for (const t of st.tl.track || []) if (num(t.lat) != null) pts.push([t.lat, t.lon]);
      for (const v of st.tl.visits || []) if (num(v.lat) != null) pts.push([v.lat, v.lon]);
    }
    if (!pts.length) {
      const home = (st.places || []).find((p) => p.id === 'home') || (st.places || [])[0];
      if (home) pts.push([home.lat, home.lon]);
    }
    return pts;
  }

  function fitTo(L, pts) {
    if (!pts.length) return;
    if (pts.length === 1) st.map.setView(pts[0], st.hasView ? Math.max(st.map.getZoom(), 15) : 16);
    else st.map.fitBounds(L.latLngBounds(pts), { padding: [34, 34], maxZoom: 16 });
    st.hasView = true;
  }

  const divIcon = (L, html) => L.divIcon({ html, className: 'people-icon', iconSize: [34, 42], iconAnchor: [17, 42] });

  function syncMarks(L, people, hues, ini) {
    const want = new Set();
    for (const p of people) {
      want.add(p.key);
      const html = markerHtml(p, hues.get(p.key) || HUES[0], ini.get(p.key) || '?');
      let m = st.marks.get(p.key);
      if (!m) {
        m = L.marker([p.lat, p.lon], {
          icon: divIcon(L, html), keyboard: false, zIndexOffset: 600,
          // The hover/long-press label says which fact the pin is, too.
          title: p.gap ? `${p.name} — last seen ${peopleAgo(p.last_ms)}` : p.name,
        });
        m.on('click', () => go(`people/${p.key}`));
        m.addTo(st.map);
        st.marks.set(p.key, m);
      } else {
        m.setLatLng([p.lat, p.lon]);
        if (m._peopleHtml !== html) {
          // setIcon rebuilds the element, and Leaflet re-applies options.title
          // to it, so the label follows a person in and out of a silence.
          // Guarded: a throw in here would take down the whole repaint, and a
          // tooltip is not worth a blank tab.
          if (m.options) m.options.title = p.gap ? `${p.name} — last seen ${peopleAgo(p.last_ms)}` : p.name;
          m.setIcon(divIcon(L, html));
        }
      }
      m._peopleHtml = html;

      /* A quiet ring at the radius the phone actually claims, and only when
         that number is bad enough to matter. Capped so a 20 km GPS shrug
         does not paint over the county. */
      const acc = num(p.accuracy);
      let h = st.halos.get(p.key);
      if (acc != null && acc > 120) {
        const r = Math.min(acc, 5000);
        if (!h) { h = L.circle([p.lat, p.lon], { radius: r, className: 'people-halo', interactive: false }).addTo(st.map); st.halos.set(p.key, h); }
        else { h.setLatLng([p.lat, p.lon]); h.setRadius(r); }
      } else if (h) { h.remove(); st.halos.delete(p.key); }
    }
    for (const [k, m] of [...st.marks]) if (!want.has(k)) { m.remove(); st.marks.delete(k); }
    for (const [k, h] of [...st.halos]) if (!want.has(k)) { h.remove(); st.halos.delete(k); }
  }

  /** Places are on the map at all times: a geofence you can see, not guess. */
  function syncPlaces(L) {
    const want = new Set();
    for (const pl of st.places || []) {
      if (num(pl.lat) == null || num(pl.lon) == null) continue;
      want.add(pl.id);
      const ll = [pl.lat, pl.lon];
      const r = Math.max(10, Number(pl.radius_m) || 10);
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

      const html = `<i class="people-pl${editing ? ' editing' : ''}"><span class="people-plg">${svg(placeGlyph(pl.icon))}</span><b>${esc(pl.name)}</b></i>`;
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
        if (lab._peopleHtml !== html) lab.setIcon(L.divIcon({ html, className: 'people-labelwrap', iconSize: null }));
      }
      lab._peopleHtml = html;
    }
    for (const [k, c] of [...st.circles]) if (!want.has(k)) { c.remove(); st.circles.delete(k); }
    for (const [k, l] of [...st.labels]) if (!want.has(k)) { l.remove(); st.labels.delete(k); }

    /* Smallest circle on top.
     *
     * A place can sit inside another one — Home inside a two-mile "Town", say
     * — and SVG hit-testing gives the tap to whichever path was drawn last.
     * Without this, tapping Home would open Town, which is both wrong and
     * impossible to work out from looking at it. Front-to-back by radius,
     * descending, leaves the tightest geofence frontmost. */
    [...st.circles.values()]
      .sort((a, b) => b.getRadius() - a.getRadius())
      .forEach((c) => c.bringToFront());
  }

  /** The open person's day, drawn as one line with a dot at every stop. */
  function syncTrack(L) {
    const track = st.key && st.tl ? (st.tl.track || []).filter((t) => num(t.lat) != null) : [];
    // Rebuilding the line on every 20-second poll would flicker it, so the
    // day's identity and length are the signature that something changed.
    const sig = `${st.key || ''}@${st.tlFor || ''}@${track.length}@${(st.tl?.visits || []).length}`;
    if (st.lineSig === sig) return;
    st.lineSig = sig;
    if (st.line) { st.line.remove(); st.line = null; }
    for (const d of st.dots) d.remove();
    st.dots = [];
    /* One polyline, but cut wherever the day has no data: Leaflet takes an
       array of runs and draws them as separate strokes, so a four-hour hole
       is a hole rather than a straight line across town that nothing ever
       observed. */
    const person = (st.people || []).find((p) => p.key === st.key);
    const runs = peopleRuns(track, peopleGaps(peopleSplitTail(st.tl?.visits || [], person, st.day)));
    if (runs.length) {
      st.line = L.polyline(runs, {
        className: 'people-line', interactive: false, smoothFactor: 1.2,
      }).addTo(st.map);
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
    /* Long-press to drop a pin.
     *
     * Leaflet's own TapHold raises `contextmenu` on iOS Safari (and a real
     * right-click raises it on a desktop), but not on every Android browser,
     * so there is a pointer-timer as well. Both land in dropPin(), which
     * ignores a second call inside a second — belt and braces, not two pins.
     */
    st.map.on('contextmenu', (ev) => { ev.originalEvent?.preventDefault?.(); dropPin(ev.latlng); });

    const el = st.map.getContainer();
    const clear = () => { if (st.press) { clearTimeout(st.press.t); st.press = null; } };
    el.addEventListener('pointerdown', (ev) => {
      // A second finger means a pinch, not a hold.
      if (!ev.isPrimary) { clear(); return; }
      if (!canEdit() || ev.button === 2 || st.edit) return;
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
       of a place seeded from an HA zone — renaming or resizing Home in casa
       without touching Home Assistant's own zone is the point of casa owning
       a places table — and only DELETE is refused, with a 409. So the editor
       says loudly where the place came from and takes the Delete button away,
       rather than pretending the fields are read-only. */
    st.edit = pl
      ? {
        id: pl.id, name: pl.name, lat: pl.lat, lon: pl.lon, radius_m: pl.radius_m,
        icon: pl.icon || null, mirrored: !!pl.ha_zone, ha_zone: pl.ha_zone || null,
      }
      : {
        id: null, name: '', lat: seed.lat, lon: seed.lon,
        radius_m: Math.round(DEFAULT_FT * FT), icon: null, mirrored: false, ha_zone: null,
      };
    const sheet = $id('people-sheet');
    sheet.innerHTML = editorHtml(st.edit);
    sheet.hidden = false;
    syncMap();
    // A pin dropped on the map wants the keyboard; an edit does not steal it.
    if (!st.edit.id) setTimeout(() => $id('people-name')?.focus(), 60);
  }

  function closeEditor() {
    st.edit = null;
    const sheet = $id('people-sheet');
    if (sheet) { sheet.hidden = true; sheet.innerHTML = ''; }
    dropEditLayers();
    syncMap();
  }

  function dropEditLayers() {
    if (st.editMark) { st.editMark.remove(); st.editMark = null; }
    if (st.editCircle) { st.editCircle.remove(); st.editCircle = null; }
  }

  /** The pin you drag and the circle that follows the radius control. */
  function syncEditLayers(L) {
    const e = st.edit;
    if (!e) { dropEditLayers(); return; }
    const ll = [e.lat, e.lon];
    if (!st.editCircle) {
      st.editCircle = L.circle(ll, { radius: e.radius_m, className: 'people-editring', interactive: false }).addTo(st.map);
    } else { st.editCircle.setLatLng(ll); st.editCircle.setRadius(e.radius_m); }
    const pinHtml = `<i class="people-mk pin"><b>${svg(placeGlyph(e.icon))}</b></i>`;
    if (!st.editMark) {
      st.editMark = L.marker(ll, {
        icon: divIcon(L, pinHtml), draggable: true, autoPan: true, zIndexOffset: 900,
      }).addTo(st.map);
      st.editMark.on('drag', () => {
        const p = st.editMark.getLatLng();
        st.edit.lat = p.lat; st.edit.lon = p.lng;
        st.editCircle?.setLatLng(p);
        const c = $id('people-coord');
        if (c) c.textContent = coordWord(st.edit);
      });
    } else {
      st.editMark.setLatLng(ll);
      if (st.editMark._peopleHtml !== pinHtml) st.editMark.setIcon(divIcon(L, pinHtml));
    }
    st.editMark._peopleHtml = pinHtml;
    if (!st.hasView) fitTo(L, [ll]);
  }

  function sheetErr(msg) {
    const p = $id('people-err');
    if (!p) return;
    p.textContent = msg || '';
    p.hidden = !msg;
  }

  /*
   * Why a write failed, in words rather than a status code.
   *
   * 400 and 409 carry a deliberate, user-facing `message` from routes.ts (the
   * radius bounds, or what to do about a mirrored HA zone), and it is better
   * copy than a second version of the same sentence written here. Everything
   * else gets house words: a 404 is "not for you", and that is all it says.
   */
  function writeMsg(status, name, body) {
    const own = typeof body?.message === 'string' ? body.message : null;
    if (status === 404) return 'That is not something you can change.';
    if (status === 409) return own || `${name} mirrors a Home Assistant zone, so it stays where it is.`;
    if (status === 400 || status === 422) return own || 'That name, position or radius was refused.';
    return 'That did not save. Nothing changed.';
  }
  const bodyOf = async (r) => { try { return await r.json(); } catch { return {}; } };

  /**
   * The saved place out of a write's response.
   *
   * POST and PATCH answer `{ place, people }` and DELETE answers
   * `{ ok, id, people }`, so the envelope is what runs: `absorb` below takes
   * that `people` — already filtered to what the caller may see, already
   * carrying `is_me` — and the loop closes from the write's own response
   * with no second request. The bare-Place branch is kept only as a floor
   * under an older server, and it is the branch that costs a re-read.
   */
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
    const name = ($id('people-name')?.value || '').trim();
    if (!name) { sheetErr('Give it a name.'); return; }
    const body = {
      name, lat: Number(e.lat), lon: Number(e.lon),
      radius_m: Math.round(Number(e.radius_m)), icon: e.icon || null,
    };
    e.saving = true;
    const before = st.places.slice();
    const tmp = e.id || `people-new-${Date.now()}`;
    // Optimistic: the circle and the row appear now. A refusal puts the old
    // list straight back and says so.
    st.places = sortPlaces(e.id
      ? st.places.map((p) => (p.id === e.id ? { ...p, ...body } : p))
      : [...st.places, { id: tmp, ha_zone: null, ...body }]);
    closeEditor();
    paint();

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
    // A place dropped where someone is standing flips their card to "at Work"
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
      body: 'The geofence goes away and this spot stops being named on the map. It cannot be undone.',
      yes: 'Delete',
      onYes: () => remove(id, name),
    });
    closeEditor();
  }

  async function remove(id, name) {
    const before = st.places.slice();
    st.places = st.places.filter((p) => p.id !== id);
    paint();
    const r = await api(`/api/v1/places/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const d = await bodyOf(r);
    // 409 means it mirrors an HA zone and would be re-seeded on the next
    // start. The Delete button is not offered for one of those, so this is
    // the belt to that braces — and it rolls the row back rather than
    // leaving the map saying something that is not true.
    if (!r.ok) { st.places = before; paint(); banner(writeMsg(r.status, name, d)); return; }
    if (!absorb(d)) load();
    banner(`${name} deleted.`, 'ok');
  }

  /* ------------------------------------------------------------- events */

  function wire() {
    const el = host();
    el.addEventListener('click', (ev) => {
      if (ev.target.closest('[data-back]')) { history.back(); return; }

      const zoom = ev.target.closest('[data-people-zoom]');
      if (zoom) { st.map?.[Number(zoom.dataset.peopleZoom) > 0 ? 'zoomIn' : 'zoomOut'](); return; }
      if (ev.target.closest('[data-people-fit]')) { st.fitFor = null; syncMap(); return; }

      const day = ev.target.closest('[data-people-day]');
      if (day) {
        if (day.disabled) return;
        st.day = day.dataset.peopleDay;
        st.tl = null; st.tlFor = null; st.tlErr = null; st.fitFor = null;
        paint();
        loadTimeline().then(paint);
        return;
      }

      // The editor's own taps, before anything underneath it.
      if (ev.target.closest('[data-people-cancel]')) { closeEditor(); return; }
      if (ev.target.closest('[data-people-save]')) { save(); return; }
      if (ev.target.closest('[data-people-del]')) { askDelete(); return; }
      const ic = ev.target.closest('[data-people-icon]');
      if (ic) {
        if (!st.edit) return;
        st.edit.icon = st.edit.icon === ic.dataset.peopleIcon ? null : ic.dataset.peopleIcon;
        for (const b of host().querySelectorAll('[data-people-icon]')) {
          b.classList.toggle('on', b.dataset.peopleIcon === st.edit.icon);
        }
        syncMap();
        return;
      }

      if (ev.target.closest('[data-people-here]')) {
        const mine = mePerson();
        if (mine && hasFix(mine)) openEditor(null, { lat: mine.lat, lon: mine.lon });
        else if (mine) banner('Your own phone has not reported a position yet.');
        else banner('You are not one of the people on this map, so there is no "here" to use.');
        return;
      }
      const place = ev.target.closest('[data-people-place]');
      if (place) { openEditor(place.dataset.peoplePlace); return; }

      const who = ev.target.closest('[data-person]');
      if (who) go(`people/${who.dataset.person}`);
    });

    // Done on the keyboard saves it, like any one-field form.
    el.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && ev.target.id === 'people-name') { ev.preventDefault(); save(); }
    });

    // The radius control. The circle on the map is the real readout.
    el.addEventListener('input', (ev) => {
      if (ev.target.id !== 'people-rad' || !st.edit) return;
      const ft = RADII_FT[Math.max(0, Math.min(RADII_FT.length - 1, Number(ev.target.value)))];
      st.edit.radius_m = Math.round(ft * FT);
      const out = $id('people-radv');
      if (out) out.textContent = ftWord(ft);
      st.editCircle?.setRadius(st.edit.radius_m);
    });
  }

  /* -------------------------------------------------------------- shell */

  function mount() {
    if (st.built) return;
    host().innerHTML = peopleShellHtml();
    st.built = true;
    wire();
  }

  return {
    /** Called by show_() whenever the route lands on this tab. */
    show(key) {
      const k = key || null;
      if (st.key !== k) {
        st.key = k;
        st.tl = null; st.tlFor = null; st.tlErr = null;
        st.day = peopleToday();
        st.fitFor = null;
        if (st.edit) closeEditor();
      }
      mount();
      paint();
      load();
      clearInterval(st.timer);
      // Twenty seconds: a dot that is a third of a minute behind is still a
      // useful dot, and the poll is suspended the moment the tab or the whole
      // page goes away.
      st.timer = setInterval(() => { if (visible()) load(); }, 20_000);
    },

    hide() {
      clearInterval(st.timer);
      // A half-written place must not be waiting behind another tab, and its
      // bright circle must not be left on the map for the next visit.
      if (st.edit) closeEditor();
    },

    denied: () => st.denied,

    /**
     * A live state change for a person or a tracker.
     *
     * The filtered stream carries `person.*` for every role but
     * `device_tracker.*` only for an admin, so a tracker event is a bonus
     * that may never arrive — and neither one is ever rendered directly: a
     * person entity can have no coordinates at all — one driven by a
     * router-based tracker has no GPS to report. The event means "ask the
     * server again, now", nothing more.
     */
    onState(entityId) {
      if (!/^(person|device_tracker)\./.test(String(entityId))) return;
      if (!visible()) return;
      clearTimeout(st.bump);
      st.bump = setTimeout(load, 250);
    },
  };
}
