/*
 * The Map tab's browser half.
 *
 * Three things are tested here and they are each here for a reason.
 *
 *  1. THE JOURNEY RULE, which is the part of this feature that can silently
 *     become a lie. A gap promoted to a trip is a confident line drawn across
 *     town through a period nothing was observed; the inverse of this rule
 *     once merged ten days of real history into a single open away row 238
 *     hours long, about somebody who slept at home every one of those nights.
 *     It is tested in both directions.
 *
 *  2. THE FAULT BAR, which is the one amber element on the tab. It has to
 *     fire on a real fault and MUST NOT fire on an ordinary quiet evening: if
 *     it is on screen on a normal night the threshold is wrong and the
 *     feature has failed the same test an earlier revision's amber failed.
 *
 *  3. THE COPY, because copy is what the owner rejected about the first
 *     draft. The design's complete on-screen vocabulary is
 *     docs/design/map/proposal.md §12, and anything outside it should not be
 *     on the screen — so the words that revision banned are grepped out of
 *     the module, and the words it kept are asserted to still be rendered.
 *
 * The household is Devon, Vida and Miley the dog, here as everywhere. The
 * coordinates are a test fixture's and are not anybody's.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  COARSE_MS, PLACE_RADIUS_M, SILENT_MS, ago, canAsk, dayHtml, dockListHtml,
  editorSheetHtml, faultOf, fixesIn, isPet, isRecent, isRough, kindOf,
  mapHandleHtml, mapShellHtml, memberRow, peopleInitials, personActsHtml, pinHtml,
  placesSheetHtml, routeRuns, runMetres, tripRows, whenWord, whereLine,
  collectorActsHtml, collectorPlaces, collectorStepFor, enrolCollector, collectorProblem,
  standDownIfRevoked, stopTarget, stopCardHtml, tripCardHtml, tripKey, tripNav, tripTitle,
} from '../web/assets/map-view.js';
import { PLACE_KINDS, placeGlyph } from '../web/assets/places.js';
import { thinTrack } from '../dist/people.js';

const SRC = readFileSync(new URL('../web/assets/map-view.js', import.meta.url), 'utf8');

/** The module with every comment removed, so a word in prose ABOUT the code
 *  is not mistaken for a word on the screen. */
const decomment = (text) => text
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');

const CODE = decomment(SRC);

/**
 * Every string literal in the module, reduced to the text that would reach a
 * reader: markup stripped, interpolations removed, and anything that is
 * plainly an identifier rather than prose discarded.
 */
function proseLiterals(src) {
  const out = [];
  for (const m of src.matchAll(/'([^'\\\n]*)'|"([^"\\\n]*)"|`([^`\\]*)`/g)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? '';
    const text = raw
      .replace(/\$\{[^}]*\}/g, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[a-z-]+="[^"]*"?/gi, ' ')
      .trim();
    if (!text || !/[A-Za-z]{2}/.test(text)) continue;
    // A bare kebab / snake / dotted token is a class, an id, a kind key or a
    // path — not something a person reads. Leading and trailing separators
    // are allowed because a literal is often one half of a built id.
    if (/^[-_./]*[a-z0-9]+([-_./][a-z0-9]+)*[-_./]*$/.test(text)) continue;
    if (/^[a-z-]+:/.test(text)) continue;                 // a CSS declaration
    /* An attribute selector — `[data-map-live]` — is a selector and can never
       be screen text; the rule above misses it only because of the brackets.
       Without this, any banned word appearing in a data-attribute NAME reads
       as copy, which is a false positive rather than a caught lie. The
       attribute's VALUE still cannot hide anything: a selector has none, and
       a rendered `data-x="…"` is stripped as markup before this point. */
    if (/^\[[^\]]*\]$/.test(text)) continue;
    out.push(text);
  }
  return out;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 10, 20, 8, 0, 0);
/* A fixture's coordinates, not the household's — the same ones the store
   suite uses. */
const HOME = { lat: 41.5, lon: -93.6 };
const north = (m) => ({ lat: HOME.lat + m / 111195, lon: HOME.lon });

const visit = (over = {}) => ({
  id: 1, place_id: null, place_name: 'Away',
  arrived_ms: T0, left_ms: T0 + 30 * MIN, minutes: 30,
  lat: HOME.lat, lon: HOME.lon, gap: false,
  last_place_id: null, last_place_name: null, ...over,
});
const fix = (atMin, m) => ({ ts: T0 + atMin * MIN, ...north(m), accuracy: 10 });

const DEVON = {
  key: 'devon', name: 'Devon', is_me: true, kind: 'person', locate: true,
  place_id: null, place_name: null, lat: HOME.lat, lon: HOME.lon,
  distance_m: 4184, bearing: 'NNW', battery: 46, battery_at: Date.now(), battery_state: null,
  last_ms: T0, since_ms: T0, stale: false, gap: false, accuracy: 12, state: 'away',
};
const VIDA = {
  key: 'vida', name: 'Vida', is_me: false, kind: 'person', locate: true,
  place_id: 'vidas-work', place_name: "Vida's Work", lat: HOME.lat, lon: HOME.lon,
  distance_m: 3200, bearing: null, battery: null, battery_state: null,
  last_ms: T0 - 3 * HOUR, since_ms: T0 - 3 * HOUR, stale: true, gap: false,
  accuracy: null, state: "Vida's Work",
};
const MILEY = {
  key: 'miley', name: 'Miley', is_me: false, kind: 'tracker', locate: false,
  place_id: 'home', place_name: 'Home', lat: HOME.lat, lon: HOME.lon,
  distance_m: 0, bearing: null, battery: 72, battery_at: Date.now(), battery_state: 'charging',
  last_ms: T0 - 20 * MIN, since_ms: T0 - 9 * HOUR, stale: false, gap: false,
  accuracy: 8, state: 'home',
};
const HOUSEHOLD = [DEVON, VIDA, MILEY];
const stateOf = (over = {}) => ({
  people: HOUSEHOLD, places: [], key: null, day: '2026-11-20',
  now: T0, asof: T0, tl: null, trip: null, offline: false,
  asking: null, failed: null, ...over,
});

/* ======================================================= the journey rule */

test('A SILENCE IS NEVER A JOURNEY, whatever its duration or its evidence', () => {
  for (const minutes of [1, 30, 240, 14_280 /* 238 hours, the real bug */]) {
    const hole = visit({ gap: true, lat: null, lon: null, left_ms: T0 + minutes * MIN, minutes });
    assert.equal(kindOf(hole, []), 'gap', `${minutes} min`);
    assert.equal(kindOf(hole, [fix(0, 0), fix(20, 5000)]), 'gap',
      `${minutes} min, with fixes wrongly handed to it`);
  }
});

test('a row with no coordinates can never be promoted', () => {
  const nowhere = visit({ lat: null, lon: null });
  assert.notEqual(kindOf(nowhere, [fix(0, 0), fix(20, 5000)]), 'journey');
});

test('a named place is a stay, and an away row needs fixes that moved', () => {
  assert.equal(kindOf(visit({ place_id: 'home' }), [fix(0, 0), fix(20, 9000)]), 'stay');
  assert.equal(kindOf(visit(), []), 'stay');
  assert.equal(kindOf(visit(), [fix(0, 0)]), 'stay');
  assert.equal(kindOf(visit(), [fix(0, 0), fix(20, PLACE_RADIUS_M - 20)]), 'stay',
    'just inside one radius is a phone that did not go anywhere');
  assert.equal(kindOf(visit(), [fix(0, 0), fix(20, PLACE_RADIUS_M + 20)]), 'journey',
    'just outside it is travel, evidenced');
  assert.equal(kindOf(visit(), [fix(0, 0), fix(20, 3000)]), 'journey');
});

test('the server has the last word on what a row is', () => {
  /* `kind` arrives in the payload and the browser does not get a second
     opinion — the derivation above it is only the floor under a fixture or an
     older server. Asserted in the direction that matters: a row the server
     calls a hole stays a hole even when the browser's own arithmetic would
     have promoted it. */
  const moved = [fix(0, 0), fix(20, 5000)];
  assert.equal(kindOf(visit({ kind: 'gap' }), moved), 'gap');
  assert.equal(kindOf(visit({ kind: 'stay' }), moved), 'stay');
  assert.equal(kindOf(visit({ kind: 'journey' }), []), 'journey');
  // Garbage in that field falls back to deriving rather than rendering it.
  assert.equal(kindOf(visit({ kind: 'drive' }), moved), 'journey');
});

test('a journey is named by where it ENDED, from the next row in the list', () => {
  const visits = [
    visit({ place_id: 'home', place_name: 'Home', arrived_ms: T0, left_ms: T0 + 60 * MIN }),
    visit({ id: 2, arrived_ms: T0 + 60 * MIN, left_ms: T0 + 85 * MIN }),
    visit({ id: 3, place_id: 'work', place_name: 'Work', arrived_ms: T0 + 85 * MIN, left_ms: T0 + 200 * MIN }),
    visit({ id: 4, arrived_ms: T0 + 200 * MIN, left_ms: null }),
  ];
  const track = [fix(60, 0), fix(70, 1500), fix(85, 4000), fix(200, 4000), fix(215, 200)];
  const rows = tripRows(visits, track, T0 + 220 * MIN);
  assert.deepEqual(rows.map((r) => r.kind), ['stay', 'journey', 'stay', 'journey']);
  assert.equal(rows[1].to, 'Work');
  // The last journey is still going, so it ends nowhere named and says so by
  // not naming one.
  assert.equal(rows[3].to, null);
});

/* ========================================================== drawing a route */

