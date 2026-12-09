/* Who is open on the map: select, switch, dismiss restores the camera, a
   finger on the map cancels the restore, and everyone else stays on screen. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
const S = await import('../web/assets/map-select.js');

const cam = { lat: 41.5, lon: -90.5, zoom: 13 };

test('select then dismiss flies back to the saved camera', () => {
  const s = S.createSelection();
  assert.equal(s.tap('vida', cam), 'open');
  assert.equal(s.key, 'vida');
  assert.deepEqual(s.close(), cam);
  assert.equal(s.key, null);
});

test('saved camera is a copy, not the live object', () => {
  const s = S.createSelection();
  const c = { ...cam };
  s.open('vida', c); c.zoom = 3;
  assert.equal(s.close().zoom, 13);
});

test('switching keeps the sheet and the ORIGINAL camera', () => {
  const s = S.createSelection();
  s.tap('vida', cam);
  assert.equal(s.tap('miley', { lat: 1, lon: 1, zoom: 16 }), 'switch');
  assert.equal(s.key, 'miley');
  assert.deepEqual(s.close(), cam);
});

test('tapping the same person again closes', () => {
  const s = S.createSelection();
  s.tap('vida', cam);
  assert.equal(s.tap('vida', cam), 'close');
});

test('a pan or pinch after selecting cancels the restore', () => {
  const s = S.createSelection();
  s.tap('vida', cam);
  s.userMoved();
  assert.equal(s.close(), null);
  assert.equal(s.key, null);
});

test('a move before the switch does not poison the next person', () => {
  const s = S.createSelection();
  s.tap('vida', cam); s.userMoved(); s.tap('miley', cam);
  assert.deepEqual(s.close(), cam);
});

test('a move with nobody open is ignored; closing nobody restores nothing', () => {
  const s = S.createSelection();
  s.userMoved();
  assert.equal(s.close(), null);
  s.open('a', cam);
  assert.deepEqual(s.close(), cam);
});

test('other people remain rendered when one is selected', () => {
  const people = [{ key: 'a', lat: 1 }, { key: 'b', lat: 2 }, { key: 'c' }];
  const shown = S.mapPeople(people, (p) => p.lat != null);
  assert.deepEqual(shown.map((p) => p.key), ['a', 'b']);
});

test('swipe: far or fast down dismisses, a short one does not, up opens', () => {
  assert.equal(S.swipeOutcome(120, 400, 'peek'), 'dismiss');
  assert.equal(S.swipeOutcome(30, 30, 'peek'), 'dismiss'); // a flick
  assert.equal(S.swipeOutcome(30, 400, 'peek'), 'peek');
  assert.equal(S.swipeOutcome(-60, 200, 'peek'), 'full');
  assert.equal(S.swipeOutcome(2, 100, 'peek'), 'tap');
  assert.equal(S.swipeOutcome(110, 500, 'full'), 'peek'); // full steps to peek first
  assert.equal(S.swipeOutcome(260, 400, 'full'), 'dismiss');
});

test('camera nudges only when the pin leaves the visible part', () => {
  const box = { left: 40, top: 80, right: 350, bottom: 400 };
  assert.equal(S.needsNudge({ x: 200, y: 200 }, box), false);
  assert.equal(S.needsNudge({ x: 200, y: 500 }, box), true);
  assert.equal(S.needsNudge(null, box), false);
});
