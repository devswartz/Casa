/*
 * The two-person Map (docs/map-review.md §2.5, A3/A5/A6/A8): partner hero,
 * Miley, you; the hero's line by state; "Name this spot" only on your own
 * card and never while moving; the SVG pause glyph; the rail.
 * Rendered by tools/map-render/two-person.mjs too (phone, iPad, desktop).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  partnerOf, heroFacts, heroHtml, miniRow, dockListHtml, personActsHtml, pauseActsHtml, mapShellHtml, mapHandleHtml, COLLAR_HOME_MIN, memberRow, pinHtml, apartHtml, showAge, staleLine,
} from '../web/assets/map-view.js';

const NOW = Date.UTC(2026, 11, 4, 18, 0);
const MIN = 60_000;
const LAT = 41.5, LON = -90.5;
const P = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, place_id: null, place_name: null, since_ms: NOW - 60 * MIN,
  lat: LAT, lon: LON, accuracy: 6, distance_m: 0, battery: 70, battery_state: 'not_charging', last_ms: NOW - MIN, speed_mps: null,
  stale: false, paused: null, is_me: false, ...o });
const devon = P('devon', 'Devon Swartz', { is_me: true, place_id: 'work', place_name: 'Work', lat: LAT + 0.02, distance_m: 2200, can_pause: true });
const vida = P('vida', 'Vida Swartz', { lat: LAT - 0.01, distance_m: 1100, speed_mps: 17, speed_src: 'reported', last_ms: NOW - 15_000 });
const miley = P('miley', 'Miley', { kind: 'tracker', locate: false, place_id: 'home', place_name: 'Home', last_ms: NOW - 22 * MIN });
const st = (o = {}) => ({ people: [devon, vida, miley], now: NOW, ...o });

test('the partner is whoever is neither you nor a collar; none without a "me"', () => {
  assert.equal(partnerOf([devon, vida, miley]).key, 'vida');
  assert.equal(partnerOf([{ ...devon, is_me: false }, { ...vida, is_me: true }, miley]).key, 'devon', 'Vida’s view leads with Devon');
  assert.equal(partnerOf([{ ...devon, is_me: false }, vida, miley]), null);
  assert.equal(partnerOf([devon, miley]), null);
});

test('the dock: partner hero first, then Miley, then you; no "Vida is … away" line above them', () => {
  const h = dockListHtml(st());
  const at = (k) => h.indexOf(`data-map-person="${k}"`);
  assert.ok(h.includes('class="map-hero'));
  assert.ok(at('vida') < at('miley') && at('miley') < at('devon'), 'partner, Miley, me');
  assert.doesNotMatch(h, /Vida is .* away/);
  assert.match(h, /data-map-me="1"/);
  assert.match(h, /data-map-history="vida"/, 'History one tap from the hero');
  // No partner (viewer not on the map): the plain list, people before collars.
  const plain = dockListHtml(st({ people: [miley, { ...devon, is_me: false }, vida] }));
  assert.ok(!plain.includes('map-hero') && plain.indexOf('"devon"') < plain.indexOf('"miley"'));
});

test('the hero line by state: driving, at a place, away, stale (with Ask), paused, none', () => {
  assert.deepEqual(heroFacts(vida, [devon, vida, miley], NOW).head, 'Driving · 38 mph');
  assert.match(heroFacts(vida, [devon, vida, miley], NOW).sub, /mi from home · [\d.]+ mi from you/);
  const atWork = { ...vida, speed_mps: null, place_id: 'vwork', place_name: "Vida's Work", since_ms: NOW - 3 * 60 * MIN };
  assert.match(heroFacts(atWork, [devon, atWork], NOW).head, /^At Vida's Work since \d/);
  const away = { ...vida, speed_mps: null };
  assert.match(heroFacts(away, [devon, away], NOW).head, /mi from you$/);
  const stale = { ...vida, speed_mps: null, stale: true, last_ms: NOW - 5 * 60 * MIN };
  // Stale says WHY it is grey, in plain words (2026-12-07).
  assert.match(heroFacts(stale, [devon, stale], NOW).head, /^Vida’s phone hasn’t reported since \d/);
  assert.match(heroFacts({ ...stale, is_me: true }, [stale], NOW).head, /^Your phone hasn’t reported since \d/);
  assert.equal(heroFacts({ ...stale, place_name: 'Home' }, [devon, stale], NOW).sub, 'last seen at Home');
  assert.match(heroHtml(stale, '200 85%', 'V', NOW, st({ people: [devon, stale, miley] })), /data-map-ask="vida"[^>]*>Ask</);
  const paused = { ...vida, paused: { until_ms: NOW + 40 * MIN } };
  assert.match(heroFacts(paused, [devon, paused], NOW).head, /^Paused until/);
  assert.equal(heroFacts({ ...vida, last_ms: null }, [devon], NOW).head, 'No location yet');
  // Never an extrapolated ETA.
  assert.doesNotMatch(JSON.stringify(heroFacts(vida, [devon, vida], NOW)), /min\b/);
});

test('Miley’s row says the collar cadence at home; a stale collar says last seen', () => {
  assert.match(miniRow(miley, '150 52%', 'M', NOW, st()), new RegExp(`collar checks in every ${COLLAR_HOME_MIN} min at home`));
  const old = { ...miley, stale: true, last_ms: NOW - 3 * 60 * MIN };
  const r = miniRow(old, '150 52%', 'M', NOW, st());
  assert.match(r, /last seen/);
  assert.doesNotMatch(r, /every 30 min|data-map-ask/, 'a collar is never asked');
});

test('a held person never shows an age, anywhere; a moving one who went quiet still does', () => {
  const heldAt = { ...vida, speed_mps: null, place_id: null, place_name: null, held: true, held_by: 'departure', rest_since_ms: NOW - 6 * 60 * MIN, last_ms: NOW - 6 * 60 * MIN, stale: false };
  const ppl = [devon, heldAt, miley];
  const all = [heroHtml(heldAt, '200 85%', 'V', NOW, st({ people: ppl })), mapHandleHtml(st({ people: ppl, key: 'vida' })),
    memberRow(heldAt, '200 85%', 'V', NOW, st({ people: ppl })), miniRow(heldAt, '200 85%', 'V', NOW, st({ people: ppl })),
    pinHtml(heldAt, '200 85%', 'V', NOW, st({ people: ppl })), pinHtml(heldAt, '200 85%', 'V', NOW, st({ people: ppl }), true)];
  for (const h of all) assert.doesNotMatch(h, /\bago\b|\b6h\b|last seen|last update/i);
  assert.match(heroFacts(heldAt, ppl, NOW).head, /^Here since/);
  assert.equal(apartHtml(ppl, NOW).includes('ago'), false);
  const collar = { ...miley, held: true, held_by: 'place', last_ms: NOW - 6 * 60 * MIN };
  assert.doesNotMatch(miniRow(collar, '150 52%', 'M', NOW, st()), /\bago\b/);
  // A moving person (not held) who went quiet keeps the age.
  const quiet = { ...vida, speed_mps: null, held: false, held_by: null, last_ms: NOW - 20 * MIN };
  assert.match(heroHtml(quiet, '200 85%', 'V', NOW, st({ people: [devon, quiet] })), /20 min ago/);
  assert.equal(showAge(quiet), true);
  assert.equal(showAge(heldAt), false);
  // A held person whose fuse ran out (stale) is no longer held: it is honest again.
  assert.equal(showAge({ ...heldAt, stale: true }), true);
});

test('"Name this spot": your own card only, and never while moving', () => {
  const meAway = { ...devon, place_id: null, place_name: null };
  assert.match(personActsHtml(meAway, st(), false), /Name this spot/);
  assert.doesNotMatch(personActsHtml(meAway, st(), true), /Name this spot/, 'moving');
  assert.doesNotMatch(personActsHtml({ ...vida, speed_mps: null }, st(), false), /Name this spot/, 'never on the partner’s card');
  assert.match(personActsHtml(vida, st(), false), /data-map-history="vida"/, 'the card links to History');
});

test('the pause glyph is the SVG, never ⏸', () => {
  const html = pauseActsHtml(devon, {}) + pauseActsHtml({ ...devon, paused: { until_ms: null } }, {})
    + dockListHtml(st({ people: [{ ...devon, paused: { until_ms: null } }, { ...vida, paused: { until_ms: null } }, miley] }));
  assert.ok(!html.includes('⏸'));
  assert.match(html, /<svg/);
});

test('the rail is two buttons (Recenter, More); More is labelled; no magnifier; the card has no scrubber', () => {
  const shell = mapShellHtml();
  const rail = shell.slice(shell.indexOf('class="map-acts"'), shell.indexOf('id="map-more"'));
  assert.equal((rail.match(/<button/g) || []).length, 2);
  assert.match(rail, /data-map-fit="1"/);
  assert.match(rail, /data-map-more="1"/);
  for (const w of ['Places', 'Alerts', 'History', 'Fun &amp; recap', 'Satellite']) assert.ok(shell.includes(`<b>${w}</b>`), w);
  assert.doesNotMatch(shell, /aria-label="Show everyone"/);
  const head = mapHandleHtml(st({ key: 'vida' }));
  assert.doesNotMatch(head, /people-scrub|data-map-day/);
  assert.match(head, /from you/);
  assert.doesNotMatch(head, /Vida is/, 'the partner’s card does not talk about them in the third person');
});

test('a grey (stale) person\'s pin and row say why: "Phone hasn’t reported since …" (2026-12-07)', () => {
  const stale = { ...vida, speed_mps: null, stale: true, last_ms: NOW - 34 * 60 * MIN, place_id: 'home', place_name: 'Home' };
  const s = st({ people: [devon, stale, miley] });
  assert.match(staleLine(stale, NOW), /^Phone hasn’t reported since /);
  const pin = pinHtml(stale, '200 85%', 'V', NOW, s);
  assert.match(pin, /class="people-mk[^"]*\bold\b/, 'still grey');
  assert.match(pin, /<span class="mk-age">Phone hasn’t reported since [^<]+<\/span>/);
  assert.match(pin, /title="Phone hasn’t reported since /);
  // Fanned out beside someone: the short age stays in the label, the words in the title.
  const tight = pinHtml(stale, '200 85%', 'V', NOW, s, true);
  assert.doesNotMatch(tight, /mk-age">Phone/);
  assert.match(tight, /title="Phone hasn’t reported since /);
  // Your own stale row says it too.
  const me = { ...devon, stale: true, last_ms: NOW - 5 * 60 * MIN, speed_mps: null };
  assert.match(miniRow(me, '200 85%', 'D', NOW, st({ people: [me, vida] })), /<i>Phone hasn’t reported since /);
  // Never for: a fresh person, a paused one, a collar, or someone with the server's offline line.
  assert.equal(staleLine({ ...vida, stale: false }, NOW), '');
  assert.equal(staleLine({ ...stale, paused: { until_ms: null } }, NOW), '');
  assert.equal(staleLine({ ...stale, kind: 'tracker' }, NOW), '');
  assert.equal(staleLine({ ...stale, connection: { offline: true, line: "Vida's phone is offline since 2:06 PM" } }, NOW), '');
  assert.equal(staleLine({ ...stale, last_ms: null }, NOW), '');
});