test('a segment is solid under two minutes and dashed over, per segment', () => {
  const dense = [fix(0, 0), fix(1, 500), fix(2, 1000), fix(3, 1500)];
  assert.equal(isRough(dense), false);
  assert.deepEqual(routeRuns(dense).map((r) => r.rough), [false]);
  assert.equal(routeRuns(dense)[0].line.length, 4, 'one polyline per RUN, not per pair');

  const sparse = [fix(0, 0), fix(6, 3000), fix(12, 6000)];
  assert.equal(isRough(sparse), true);
  assert.deepEqual(routeRuns(sparse).map((r) => r.rough), [true]);

  // Mixed: traced, then a quiet stretch, then traced again. Three runs, and
  // the dashed one is the middle.
  const mixed = [fix(0, 0), fix(1, 500), fix(20, 9000), fix(21, 9500)];
  assert.deepEqual(routeRuns(mixed).map((r) => r.rough), [false, true, false]);
  assert.equal(COARSE_MS, 2 * MIN);
});

test('A THINNED TRACK IS NEVER DRAWN MORE CONFIDENTLY THAN THE FULL ONE', () => {
  /*
   * Thinning only ever REMOVES points, so it can only make a segment look
   * LONGER in time — never shorter. That is the whole reason no extra server
   * field is needed to decide the dashing, and it is the safe direction: a
   * thinned dense route is drawn more cautiously than it deserves.
   *
   * Asserted as the property, over a minute-by-minute drive: however hard it
   * is thinned, the count of dashed runs never goes DOWN and a route that was
   * rough never becomes smooth.
   */
  const full = Array.from({ length: 60 }, (_, i) => fix(i, i * 180));
  const dashedRuns = (pts) => routeRuns(pts).filter((r) => r.rough).length;
  assert.equal(dashedRuns(full), 0, 'a fix a minute is a traced route');
  for (const cap of [40, 20, 10, 5, 3, 2]) {
    const thin = thinTrack(full, cap);
    assert.ok(thin.length <= full.length);
    assert.ok(dashedRuns(thin) >= dashedRuns(full),
      `thinning to ${cap} lost a dashed run`);
    assert.ok(isRough(thin) || !isRough(full),
      `thinning to ${cap} turned a rough route smooth`);
    // And the endpoints survive, which is what keeps a promotion stable.
    assert.deepEqual([thin[0].ts, thin.at(-1).ts], [full[0].ts, full.at(-1).ts]);
  }
});

test('a journey with a quiet stretch in the middle draws dashed, not solid', () => {
  // A tunnel, or a phone that slept. The row stays one journey — the store
  // only splits it if the silence outruns its two-hour fuse — and the drawing
  // is honest about the middle.
  const pts = [fix(0, 0), fix(1, 600), fix(41, 24_000), fix(42, 24_600)];
  const rows = tripRows([visit({ left_ms: T0 + 45 * MIN })], pts, T0 + 50 * MIN);
  assert.equal(rows[0].kind, 'journey');
  assert.equal(rows[0].rough, true);
  const runs = routeRuns(rows[0].pts);
  assert.ok(runs.some((r) => r.rough), 'the quiet middle was drawn as a trace');
  assert.ok(runs.some((r) => !r.rough), 'the known pieces were thrown away');
});

test('distance is the straight-line sum, so it reads low rather than high', () => {
  // Three legs of 1 km due north is 3 km, never more: nothing is snapped to a
  // road and nothing is interpolated, and a straight line is shorter than the
  // road it stands in for.
  const m = runMetres([fix(0, 0), fix(1, 1000), fix(2, 2000), fix(3, 3000)]);
  assert.ok(Math.abs(m - 3000) < 20, `${m} m`);
  assert.equal(runMetres([fix(0, 0)]), 0);
  assert.equal(runMetres([]), 0);
});

test('fixesIn takes the row window, and an open row runs to now', () => {
  const track = [fix(-10, 10), fix(5, 20), fix(25, 30), fix(45, 40)];
  assert.equal(fixesIn(track, visit(), T0 + 60 * MIN).length, 2);
  assert.equal(fixesIn(track, visit({ left_ms: null }), T0 + 60 * MIN).length, 3);
  assert.equal(fixesIn([{ ts: T0, lat: null, lon: null }], visit(), T0).length, 0);
});

/* =============================================================== freshness */

test('ONE spelling of an age, used on the row and under the pin both', () => {
  assert.equal(ago(0), 'now');
  assert.equal(ago(80_000), 'now');
  assert.equal(ago(4 * MIN), '4 min ago');
  assert.equal(ago(59 * MIN), '59 min ago');
  assert.equal(ago(3 * HOUR), '3h ago');
  assert.equal(ago(25 * HOUR), 'Yesterday');
  assert.equal(ago(3 * 24 * HOUR), '3 days ago');
  assert.equal(ago(NaN), '');
  // Never two units and never a bare unit letter.
  for (const ms of [0, MIN, 40 * MIN, 5 * HOUR, 30 * HOUR, 90 * HOUR]) {
    const s = ago(ms);
    assert.ok(!/\dh \d/.test(s), `${s} used two units`);
    assert.ok(!/^\d+[a-z]$/.test(s), `${s} is a unit letter on its own`);
  }
});

test('freshness is the server\u2019s verdict, with no second threshold here', () => {
  assert.equal(isRecent({ last_ms: T0, stale: false }), true);
  assert.equal(isRecent({ last_ms: T0, stale: true }), false);
  assert.equal(isRecent({ last_ms: null, stale: false }), false);
  // A place does NOT rescue a stale reading's pin treatment any more — the
  // bridging rule still lives in the store, it just no longer paints.
  assert.equal(isRecent({ last_ms: T0, stale: true, place_name: 'Home' }), false);
});

test('where somebody is: a place beats a distance, and there is no geocoder', () => {
  assert.equal(whereLine(VIDA), "Vida's Work");
  assert.equal(whereLine(DEVON), '2.6 mi from home');
  assert.equal(whereLine({ place_name: null, distance_m: null }), 'No location yet');
  // The bearing is gone: "NNW" is a word off a compass. DEVON carries one and
  // it must not reach the line.
  assert.ok(!whereLine(DEVON).includes('NNW'));
  // It does not change when the position goes old — the age beside it is what
  // says the position is old.
  assert.equal(whereLine({ ...DEVON, stale: true }), whereLine(DEVON));
  // And a geocode string is never rendered, even when the API sends one.
  assert.ok(!whereLine({ ...DEVON, geocode: '123 Fake St' }).includes('Fake'));
});

/* =============================================================== the fault */

test('NO FAULT BAR ON AN ORDINARY QUIET EVENING', () => {
  /* The test an earlier revision's amber failed. At this household's cadence
     most positions are hours old most of the time; a bar that fired on that
     would be on screen most of the evening and would have stopped saying
     anything. */
  assert.equal(faultOf(stateOf()), null, 'a 3-hour-old position is not a fault');
  const quiet = HOUSEHOLD.map((p) => ({ ...p, last_ms: T0 - 20 * HOUR, stale: true }));
  assert.equal(faultOf(stateOf({ people: quiet })), null, '20 hours is still a quiet phone');
  assert.equal(SILENT_MS, 24 * HOUR, 'a day. A human unit, not a tuned constant');
});

test('past a day it is a fault, and it names whose and since when', () => {
  const st = stateOf({ people: [DEVON, { ...VIDA, last_ms: T0 - 25 * HOUR }, MILEY] });
  const bar = faultOf(st);
  assert.ok(bar.startsWith('Vida’s phone hasn’t reported since '), bar);
  assert.ok(!/entity|device_tracker|websocket|integration|sensor\./i.test(bar),
    `the bar explained itself: ${bar}`);
});

test('a collar is a collar, and it is never offered an Ask', () => {
  const st = stateOf({ people: [DEVON, VIDA, { ...MILEY, last_ms: T0 - 30 * HOUR }] });
  assert.ok(faultOf(st).includes('Miley’s collar'), faultOf(st));
  assert.ok(!faultOf(st).includes('phone'));
  assert.equal(isPet(MILEY), true);
  assert.equal(canAsk(MILEY), false);
  assert.equal(canAsk(DEVON), true);
  // No button, and no sentence about the absent button either.
  const row = memberRow({ ...MILEY, stale: true }, '150 52%', 'M', T0, stateOf());
  assert.ok(!row.includes('data-map-ask'));
  assert.ok(!/collar|cannot|can’t/i.test(row.replace(/<[^>]*>/g, '')));
});

test('a phone that has never reported says so', () => {
  const st = stateOf({ people: [DEVON, { ...VIDA, last_ms: null }, MILEY] });
  assert.equal(faultOf(st), 'Vida’s phone has never reported');
});

test('several is a count, not a list', () => {
  const st = stateOf({
    people: [DEVON, { ...VIDA, last_ms: T0 - 25 * HOUR }, { ...MILEY, last_ms: T0 - 30 * HOUR }],
  });
  assert.ok(faultOf(st).startsWith('2 phones haven’t reported since '), faultOf(st));
});

test('a reading casa would not accept is a fault, and it says whose', () => {
  /*
   * Devon's standing rule: *"I would rather they not fire if there's an issue
   * so that we could see issues with the system."* A filter that silently
   * drops a bad reading is a paper-over — the trail looks fine, the phone
   * looks fine, and nobody learns that a clock is wrong — so the server
   * counts every refusal and this bar says so.
   *
   * The server only ever counts refusals that mean a reading was WRONG: a
   * throttled or duplicate point is the normal case for a phone reporting
   * every thirty seconds, and counting those would leave this bar amber for
   * ever, which is how an alarm stops meaning anything.
   */
  const refused = (over) => stateOf({ refused: { since_ms: T0 - 24 * HOUR, total: 0, people: [], ...over } });
  // Nothing refused is no bar, including the field being absent entirely.
  assert.equal(faultOf(refused({})), null);
  assert.equal(faultOf(stateOf({ refused: null })), null);
  assert.equal(faultOf(stateOf()), null);

  const one = refused({ total: 3, people: [{ key: 'devon', count: 3, last_ms: T0, reasons: { implausible_speed: 3 } }] });
  assert.equal(faultOf(one), '3 locations from Devon’s phone couldn’t be used');
  const single = refused({ total: 1, people: [{ key: 'devon', count: 1, last_ms: T0, reasons: { bad_lat: 1 } }] });
  assert.equal(faultOf(single), '1 location from Devon’s phone couldn’t be used');
  // A collar is a collar here too.
  const pet = refused({ total: 2, people: [{ key: 'miley', count: 2, last_ms: T0, reasons: { null_island: 2 } }] });
  assert.equal(faultOf(pet), '2 locations from Miley’s collar couldn’t be used');
  // Several people is a count, not a list — the bar is one line.
  const many = refused({ total: 5, people: [
    { key: 'devon', count: 3, last_ms: T0, reasons: {} },
    { key: 'vida', count: 2, last_ms: T0, reasons: {} },
  ] });
  assert.equal(faultOf(many), '5 locations couldn’t be used');

  // It never explains: no reason codes, no transport, no ids.
  for (const bar of [faultOf(one), faultOf(pet), faultOf(many)]) {
    assert.ok(!/implausible|null_island|bad_lat|accuracy|timestamp|429|http/i.test(bar), bar);
  }

  /*
   * IT OUTRANKS A SILENT PHONE, on purpose. A phone whose every reading is
   * being thrown away looks exactly like a phone that stopped, and if the
   * silence branch won, the one sentence that distinguishes them would never
   * be on screen. casa not answering at all still outranks both.
   */
  const alsoSilent = stateOf({
    people: [DEVON, { ...VIDA, last_ms: T0 - 25 * HOUR }, MILEY],
    refused: { since_ms: T0 - 24 * HOUR, total: 3,
      people: [{ key: 'devon', count: 3, last_ms: T0, reasons: {} }] },
  });
  assert.equal(faultOf(alsoSilent), '3 locations from Devon’s phone couldn’t be used');
  assert.ok(faultOf({ ...alsoSilent, offline: true }).startsWith('Not updating since '));
  // And the payload really does carry it: the poll stores what the server sent.
  assert.match(SRC, /st\.refused = d\.refused \|\| null;/);
});

test('casa not answering OUTRANKS a silent phone, and there is only ever one bar', () => {
  const st = stateOf({
    offline: true, asof: T0, people: [DEVON, { ...VIDA, last_ms: T0 - 25 * HOUR }, MILEY],
  });
  const bar = faultOf(st);
  assert.ok(bar.startsWith('Not updating since '), bar);
  assert.ok(!bar.includes('Vida'), 'two faults were stacked into one bar');
  // The worst TRUE fault wins, and the ages below it keep counting: the
  // sentence is dated from the last payload, not from now.
  assert.ok(bar.includes('8:00') || /\d:\d\d/.test(bar), bar);
});

/* ============================================================== the markup */

test('an age is on every row and under every pin, always', () => {
  const st = stateOf();
  const ini = peopleInitials(HOUSEHOLD);
  for (const p of HOUSEHOLD) {
    const row = memberRow(p, '200 85%', ini.get(p.key), T0, st);
    const pin = pinHtml(p, '200 85%', ini.get(p.key), T0, st);
    assert.ok(/class="map-age/.test(row), `${p.key} row had no age`);
    assert.ok(/class="map-cuff"/.test(pin), `${p.key} pin had no age`);
  }
  // A member with no fix at all shows no age rather than saying "no location"
  // twice — the where line already said it.
  const none = { ...DEVON, last_ms: null, distance_m: null, place_name: null };
  assert.ok(memberRow(none, '200 85%', 'D', T0, st).includes('No location yet'));
  assert.ok(!pinHtml(none, '200 85%', 'D', T0, st).includes('map-cuff'));
});

test('a tracker is a different SHAPE, not a third colour', () => {
  const st = stateOf();
  assert.ok(memberRow(MILEY, '150 52%', 'M', T0, st).includes('people-av pet'));
  assert.ok(pinHtml(MILEY, '150 52%', 'M', T0, st).includes('people-mk pet'));
  assert.ok(!memberRow(DEVON, '200 85%', 'D', T0, st).includes(' pet'));
});

test('an old marker stays old (grey) while it is being asked', () => {
  const st = stateOf({ asking: 'vida' });
  const pin = pinHtml({ ...VIDA, stale: true }, '322 60%', 'V', T0, st);
  assert.ok(/class="people-mk[^"]*\basking\b/.test(pin), 'no pulse while the request is in flight');
  assert.ok(/class="people-mk[^"]*\bold\b/.test(pin), 'asking repainted it as recent');
});

test('the dock says one thing when there is one thing to say', () => {
  assert.ok(dockListHtml(stateOf({ people: [] })).includes('Nobody is on the map yet'));
  /* NOBODY HAS EVER REPORTED IS NOT A FAULT — it is an install that has not
     started. There is nothing that stopped and nothing to go and fix, so the
     dock says what is true and offers the one thing that would help, and the
     amber bar stays off. */
  const noFix = HOUSEHOLD.map((p) => ({ ...p, last_ms: null, place_name: null, distance_m: null }));
  const empty = dockListHtml(stateOf({ people: noFix }));
  assert.equal(faultOf(stateOf({ people: noFix })), null);
  assert.ok(empty.includes('No locations yet'));
  assert.ok(empty.includes('Ask the phones'));
  const old = HOUSEHOLD.map((p) => ({ ...p, stale: true, last_ms: T0 - 4 * HOUR }));
  const quiet = dockListHtml(stateOf({ people: old }));
  assert.ok(quiet.includes('No recent locations'));
  // Plain, not an alarm — and NO PIN IS REMOVED, so every row is still there.
  assert.ok(!/map-faultbar|warn|bad/.test(quiet));
  assert.equal((quiet.match(/data-map-person=/g) || []).length, 3, 'a pin was removed');
});

test('the fault leads the list in PLAIN text, and the chrome gets the amber', () => {
  const st = stateOf({ people: [DEVON, { ...VIDA, last_ms: T0 - 25 * HOUR }, MILEY] });
  const list = dockListHtml(st);
  assert.ok(list.includes('map-say fault'), 'the sentence does not lead the list');
  assert.ok(list.includes('Vida’s phone hasn’t reported'));
  // One alarm colour on a screen is a signal; two are decoration. The dock's
  // copy of the sentence carries no bar and no icon.
  assert.ok(!list.includes('map-faultbar'));
});

test('Ask appears only where there is a phone that is worth asking', () => {
  const st = stateOf();
  // Recent: nothing to ask for.
  assert.ok(!memberRow(DEVON, '200 85%', 'D', T0, st).includes('data-map-ask'));
  // Not recent, and has a phone: Ask.
  assert.ok(memberRow(VIDA, '322 60%', 'V', T0, st).includes('>Ask<'));
  // In flight: the pill says Asking, is disabled, and THE OLD AGE IS STILL
  // THERE — asking a phone is not the same as it having answered.
  const flight = memberRow(VIDA, '322 60%', 'V', T0, stateOf({ asking: 'vida' }));
  assert.ok(flight.includes('Asking…'));
  assert.ok(flight.includes('disabled'));
  assert.ok(flight.includes('3h ago'));
  // Failed: one line, and the pill is gone rather than inviting a retry loop.
  const failed = memberRow(VIDA, '322 60%', 'V', T0, stateOf({ failed: 'vida' }));
  assert.equal(failed.includes('Couldn’t reach Vida’s phone.'), true);
  assert.ok(!failed.includes('data-map-ask'));
  assert.ok(failed.includes('3h ago'), 'the position casa has must still be on the row');
});

test('Name this spot is offered on the card, but never mid-journey', () => {
  const st = stateOf({ key: 'devon' });
  assert.ok(personActsHtml(DEVON, st, false).includes('Name this spot'));
  assert.ok(!personActsHtml(DEVON, st, true).includes('Name this spot'),
    'it was offered for the whole of a drive');
  // Not where they already are somewhere named.
  assert.ok(!personActsHtml(VIDA, st, false).includes('Name this spot'));
  // And not on the list, where it would sit on nearly every row.
  assert.ok(!dockListHtml(stateOf()).includes('Name this spot'));
});

test('the person card leads with the same three fields as the row', () => {
  const head = mapHandleHtml(stateOf({ key: 'vida' }));
  assert.ok(head.includes('Vida'));
  assert.ok(head.includes("Vida's Work"));
  assert.ok(head.includes('3h ago'));
  assert.ok(!head.includes('people-scrub'), 'the card is now + today: past days live in History (map-review §4.5)');
  // The list has no card head and no scrubber: just the grabber.
  assert.equal(mapHandleHtml(stateOf()).trim(), '<i class="map-grab"></i>');
});

test('the day is stays, journeys and holes on one rail, with three figures', () => {
  const visits = [
    visit({ place_id: 'home', place_name: 'Home', arrived_ms: T0, left_ms: T0 + 60 * MIN, minutes: 60 }),
    visit({ id: 2, arrived_ms: T0 + 60 * MIN, left_ms: T0 + 85 * MIN, minutes: 25 }),
    visit({ id: 3, place_id: 'work', place_name: 'Work', arrived_ms: T0 + 85 * MIN, left_ms: T0 + 300 * MIN, minutes: 215 }),
    visit({ id: 4, gap: true, lat: null, lon: null, place_name: 'No data',
      last_place_name: 'Work', arrived_ms: T0 + 300 * MIN, left_ms: T0 + 420 * MIN, minutes: 120 }),
  ];
  const track = [fix(60, 0), fix(61, 600), fix(85, 4000)];
  const st = stateOf({ key: 'devon', tl: { visits, track }, now: T0 + 430 * MIN });
  const html = dayHtml(st);
  assert.ok(html.includes('>Stops<') && html.includes('>Trips<') && html.includes('>Travelled<'));
  assert.ok(!html.includes('>Away<'), 'Away is replaced by Trips');
  assert.ok(html.includes('Home → Work'), 'the journey is named by where it began and ended');
  assert.ok(html.includes('class="trip'), 'the journey has no rail treatment');
  assert.ok(html.includes('class="hole"'), 'the hole has no rail treatment');
  // A hole is "No location", once, with the one fact the interval contains.
  assert.ok(html.includes('No location'));
  assert.ok(!html.includes('No data'), 'two spellings of the same row');
  assert.ok(html.includes('last seen at Work'));
  // `rough route` only on the SELECTED trip.
  assert.ok(!html.includes('rough route'));
  // A trip is selected by its departure time, which is what the row carries.
  assert.ok(html.includes(`data-map-trip="${T0 + 60 * MIN}"`));
  const sel = dayHtml({ ...st, trip: T0 + 60 * MIN });
  assert.ok(sel.includes('rough route'));
  // And a selected trip replaces the day with that trip's own card.
  assert.equal((sel.match(/<li /g) || []).length, 0);
  assert.ok(sel.includes('map-tripcard') && sel.includes('Home → Work'));
  assert.ok(sel.includes('The only trip'));
  assert.ok(sel.includes('Whole day'));
  assert.ok(!sel.includes('>Stops<'), 'the figures stayed behind the route');
  // A key that names no trip that day is no selection, never a neighbour.
  assert.ok(dayHtml({ ...st, trip: 12345 }).includes('>Stops<'));
});

test('a day with nothing in it says so, and names the day it means', () => {
  assert.ok(dayHtml(stateOf({ key: 'devon', day: '2026-11-20', tl: { visits: [], track: [] } }))
    .includes('No location for'));
  // The explanatory paragraph under every day is gone for good. Scanned
  // against the comment-stripped module, because the comment that records
  // what was removed quotes it.
  assert.ok(!CODE.includes('simplified for this view'));
  assert.ok(!CODE.includes('counted nowhere above'));
});

test('a mostly-empty day replaces the figures with the one true sentence', () => {
  const visits = [
    visit({ place_id: 'home', place_name: 'Home', arrived_ms: T0, left_ms: T0 + 30 * MIN, minutes: 30 }),
    visit({ id: 2, gap: true, lat: null, lon: null, arrived_ms: T0 + 30 * MIN,
      left_ms: T0 + 600 * MIN, minutes: 570 }),
  ];
  const html = dayHtml(stateOf({ key: 'devon', tl: { visits, track: [] }, now: T0 + 610 * MIN }));
  assert.ok(html.includes('Most of this day has no location.'));
  assert.ok(!html.includes('>Stops<'));
  // The guard is kept and the amber is gone.
  assert.ok(!/labhd|warn/.test(html));
});

/* ================================================================= places */

test('the places sheet shows a name and an icon, and never a radius', () => {
  const places = [
    { id: 'home', name: 'Home', lat: HOME.lat, lon: HOME.lon, radius_m: 150, icon: 'home', ha_zone: 'zone.home' },
    { id: 'gym', name: 'Gym', lat: HOME.lat, lon: HOME.lon, radius_m: 400, icon: 'gym', ha_zone: null },
  ];
  const html = placesSheetHtml(stateOf({ places, meHasFix: true }));
  assert.ok(html.includes('>Home<') && html.includes('>Gym<'));
  assert.ok(html.includes('Save where I am'));
  assert.ok(html.includes('Press and hold the map to add a place anywhere.'));
  assert.ok(html.includes('>Done<'));
  // Not a radius, not a number of feet, not a mention of a Home Assistant
  // zone — even though the fixture carries all three.
  assert.ok(!/radius|\bft\b|400|zone/i.test(html.replace(/<[^>]*>/g, '')));
  // The lock glyph went with the zone vocabulary.
  assert.ok(!html.includes('people-lk'));
});

test('the editor is a name, eight icons and two buttons', () => {
  const html = editorSheetHtml({ id: null, name: '', icon: null });
  assert.ok(html.includes('>New place<'));
  assert.ok(html.includes('placeholder="Work, Gym, School"'));
  assert.ok(html.includes('Drag the pin to move it.'));
  assert.ok(html.includes('>Cancel<') && html.includes('>Save<'));
  // No slider, no readout, no coordinates.
  assert.ok(!html.includes('type="range"'));
  assert.ok(!/radius/i.test(html));
  assert.ok(!/-?\d{2}\.\d{4}/.test(html), 'a coordinate reached the sheet');
  // Eight tiles, each a kind from places.js, with that kind's own glyph.
  assert.equal((html.match(/data-map-icon=/g) || []).length, 8);
  assert.equal(PLACE_KINDS.length, 8);
  for (const k of PLACE_KINDS) {
    assert.ok(html.includes(`data-map-icon="${k.key}"`), `${k.key} is not in the picker`);
    assert.ok(html.includes(`>${k.word}<`), `${k.word} is not labelled`);
  }
  // Delete is offered on an existing place and not on a new one.
  assert.ok(!html.includes('data-map-del'));
  assert.ok(editorSheetHtml({ id: 'gym', name: 'Gym', icon: 'gym' }).includes('data-map-del'));
  assert.ok(editorSheetHtml({ id: 'gym', name: 'Gym', icon: 'gym' }).includes('Delete this place'));
});

test('THE DEFAULT ICON IS THE GENERIC PIN, never guessed from the typed name', () => {
  /* A wrong pre-selection is worse than a neutral one, because nobody
     notices it — and "Dad's Gym" would guess wrong either way. */
  const fresh = editorSheetHtml({ id: null, name: '', icon: null });
  assert.ok(/data-map-icon="other"[^>]*class|class="people-ic on" data-map-icon="other"/.test(fresh)
    || fresh.includes('class="people-ic on" data-map-icon="other"'), 'other is not preselected');
  assert.equal((fresh.match(/people-ic on/g) || []).length, 1, 'more than one tile is selected');
  for (const typed of ['Gym', "Dad's Gym", 'Work', 'Church', 'School']) {
    const h = editorSheetHtml({ id: null, name: typed, icon: null });
    assert.ok(h.includes('class="people-ic on" data-map-icon="other"'),
      `"${typed}" was guessed at`);
  }
});

test('the place vocabulary is places.js\u2019s, not this module\u2019s', () => {
  // The one bridge from a kind to a glyph, and nothing here may add a second.
  assert.ok(!/fitness_center|cottage/.test(SRC),
    'this module named a glyph the glyph agent vetoed at picker size');
  assert.equal(placeGlyph('gym'), 'exercise');
  assert.equal(placeGlyph('family'), 'group');
  assert.equal(placeGlyph('other'), 'place');
  assert.equal(placeGlyph('nonesuch'), 'place', 'an unknown kind still draws something');
});

/* =================================================================== copy
 *
 * The complete on-screen vocabulary is docs/design/map/proposal.md §12. Two
 * directions are checked: the words that revision BANNED must not reach the
 * screen, and the words it KEPT must still be rendered.
 */

test('NOT ONE BANNED WORD REACHES THE SCREEN', () => {
  /*
   * These are the words an earlier revision spent on explaining casa to the
   * reader. The owner's verdict was "way too technical right now" — so they
   * are out of the markup, and this is what keeps them out. `stale`, `gap`
   * and `radius_m` still exist as FIELDS, which is why this scans the text a
   * literal would render rather than the source.
   */
  const BANNED = [
    'stale', 'fuse', 'accuracy', 'ingest', 'zone', 'radius', 'metres', 'meters',
    'geofence', 'interpolat', 'significant location', 'device_tracker',
    'Home Assistant', 'websocket', 'entity', 'truncated', 'thinned', 'poll',
    /* Added with the live-location control, 2026-11-29. Turning it on hands a
       pass from the server down to the app, and NONE of that may reach the
       screen: what the reader gets is "Live location is on." The mechanism is
       in ios/COLLECTOR.md §3, where the reader is a maintainer. */
    'credential', 'token', 'bearer', 'keychain', 'mint', 'enrol', 'enroll', 'bridge',
  ];
  const prose = proseLiterals(CODE);
  assert.ok(prose.length >= 20, `only ${prose.length} prose literals found — the scan broke`);
  for (const text of prose) {
    for (const word of BANNED) {
      assert.ok(!new RegExp(`\\b${word}`, 'i').test(text),
        `"${word}" is on the screen, in: ${JSON.stringify(text)}`);
    }
    // "gap" and "fix" are banned as NOUNS a reader would see; they are
    // allowed inside an identifier, which the discard rules above have
    // already dropped.
    assert.ok(!/\b(gaps?|fixe?s?)\b/i.test(text),
      `a store word is on the screen, in: ${JSON.stringify(text)}`);
  }
});

test('and the retired prose is gone for good', () => {
  for (const dead of [
    /* "Last seen" came back on purpose (docs/map-review.md A8): the stale
       partner's hero says "Last seen 9:40 AM at Home" beside Ask. */
    'No data since', 'No fix yet', 'Nothing recorded',
    'mirrors a Home Assistant zone', 'Not much was recorded',
    'the zone would put it straight back', 'Add where I am',
    'is called out as stale', 'Only Home is named',
  ]) {
    assert.ok(!CODE.includes(dead), `${JSON.stringify(dead)} survived`);
  }
});

test('every word §12 kept is still rendered', () => {
  /*
   * The other direction. A grep for banned words passes trivially on an empty
   * file, so the vocabulary the design DID commit to is asserted present —
   * each one against the surface it belongs to, rendered, not grepped out of
   * the source.
   */
  const places = [{ id: 'home', name: 'Home', lat: HOME.lat, lon: HOME.lon, radius_m: 150, icon: 'home', ha_zone: null }];
  const visits = [
    visit({ place_id: 'home', place_name: 'Home', arrived_ms: T0, left_ms: T0 + 60 * MIN, minutes: 60 }),
    visit({ id: 2, arrived_ms: T0 + 60 * MIN, left_ms: T0 + 85 * MIN, minutes: 25 }),
    visit({ id: 3, place_id: 'work', place_name: 'Work', arrived_ms: T0 + 85 * MIN, left_ms: null, minutes: 100 }),
  ];
  const track = [fix(60, 0), fix(61, 600), fix(85, 4000)];
  const day = stateOf({ key: 'devon', tl: { visits, track }, now: T0 + 185 * MIN });
  const rendered = [
    mapShellHtml(),
    dockListHtml(stateOf()),
    dockListHtml(stateOf({ people: [] })),
    dockListHtml(stateOf({ people: HOUSEHOLD.map((p) => ({ ...p, last_ms: null, place_name: null, distance_m: null })) })),
    dockListHtml(stateOf({ failed: 'devon' })),
    dockListHtml(stateOf({ asking: 'devon' })),
    mapHandleHtml(day),
    personActsHtml(DEVON, day, false),
    dayHtml(day),
    dayHtml({ ...day, trip: T0 + 60 * MIN }),
    placesSheetHtml(stateOf({ places, meHasFix: true })),
    editorSheetHtml({ id: 'gym', name: 'Gym', icon: 'gym' }),
    editorSheetHtml({ id: null, name: '', icon: null }),
    ...HOUSEHOLD.map((p) => memberRow(p, '200 85%', 'X', T0, stateOf())),
    ...HOUSEHOLD.map((p) => pinHtml(p, '200 85%', 'X', T0, stateOf())),
  ].join('\n');

  const KEPT = [
    // the chrome
    /* The rail is Recenter + More (map-review A2); "Show everyone" is the second tap. */
    'Places', 'Recenter', 'show everyone', 'Alerts', 'History', 'Satellite', '© OpenStreetMap contributors',
    // a member row
    'Devon', 'Vida', 'Miley', 'Home', 'Work', '2.6 mi from home', 'No location yet',
    'now', '3h ago', 'charging', 'Ask', 'Asking…', 'Couldn’t reach Devon’s phone.',
    // the dock, when there is one thing to say
    'Nobody is on the map yet', 'No locations yet', 'Ask the phones',
    // a person's card
    /* No day scrubber on the card any more (§4.5): no "Today" pill, no picker. */
    'Name this spot',
    // the day
    'Stops', 'Trips', 'Travelled', 'The day', 'Home → Work', 'rough route',
    'Whole day', 'The only trip', 'Previous trip', 'Next trip',
    // places and the editor
    'Save where I am', 'Press and hold the map to add a place anywhere.', 'Done',
    'New place', 'Edit place', 'Name', 'Work, Gym, School',
    'Drag the pin to move it.', 'Cancel', 'Save', 'Delete this place',
    // the eight kinds, as places.js words them
    ...PLACE_KINDS.map((k) => k.word),
  ];
  const missing = KEPT.filter((w) => !rendered.includes(w));
  assert.deepEqual(missing, [], `§12 copy that is no longer rendered: ${missing.join(' · ')}`);

  // The fault bar's sentences, which are a function rather than markup.
  const faults = [
    faultOf(stateOf({ offline: true })),
    faultOf(stateOf({ people: [DEVON, { ...VIDA, last_ms: T0 - 25 * HOUR }, MILEY] })),
    faultOf(stateOf({ people: [DEVON, { ...VIDA, last_ms: null }, MILEY] })),
    faultOf(stateOf({ people: [DEVON, { ...VIDA, last_ms: T0 - 25 * HOUR }, { ...MILEY, last_ms: T0 - 26 * HOUR }] })),
    faultOf(stateOf({ people: [DEVON, VIDA, { ...MILEY, last_ms: T0 - 30 * HOUR }] })),
  ].join('\n');
  for (const w of ['Not updating since', 'Vida’s phone hasn’t reported since',
    'Vida’s phone has never reported', '2 phones haven’t reported since',
    'Miley’s collar hasn’t reported since']) {
    assert.ok(faults.includes(w), `the fault bar no longer says ${JSON.stringify(w)}`);
  }
});

test('the tab never claims to be live, and nothing on it pulses to suggest a feed', () => {
  const prose = proseLiterals(CODE).join('\n');
  /*
   * "live location" is the ONE allowed exception, added 2026-11-29, and it is
   * a different claim from the one this test exists to stop.
   *
   * The ban is on the tab implying its POSITIONS are a live feed. They are
   * not: they are polled, and the honest claim is the age on every row, which
   * is why the assertion below about the ages ticking is in this same test.
   * "Turn on live location" names a SETTING ON THE PHONE — the words
   * ios/COLLECTOR.md §1 already promises the user, and the words iOS uses for
   * it — and says nothing about how fresh anything on screen is.
   *
   * It is allowed by exact phrase and COUNTED, so the exception cannot spread
   * into the claim it is carved out of: strip the phrase, and not one bare
   * "live" may remain anywhere in the module's prose.
   */
  const named = prose.match(/live location/gi) || [];
  assert.ok(named.length >= 1 && named.length <= 6,
    `"live location" appears ${named.length} times — the carve-out is spreading`);
  const rest = prose.replace(/live location/gi, ' ');
  assert.ok(!/\blive\b/i.test(rest), 'the tab called itself live');
  assert.ok(!/real[- ]?time/i.test(prose));
  // The honest claim is made by the ages, which is why they are the one thing
  // that must re-render on a tick whether the payload changed or not.
  assert.ok(/visible\(\) \? load\(\) : paint\(\)/.test(SRC)
    || /else paint\(\)/.test(SRC), 'the ages stopped ticking when the poll did');
});

test('whenWord says the day the way a person would', () => {
  const noon = Date.UTC(2026, 10, 20, 18, 0, 0);
  assert.match(whenWord(noon, noon), /\d:\d\d/);
  assert.equal(whenWord(noon - 24 * HOUR, noon), 'yesterday');
  assert.match(whenWord(noon - 3 * 24 * HOUR, noon), /^[A-Z][a-z]+day$/);
  assert.match(whenWord(noon - 20 * 24 * HOUR, noon), /^[A-Z][a-z]{2} \d+$/);
});

/* ============================================ live location, on this phone
 *
 * Turning it on is three parties: the server issues the phone's pass, the
 * native app keeps it, and the page is the only one that can talk to both.
 * What is asserted here is the part that can silently go wrong.
 *
 *  1. OUTSIDE THE APP IT IS NOT OFFERED AT ALL. A browser has nowhere to keep
 *     a pass, so the control must be absent rather than present and broken —
 *     and no request may be made either, because a pass issued to a page that
 *     cannot store it is a pass issued and dropped, once per tap.
 *  2. THE ROSTER IS HONOURED. Nobody is switched on yet, so this is the state
 *     it will actually be developed and first used against; it must say so
 *     plainly and must stand the app down rather than merely not issue.
 *  3. THE HAND-DOWN IS VERIFIED, NOT ASSUMED. postMessage has no reply, so
 *     the only honest check is to ask the app again afterwards. A page that
 *     reported success off its own postMessage would say "on" for a phone
 *     holding nothing.
 *
 * Nothing here touches a real house, a real phone or a real pass: the bridge
 * and the server are both fakes, and the pass is an obvious fixture string.
 */

/** The app's bridge, recording what it was handed. */
const fakeBridge = () => {
  const sent = [];
  return { sent, postMessage: (m) => sent.push(m) };
};

/** `casa1.<id>.<secret>` shaped, and plainly a fixture. */
const FIXTURE_PASS = `casa1.${'0'.repeat(16)}.${'t'.repeat(43)}`;

/**
 * A server that answers POST /api/v1/devices and records the body.
 * `issue: false` is a member the roster has not switched on.
 */
const fakeApi = ({ enabled = true, issue = true, throws = false } = {}) => {
  const calls = [];
  return {
    calls,
    apiJson: async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body) });
      if (throws) throw new Error('500');
      return {
        ok: true, apns_configured: true, collector_enabled: enabled,
        ...(enabled && issue
          ? { collector: { id: '0'.repeat(16), credential: FIXTURE_PASS, expires: T0 + 1 } }
          : {}),
      };
    },
  };
};

/** The app's status, as the bridge would push it. */
const shellSays = (over = {}) => ({
  available: true, enabled: false, has_credential: false,
  authorization: 'notDetermined', precise: true, queued: 0, places: 0,
  monitoring: false, bursting: false, last_error: null, ...over,
});

test('outside the app it is not offered, and nothing is asked for', async () => {
  const api = fakeApi();
  // No bridge at all: a browser.
  const out = await enrolCollector({
    bridge: null, apiJson: api.apiJson, shellStatus: async () => null,
    origin: 'https://example.invalid', places: [],
  });
  assert.equal(out.state, 'unavailable');
  assert.equal(api.calls.length, 0, 'a browser asked the server to issue a pass');

  /*
   * The missing bridge must stop it ON ITS OWN.
   *
   * The first version of this test only ever paired a null bridge with a
   * silent `shellStatus`, so the SECOND guard caught every case and removing
   * the first one failed nothing — the absence of a bridge was being read as
   * a pass. Here the app answers while the bridge is gone, which is the only
   * arrangement that makes the first guard load-bearing: without it this
   * reaches `bridge.postMessage` and throws.
   */
  const answered = await enrolCollector({
    bridge: null, apiJson: api.apiJson,
    shellStatus: async () => shellSays({ has_credential: true, authorization: 'always' }),
    origin: 'https://example.invalid', places: [],
  });
  assert.equal(answered.state, 'unavailable');
  assert.equal(api.calls.length, 0, 'it asked the server with nowhere to put the answer');

  // A bridge that never answers is not the app either, and must be read the
  // same way — never as "holds none", which would ask for one regardless.
  const b = fakeBridge();
  const silent = await enrolCollector({
    bridge: b, apiJson: api.apiJson, shellStatus: async () => null,
    origin: 'https://example.invalid', places: [],
  });
  assert.equal(silent.state, 'unavailable');
  assert.equal(api.calls.length, 0, 'a silent app asked the server to issue a pass');
  assert.equal(b.sent.length, 0);

  // And the control draws nothing at all without the app's answer.
  assert.equal(collectorActsHtml(DEVON, stateOf({ collector: { shell: null } })), '');
  assert.equal(collectorActsHtml(DEVON, stateOf()), '');
});

test('it is only ever on your own card', () => {
  const on = { shell: shellSays(), state: null, busy: false };
  assert.match(collectorActsHtml(DEVON, stateOf({ collector: on })), /Turn on live location/);
  for (const other of [VIDA, MILEY]) {
    assert.equal(collectorActsHtml(other, stateOf({ collector: on })), '',
      `${other.key} was offered live location`);
  }
  // personActsHtml is the surface it actually reaches, so assert it there too.
  const day = stateOf({ key: 'devon', collector: on });
  assert.match(personActsHtml(DEVON, day, false), /Turn on live location/);
  assert.doesNotMatch(personActsHtml(VIDA, day, false), /live location/i);
});

test('a member the roster has not switched on is told plainly, and stood down', async () => {
  const api = fakeApi({ enabled: false });
  const b = fakeBridge();
  const out = await enrolCollector({
    bridge: b, apiJson: api.apiJson, shellStatus: async () => shellSays(),
    origin: 'https://home.example', places: [{ id: 'home', lat: HOME.lat, lon: HOME.lon, radius_m: 150 }],
  });
  assert.equal(out.state, 'off');

  // Stood DOWN, not merely not issued: "no new pass" is not "stopped".
  assert.equal(b.sent.length, 1);
  assert.equal(b.sent[0].type, 'collector');
  assert.equal(b.sent[0].enabled, false);
  // Nothing was handed down that it could keep, and the key is ABSENT.
  assert.ok(!Object.prototype.hasOwnProperty.call(b.sent[0], 'credential'));

  // The card says so in one line, with no button pretending otherwise.
  const html = collectorActsHtml(DEVON, stateOf({ collector: { shell: shellSays(), state: 'off' } }));
  assert.match(html, /isn’t available/);
  assert.doesNotMatch(html, /<button/, 'a control that cannot do anything was still drawn');
});

test('the hand-down succeeds, is verified by asking again, and reads as on', async () => {
  const api = fakeApi();
  const b = fakeBridge();
  let look = 0;
  const out = await enrolCollector({
    bridge: b,
    apiJson: api.apiJson,
    // Holds none before; holds one with full permission after.
    shellStatus: async () => (look++ === 0
      ? shellSays()
      : shellSays({ has_credential: true, authorization: 'always', monitoring: true })),
    origin: 'https://home.example',
    places: [
      { id: 'home', lat: HOME.lat, lon: HOME.lon, radius_m: 150 },
      { id: 'nowhere', lat: null, lon: null, radius_m: 100 },
    ],
    deviceToken: 'a'.repeat(64),
    deviceName: 'iPhone',
  });
  assert.equal(out.state, 'on');

  // What the server was asked, exactly once.
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].url, '/api/v1/devices');
  assert.equal(api.calls[0].body.want_collector, true);
  assert.equal(api.calls[0].body.has_credential, false, 'it claimed to hold one when it did not');
  assert.equal(api.calls[0].body.token, 'a'.repeat(64));

  // What the app was handed: the pass, the origin, and the watched places in
  // the bridge's own shape — one of them dropped for having no centre.
  const down = b.sent.find((m) => m.type === 'collector');
  assert.ok(down, 'nothing was handed down');
  assert.equal(down.enabled, true);
  assert.equal(down.credential, FIXTURE_PASS);
  assert.equal(down.origin, 'https://home.example');
  assert.deepEqual(down.places, [{ id: 'home', lat: HOME.lat, lon: HOME.lon, radius: 150 }]);

  // Full permission already: nothing more to ask iOS for.
  assert.equal(b.sent.filter((m) => m.type === 'collectorPermission').length, 0);
  assert.match(collectorActsHtml(DEVON, stateOf({
    collector: { shell: shellSays({ has_credential: true, authorization: 'always', monitoring: true }), state: 'on' },
  })), /Live location is on\./);
});

/* ============================ switching it off without anybody tapping ===
 *
 * 2026-11-29. Build 28 crash-looped on a real phone and the roster was
 * switched back to Home-Assistant-sourced positions to contain it. The server
 * revoked the device's pass immediately — and the phone went on holding it,
 * still authorized for Always, because the only thing that told the app
 * anything was the deliberate tap. `registerDevice()` had the answer on every
 * single launch and dropped it on the floor.
 *
 * These assert the gap is closed, and closed in the direction that cannot
 * destroy a working collector by accident.
 */

test('a revoked member is stood down on the next launch, with no tap', () => {
  const b = fakeBridge();
  assert.equal(standDownIfRevoked({
    bridge: b, collectorEnabled: false, origin: 'https://home.example',
  }), true);
  assert.deepEqual(b.sent, [{
    type: 'collector', enabled: false, origin: 'https://home.example',
  }]);
});

test('ONLY a literal false stands anything down', () => {
  /*
   * The dangerous direction. `apply(enabled: false)` in the app clears the
   * Keychain, the queue and the places — so reading a missing key, an older
   * server, or a response that did not parse as "revoked" would wipe a
   * working collector and whatever it had not yet delivered. Enumerated
   * rather than spot-checked, because this is the half that cannot be
   * recovered from.
   */
  for (const v of [true, undefined, null, 0, '', 'false', NaN, {}, []]) {
    const b = fakeBridge();
    assert.equal(standDownIfRevoked({
      bridge: b, collectorEnabled: v, origin: 'https://home.example',
    }), false, `${JSON.stringify(v)} was read as revoked`);
    assert.deepEqual(b.sent, [], `${JSON.stringify(v)} stood the app down`);
  }
});

test('outside the app, and through a bridge that throws, it says nothing', () => {
  assert.equal(standDownIfRevoked({ bridge: null, collectorEnabled: false }), false);
  assert.equal(standDownIfRevoked(), false);
  const dead = { postMessage: () => { throw new Error('gone'); } };
  assert.equal(standDownIfRevoked({ bridge: dead, collectorEnabled: false }), false,
    'it reported success through a bridge that refused the message');
});

test('the launch path really is wired to it — not just the module', () => {
  /*
   * The same reason collector.test.mjs asserts src/server.ts composes its
   * three pieces: a tested helper nothing calls is a test that passes while
   * the phone stays armed. `registerDevice()` is the only function that runs
   * on every launch, so the call has to be inside it and it has to read the
   * server's own field.
   */
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /import \{[^}]*standDownIfRevoked[^}]*\} from '\.\/map-view\.js/);
  /* Comments first. The prose inside registerDevice() explains at length why
     it does NOT send `want_collector`, so a grep over the raw source reads
     its own explanation as the thing it forbids. Same reason `CODE` exists
     at the top of this file. */
  const code = decomment(app);
  const reg = code.slice(code.indexOf('async function registerDevice('));
  const body = reg.slice(0, reg.indexOf('\nasync function '));
  assert.ok(body.includes('standDownIfRevoked({'),
    'registerDevice() does not stand a revoked phone down');
  assert.match(body, /collectorEnabled: r\?\.collector_enabled/,
    'it stood down on something other than what the server said');
  // And it must NOT have grown the ability to switch anything ON.
  assert.ok(!body.includes('want_collector'),
    'registerDevice() can now mint behind your back');
  assert.ok(body.includes('apiJson'), 'the slice missed the body entirely');
});

/* ======================= a collector with no edges says it has no edges === */

test('on, but degraded, is not reported as simply on', () => {
  const on = (over) => collectorActsHtml(DEVON, stateOf({
    collector: {
      shell: shellSays({ has_credential: true, authorization: 'always', monitoring: true, ...over }),
      state: 'on',
    },
  }));
  // The app stood the watches down for this launch: say so, in the outcome.
  const degraded = on({ geofences: false });
  assert.match(degraded, /Live location is on\./);
  assert.match(degraded, /Arrivals and departures may be late\./);
  // Healthy, and an older app that does not report the key at all, both read
  // as plainly on — `=== false`, not falsy.
  for (const over of [{ geofences: true }, {}]) {
    const html = on(over);
    assert.match(html, /Live location is on\./);
    assert.doesNotMatch(html, /may be late/, `${JSON.stringify(over)} was accused of being degraded`);
  }
});

/* ===================== the fatal line is behind the breaker, in the app === */

test('THE BREAKER: nothing constructs the monitor without arming the sentinel first', () => {
  /*
   * CLMonitor.init raises an NSException, Swift cannot catch an NSException,
   * and `CLMonitor(_:)` is an `async` initialiser so an Objective-C
   * @try/@catch shim cannot wrap it either. The construction stays fatal. So
   * the only thing standing between one crash and the loop that cost Devon a
   * reboot is the ORDER of three lines, and nothing else in this repo can
   * check that order: there is no device and no simulator here.
   *
   * So it is checked as text. Crude, and it is the only net that runs on
   * every commit.
   */
  const src = decomment(
    readFileSync(new URL('../ios/Casa/CollectorController.swift', import.meta.url), 'utf8'));
  const made = src.indexOf('await CLMonitor(name)');
  const armed = src.indexOf('CollectorGuards.beginMonitorAttempt()');
  const checked = src.indexOf('CollectorGuards.monitorAttemptUnfinished');
  const cleared = src.indexOf('CollectorGuards.endMonitorAttempt()');
  for (const [what, at] of [['construction', made], ['the sentinel', armed],
    ['the check', checked], ['the clear', cleared]]) {
    assert.ok(at > 0, `${what} is not in CollectorController.swift at all`);
  }
  assert.ok(checked < armed, 'the sentinel is armed before anything checks it');
  assert.ok(armed < made, 'the monitor is constructed before the sentinel is armed');
  assert.ok(cleared > made, 'the sentinel is cleared before the construction it guards');
  // Exactly one construction, still. The guard is worthless if a second path
  // appears beside it.
  assert.equal(src.split('await CLMonitor(').length - 1, 1,
    'a second CLMonitor construction appeared');
  /*
   * And the launch counter. Checked STRUCTURALLY, not by comparing two
   * offsets in the whole file: the first version of this compared
   * `indexOf('noteLaunch')` with `indexOf('manager.delegate = self')`, which
   * passed happily when the count was moved into attach() AFTER the delegate,
   * because a different, earlier occurrence still satisfied the ordering.
   * Found by provoking it; the weak form is why it is written out like this.
   *
   * A count written after the line that kills the process is a count that is
   * never written, so: exactly one of each, the count inside start()'s own
   * body, and the delegate NOT in there.
   */
  assert.equal(src.split('CollectorGuards.noteLaunch()').length - 1, 1,
    'the launch is counted in more than one place');
  assert.equal(src.split('manager.delegate = self').length - 1, 1,
    'the delegate is assigned in more than one place');
  const bodyOf = (signature) => {
    const from = src.indexOf(signature);
    assert.ok(from > 0, `${signature} is gone`);
    const rest = src.slice(from + signature.length);
    const next = rest.search(/\n    (?:private |override )?func /);
    return next < 0 ? rest : rest.slice(0, next);
  };
  const startBody = bodyOf('    func start() {');
  assert.ok(startBody.includes('CollectorGuards.noteLaunch()'),
    'start() does not count the launch itself');
  assert.ok(!startBody.includes('manager.delegate = self'),
    'the delegate is assigned in start(), ahead of or alongside the count');
  assert.ok(startBody.indexOf('CollectorGuards.noteLaunch()') < startBody.indexOf('attach()'),
    'start() attaches before it counts the launch');
  assert.ok(bodyOf('    private func attach() {').includes('manager.delegate = self'),
    'the delegate assignment left attach(), so the ordering above proves nothing');
});

test('an app that already holds one says so, and is not issued another', async () => {
  const api = fakeApi();
  const held = shellSays({ has_credential: true, authorization: 'always' });
  const out = await enrolCollector({
    bridge: fakeBridge(), apiJson: api.apiJson, shellStatus: async () => held,
    origin: 'https://home.example', places: [],
  });
  assert.equal(out.state, 'on');
  assert.equal(api.calls[0].body.has_credential, true,
    'the server was not told the app already holds one');
});

test('permission is asked for one step at a time, and never claimed early', async () => {
  assert.equal(collectorStepFor('notDetermined'), 'whenInUse');
  assert.equal(collectorStepFor('whenInUse'), 'always');
  // Nothing left to ask, or nothing that asking would fix.
  for (const a of ['always', 'denied', 'restricted', undefined, null]) {
    assert.equal(collectorStepFor(a), null, `asked again at ${a}`);
  }

  const api = fakeApi();
  const b = fakeBridge();
  let look = 0;
  const out = await enrolCollector({
    bridge: b, apiJson: api.apiJson,
    shellStatus: async () => (look++ === 0
      ? shellSays()
      : shellSays({ has_credential: true, authorization: 'notDetermined' })),
    origin: 'https://home.example', places: [],
  });
  assert.equal(out.state, 'permission');
  const steps = b.sent.filter((m) => m.type === 'collectorPermission');
  assert.equal(steps.length, 1, 'more than one prompt in the same breath');
  assert.equal(steps[0].step, 'whenInUse');

  // And it does not read as on until iOS has actually answered.
  const html = collectorActsHtml(DEVON, stateOf({
    collector: { shell: shellSays({ has_credential: true }), state: 'permission' },
  }));
  assert.doesNotMatch(html, /is on\./, 'it claimed to be on before permission was given');
  assert.match(html, /Allow location access/);
});

test('every way it can fail says so, and leaves nothing looking armed', async () => {
  // The server refused.
  const dead = await enrolCollector({
    bridge: fakeBridge(), apiJson: fakeApi({ throws: true }).apiJson,
    shellStatus: async () => shellSays(), origin: 'https://home.example', places: [],
  });
  assert.equal(dead.state, 'failed');

  // The server said yes but the app ended up holding nothing — the case a
  // page that trusted its own postMessage would have called success.
  const lost = await enrolCollector({
    bridge: fakeBridge(), apiJson: fakeApi().apiJson,
    shellStatus: async () => shellSays(), origin: 'https://home.example', places: [],
  });
  assert.equal(lost.state, 'failed', 'a phone holding nothing was reported as on');

  const html = collectorActsHtml(DEVON, stateOf({
    collector: { shell: shellSays(), state: 'failed' },
  }));
  assert.match(html, /Couldn’t turn on live location\./);
  assert.match(html, /Try again/);
  assert.doesNotMatch(html, /is on\./);

  // In flight it says what it is doing and cannot be tapped again.
  const busy = collectorActsHtml(DEVON, stateOf({ collector: { shell: shellSays(), busy: true } }));
  assert.match(busy, /disabled/);
  assert.match(busy, /Turning on…/);
});

test('collectorPlaces renames the one field and drops what it cannot use', () => {
  assert.deepEqual(collectorPlaces([
    { id: 'home', lat: 1, lon: 2, radius_m: 150 },
    { id: 'bare', lat: 3, lon: 4 },
    { id: 'nolat', lat: null, lon: 5, radius_m: 100 },
    { id: '', lat: 6, lon: 7, radius_m: 100 },
  ]), [
    { id: 'home', lat: 1, lon: 2, radius: 150 },
    { id: 'bare', lat: 3, lon: 4, radius: PLACE_RADIUS_M },
  ]);
  assert.deepEqual(collectorPlaces(null), []);
});

test('the page half and the bridge contract still name the same things', () => {
  /*
   * The three surfaces of this flow live in three languages and only one of
   * them is compiled here, so this is the mechanical check that they still
   * line up. It is deliberately about the few strings that carry the
   * contract, because those are what drift when one side is edited alone.
   */
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  const doc = readFileSync(new URL('../ios/COLLECTOR.md', import.meta.url), 'utf8');

  // The page asks the app, and sends the answer on the enrolment call.
  assert.match(SRC, /type: 'collectorStatus'/);
  assert.match(SRC, /has_credential: before\.has_credential === true/);
  assert.match(SRC, /want_collector: true/);
  // And on the every-foreground call, which is a different place.
  assert.match(app, /has_credential: await heldByShell\(\)/);

  // The hand-down is the shape ios/COLLECTOR.md §3 documents.
  assert.match(SRC, /type: 'collector', enabled, origin/);
  assert.match(SRC, /type: 'collectorPermission', step/);
  for (const key of ['want_collector', 'has_credential', 'collectorStatus', 'collectorPermission']) {
    assert.ok(doc.includes(key), `${key} is not in the contract document`);
  }
});

/* ======================================================= switching trips */

const DAY3 = () => [
  visit({ place_id: 'home', place_name: 'Home', arrived_ms: T0 - 60 * MIN, left_ms: T0, minutes: 60 }),
  visit({ id: 2, arrived_ms: T0, left_ms: T0 + 20 * MIN, minutes: 20 }),
  visit({ id: 3, place_id: 'work', place_name: 'Work', arrived_ms: T0 + 20 * MIN, left_ms: T0 + 200 * MIN, minutes: 180 }),
  visit({ id: 4, arrived_ms: T0 + 200 * MIN, left_ms: T0 + 215 * MIN, minutes: 15 }),
  visit({ id: 5, place_id: 'gym', place_name: 'Gym', arrived_ms: T0 + 215 * MIN, left_ms: T0 + 260 * MIN, minutes: 45 }),
  visit({ id: 6, arrived_ms: T0 + 260 * MIN, left_ms: T0 + 280 * MIN, minutes: 20 }),
  visit({ id: 7, place_id: 'home', place_name: 'Home', arrived_ms: T0 + 280 * MIN, left_ms: null, minutes: 20 }),
];
const TRACK3 = [fix(0, 0), fix(1, 800), fix(20, 4000), fix(200, 4000), fix(201, 3500), fix(215, 2000),
  fix(260, 2000), fix(261, 1500), fix(280, 0)];

test('a trip is named from where it began to where it ended', () => {
  const rows = tripRows(DAY3(), TRACK3, T0 + 300 * MIN);
  const trips = rows.filter((r) => r.kind === 'journey');
  assert.deepEqual(trips.map(tripTitle), ['Home → Work', 'Work → Gym', 'Gym → Home']);
  // An unnamed end is left unnamed rather than called "Away".
  assert.equal(tripTitle({ from: null, to: 'Work' }), 'To Work');
  assert.equal(tripTitle({ from: 'Home', to: null }), 'From Home');
  assert.equal(tripTitle({ from: null, to: null }), 'On the move');
  assert.equal(tripTitle({ from: 'Home', to: 'Home' }), 'Around Home');
});

test('prev and next walk the day’s trips and stop at both ends', () => {
  const rows = tripRows(DAY3(), TRACK3, T0 + 300 * MIN);
  const first = tripNav(rows, T0);
  assert.equal(first.at, 0);
  assert.equal(first.prev, null);
  assert.equal(first.next.key, T0 + 200 * MIN);
  const mid = tripNav(rows, T0 + 200 * MIN);
  assert.deepEqual([mid.prev.key, mid.next.key], [T0, T0 + 260 * MIN]);
  const last = tripNav(rows, T0 + 260 * MIN);
  assert.equal(last.next, null);
  // A stay's start is not a trip, and nothing is no selection.
  assert.equal(tripNav(rows, T0 + 20 * MIN).at, -1);
  assert.equal(tripNav(rows, null).at, -1);
  // The card names its place in the day, and both ways out of it.
  const card = tripCardHtml(mid, T0 + 300 * MIN);
  assert.ok(card.includes('Trip 2 of 3'));
  assert.ok(card.includes(`data-map-trip="${T0}"`) && card.includes(`data-map-trip="${T0 + 260 * MIN}"`));
  assert.ok(tripCardHtml(first).includes('aria-label="Previous trip" disabled'));
});

test('THE SELECTION STAYS ON ITS TRIP when the day grows underneath it', () => {
  /* The bug this replaced: selection was the row's INDEX, and today's list
     grows while you look at it. A row arriving ahead of the selected trip
     (here: the overnight stay finally loading) shifted every index by one and
     the highlight jumped to a different row with nothing tapped. */
  const key = T0 + 200 * MIN;                     // Work → Gym
  const before = tripRows(DAY3().slice(1), TRACK3, T0 + 300 * MIN);
  const after = tripRows(DAY3(), TRACK3, T0 + 300 * MIN);
  const a = tripNav(before, key), b = tripNav(after, key);
  assert.equal(a.list[a.at].v.id, 4);
  assert.equal(b.list[b.at].v.id, 4, 'the selection moved to another trip');
  assert.equal(tripKey({ arrived_ms: null }), null);
});

test('a held (stationary) hole reads as its place in plain stop style (no hint); unknown holes still say No location', () => {
  const visits = [
    visit({ place_id: 'home', place_name: 'Home', arrived_ms: T0, left_ms: T0 + 60 * MIN, minutes: 60 }),
    visit({ id: 2, gap: true, lat: null, lon: null, place_name: 'No data', kind: 'gap',
      held_name: 'Bend, OR', held_place_id: null, arrived_ms: T0 + 60 * MIN, left_ms: T0 + 240 * MIN, minutes: 180 }),
    visit({ id: 3, gap: true, lat: null, lon: null, place_name: 'No data', kind: 'gap',
      held_name: null, arrived_ms: T0 + 240 * MIN, left_ms: T0 + 300 * MIN, minutes: 60 }),
    visit({ id: 4, place_id: 'work', place_name: 'Work', arrived_ms: T0 + 300 * MIN, left_ms: null, minutes: 60 }),
  ];
  const html = dayHtml(stateOf({ key: 'devon', tl: { visits, track: [] }, now: T0 + 360 * MIN }));
  assert.ok(html.includes('Bend, OR') && !html.includes('no updates'));
  assert.equal((html.match(/class="hole"/g) || []).length, 1, 'only the unknown hole is hatched');
  assert.equal((html.match(/No location/g) || []).length, 1);
});

/* ================================================ tapping a row shows its place */

test('tapping a day row: stops and held gaps show their place; holes say there is none', () => {
  const places = [{ id: 'home', name: 'Home', lat: 41.6, lon: -93.5 }];
  const visits = [
    visit({ place_id: 'home', place_name: 'Home', arrived_ms: T0, left_ms: T0 + 60 * MIN, minutes: 60 }),
    visit({ id: 2, arrived_ms: T0 + 60 * MIN, left_ms: T0 + 85 * MIN, minutes: 25 }), // the drive
    visit({ id: 3, lat: 41.7, lon: -93.4, area_name: 'Near Ames, IA', arrived_ms: T0 + 85 * MIN, left_ms: T0 + 120 * MIN, minutes: 35 }),
    visit({ id: 4, gap: true, lat: null, lon: null, kind: 'gap', held_name: 'Bend, OR', held_place_id: null,
      held_lat: 44.05, held_lon: -121.3, arrived_ms: T0 + 120 * MIN, left_ms: T0 + 200 * MIN, minutes: 80 }),
    visit({ id: 5, gap: true, lat: null, lon: null, kind: 'gap', held_name: 'Home', held_place_id: 'home',
      held_lat: 1, held_lon: 2, arrived_ms: T0 + 200 * MIN, left_ms: T0 + 240 * MIN, minutes: 40 }),
    visit({ id: 6, gap: true, lat: null, lon: null, kind: 'gap', held_name: null,
      arrived_ms: T0 + 240 * MIN, left_ms: T0 + 300 * MIN, minutes: 60 }),
  ];
  const track = [fix(60, 0), fix(61, 600), fix(85, 4000)];
  const rows = tripRows(visits, track, T0 + 400 * MIN);
  const tg = rows.map((r) => stopTarget(r, places));
  assert.equal(tg[1], null, 'a drive is handled by its trip card');
  assert.deepEqual([tg[0].lat, tg[0].lon, tg[0].saved], [41.6, -93.5, true], 'saved place: its centre');
  assert.deepEqual([tg[2].lat, tg[2].lon, tg[2].saved], [41.7, -93.4, false], 'unsaved stop: its own fix');
  assert.equal(tg[2].label, 'Near Ames, IA');
  assert.deepEqual([tg[3].lat, tg[3].lon, tg[3].label], [44.05, -121.3, 'Bend, OR'], 'held gap: the last fix');
  assert.deepEqual([tg[4].lat, tg[4].lon], [41.6, -93.5], 'held at a saved place: the centre');
  assert.equal(tg[5], null, 'genuine No location has no position');

  const st = stateOf({ key: 'devon', places, tl: { visits, track }, now: T0 + 400 * MIN, noLoc: T0 + 240 * MIN });
  const html = dayHtml(st);
  assert.equal((html.match(/data-map-stop="/g) || []).length, 4, 'every located row is tappable');
  assert.ok(html.includes(`data-map-stop="${T0 + 120 * MIN}"`));
  assert.ok(html.includes(`data-map-trip="${T0 + 60 * MIN}"`), 'the drive still opens its route');
  assert.ok(html.includes(`data-map-noloc="${T0 + 240 * MIN}"`));
  assert.ok(html.includes('No location was reported'));
  assert.ok(!dayHtml({ ...st, noLoc: null }).includes('No location was reported'), 'only after a tap');

  // A selected stop swaps the list for a small card with the way back.
  const card = dayHtml({ ...st, stop: T0 + 120 * MIN });
  assert.ok(card.includes('map-stopcard') && card.includes('Bend, OR') && card.includes('Whole day'));
  assert.equal((card.match(/<li /g) || []).length, 0);
  assert.ok(card.includes('data-map-stop=""'));
  assert.ok(dayHtml({ ...st, stop: 424242 }).includes('>Stops<'), 'a stale key is no selection');
  assert.ok(dayHtml({ ...st, stop: T0 + 240 * MIN }).includes('>Stops<'), 'a hole cannot be selected');
  assert.ok(stopCardHtml(rows[0], tg[0], T0 + 400 * MIN).includes('Home'));
});

/* 2026-12-07: Devon's card said "Live location is on." for two days while his
   phone sent Casa nothing. Holding a pass is not the same as sending. */
test('not sending: the card says why in plain words, and offers Reconnect', async () => {
  const ok = shellSays({ has_credential: true, authorization: 'always', monitoring: true, queued: 0, last_upload_ts: Math.floor(T0 / 1000) - 60 });
  assert.equal(collectorProblem(ok, DEVON, T0), null, 'a working phone is just on');
  assert.match(collectorActsHtml(DEVON, stateOf({ collector: { shell: ok, state: 'on' } })), /Live location is on\./);
  const cases = [
    [{ authorization: 'denied' }, /Location access is off/],
    [{ authorization: 'whenInUse' }, /While Using/],
    [{ monitoring: false }, /Tracking has stopped/],
    [{ last_error: 'rejected: http 400' }, /didn’t accept/],
    [{ queued: 40, last_upload_ts: Math.floor((T0 - 3 * HOUR) / 1000) }, /^40 locations are waiting to upload since /],
  ];
  for (const [over, want] of cases) {
    const shell = { ...ok, ...over };
    assert.match(collectorProblem(shell, DEVON, T0) || '', want, JSON.stringify(over));
  }
  // The app thinks it is fine, but the server has heard nothing: still said.
  const silentMe = { ...DEVON, stale: true, last_ms: T0 - 34 * HOUR };
  assert.match(collectorProblem(ok, silentMe, T0), /^Casa hasn’t heard from this phone since /);
  const html = collectorActsHtml(silentMe, stateOf({ collector: { shell: ok, state: 'on' } }));
  assert.match(html, /<p class="map-fail">Not sending: Casa hasn’t heard from this phone since /);
  assert.match(html, /data-map-live="reconnect"[^>]*>Reconnect</);
  assert.doesNotMatch(html, /Live location is on/);
  // Not holding a pass, or an older app that sends no keys: no accusation.
  assert.equal(collectorProblem(shellSays(), DEVON, T0), null);
  assert.equal(collectorProblem({ has_credential: true }, DEVON, T0), null);
  // A transient rate limit is not "not sending".
  assert.equal(collectorProblem({ ...ok, last_error: 'rate_limited' }, DEVON, T0), null);

  // Reconnect asks the server for a fresh pass even though the app holds one.
  const api = fakeApi();
  const b = fakeBridge();
  const out = await enrolCollector({
    bridge: b, apiJson: api.apiJson, shellStatus: async () => ok,
    origin: 'https://example.invalid', places: [], reconnect: true,
  });
  assert.equal(api.calls[0].body.has_credential, false, 'reconnect mints');
  assert.equal(b.sent[0].credential, FIXTURE_PASS, 'and hands the new pass down');
  assert.equal(out.state, 'on');
  // Without reconnect, a held pass is never rotated.
  const api2 = fakeApi();
  await enrolCollector({ bridge: fakeBridge(), apiJson: api2.apiJson, shellStatus: async () => ok, origin: 'https://example.invalid', places: [] });
  assert.equal(api2.calls[0].body.has_credential, true);
});
