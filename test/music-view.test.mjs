// Media -> Music page helpers (web/assets/music-view.js): rooms only, no
// speaker words; the Now card, the Where panel and the Change music sheet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { nowHtml, whereHtml, tileHtml, sheetHtml, labelOf, targetOf, itemsHtml, TABS, volumeView, masterOf, balancesOf, scaled, VOLUME_STEP } from '../web/assets/music-view.js';

const DEVICE_WORDS = /echo|\bdot\b|alexa group|spotify connect|device|speaker group/i;
const room = (id, name, floor, extra = {}) => ({ id, name, floor, status: 'off', on: false, other: null, volume: 20, can_play: true, note: null, hidden: false, ...extra });
const ROOMS = [room('kitchen', 'Kitchen', 'up'), room('living_room', 'Living Room', 'up'), room('bedroom', 'Master Bedroom', 'up'), room('office', 'Office', 'up'), room('tv_area', 'Basement', 'down')];
const base = (over = {}) => ({
  spotify: { configured: true, linked: true, reason: null, account: { display_name: 'Devon', premium: true }, missing_scopes: [] },
  now: null, idle_reason: 'Nothing playing. Pick music and rooms.',
  rooms: ROOMS.map((r) => ({ ...r })),
  floors: [{ id: 'up', name: 'Upstairs', rooms: ['kitchen', 'living_room', 'bedroom', 'office'] }, { id: 'down', name: 'Basement', rooms: ['tv_area'] }],
  chips: [{ id: 'everywhere', name: 'Everywhere', rooms: ['kitchen', 'living_room', 'bedroom', 'office', 'tv_area'] }, { id: 'up', name: 'Upstairs', rooms: ['kitchen', 'living_room', 'bedroom', 'office'] }, { id: 'down', name: 'Basement', rooms: ['tv_area'] }],
  rooms_reason: null, via: null, updated_at: '2026-12-20T10:00:00Z', ...over,
});
const playing = (ids, over = {}) => {
  const st = base();
  for (const r of st.rooms) if (ids.includes(r.id)) Object.assign(r, { on: true, status: 'playing' });
  st.now = { playing: true, title: 'Dancing Queen', artist: 'ABBA', album: 'Arrival', art: 'https://i.scdn.co/x.jpg', uri: 'spotify:track:1', duration_ms: 231000, progress_ms: 61000, shuffle: false, repeat: 'off', disallows: [], rooms: ids, label: labelOf(st, ids), elsewhere: null, ...over };
  st.idle_reason = null;
  return st;
};
const all = (st, o) => nowHtml(st) + whereHtml(st, o) + sheetHtml(st, { tab: 'search', q: '', res: null, busy: false, err: null, rooms: new Set(st.now?.rooms || []), lists: {} });

test('labels: Everywhere, a floor, one room, or names', () => {
  const st = base();
  assert.equal(labelOf(st, ['kitchen', 'living_room', 'bedroom', 'office', 'tv_area']), 'Everywhere');
  assert.equal(labelOf(st, ['office', 'bedroom', 'living_room', 'kitchen']), 'Upstairs');
  assert.equal(labelOf(st, ['office']), 'Office');
  assert.equal(labelOf(st, ['office', 'kitchen']), 'Office and Kitchen');
  assert.equal(labelOf(st, []), '');
  assert.deepEqual(targetOf(playing(['office']), new Set(['kitchen'])), ['office'], 'the rooms on now win over a stale pick');
  assert.deepEqual(targetOf(base(), new Set(['kitchen'])), ['kitchen']);
});

test('idle: says nothing plays and offers to pick music; tapping rooms picks where it will go', () => {
  const st = base();
  const now = nowHtml(st);
  assert.match(now, /Nothing playing/);
  assert.match(now, /data-change/);
  assert.doesNotMatch(now, /data-player/);
  assert.match(nowHtml(st, new Set(['office'])), /Pick music for Office/);
  const w = whereHtml(st, { pick: new Set(['office']) });
  assert.match(w, /<div class="mu-room on[^"]*">\s*<div class="mu-rhead"><button type="button" class="mu-rtop" data-room="office" aria-pressed="true"/);
  assert.match(w, /Will play here/);
  assert.match(w, /data-alloff>Clear</);
  assert.doesNotMatch(w, /data-only/, 'no Only/Move while nothing plays');
  assert.doesNotMatch(w, /data-master/);
});

test('playing in one room: transport, seek, where label; that room on with its volume; others offer Move', () => {
  const st = playing(['office']);
  const now = nowHtml(st);
  assert.match(now, /Dancing Queen/);
  assert.match(now, /ABBA · Arrival/);
  assert.match(now, /class="mu-where on">.*Office</);
  for (const p of ['previous', 'pause', 'next']) assert.match(now, new RegExp(`data-player="${p}"`));
  assert.match(now, /data-seek[^>]*|max="231000"/);
  assert.match(now, /1:01/);
  assert.match(now, /3:51/);
  assert.match(now, /data-shuffle="on"/);
  assert.match(now, /data-repeat="context"/);
  assert.match(now, /Change music/);
  const w = whereHtml(st);
  assert.match(w, /data-room="office" aria-pressed="true"/);
  assert.match(w, /data-rvol="office"/);
  assert.doesNotMatch(w, /data-only="office"/, 'the only room playing has no Only');
  assert.match(w, /data-only="kitchen"[^>]*>Move here</);
  assert.match(w, /data-alloff>All off</);
  assert.doesNotMatch(w, /data-master/, 'one room: its own slider is enough');
});

test('a floor: its chip is on, master volume shown, each room offers Only', () => {
  const st = playing(['kitchen', 'living_room', 'bedroom', 'office']);
  assert.equal(st.now.label, 'Upstairs');
  const w = whereHtml(st);
  assert.match(w, /data-chip="up" aria-pressed="true"/);
  assert.match(w, /data-chip="everywhere" aria-pressed="false"/);
  assert.match(w, /data-master/);
  assert.match(w, /data-only="kitchen"[^>]*>Only here</);
  assert.match(w, /<h4>Upstairs<\/h4>.*<h4>Basement<\/h4>/s);
});

test('paused, repeat one, shuffle on, disallowed skips', () => {
  const st = playing(['office'], { playing: false, shuffle: true, repeat: 'track', disallows: ['skipping_prev'] });
  const now = nowHtml(st);
  assert.match(now, /data-player="resume" aria-label="Play"/);
  assert.match(now, /Paused · Office/);
  assert.match(now, /data-shuffle="off"[^>]*aria-pressed="true"/);
  assert.match(now, /data-repeat="off"[^>]*aria-label="Repeat one"/);
  assert.match(now, /data-player="previous" aria-label="Previous" disabled/);
});

test('music elsewhere (a phone) shows in the Now card with no room on', () => {
  const st = playing([], { label: 'Playing on a phone', elsewhere: 'on a phone' });
  for (const r of st.rooms) Object.assign(r, { on: false, status: 'off' });
  assert.match(nowHtml(st), /Playing on a phone/);
  assert.match(whereHtml(st), /data-room="office" aria-pressed="false"/);
});

test('room states: something else playing, offline, can\'t play; hidden rooms only in Edit', () => {
  const st = base();
  Object.assign(st.rooms[0], { status: 'other', other: { title: 'News', artist: null } });
  Object.assign(st.rooms[1], { status: 'unavailable', can_play: false, note: 'Offline', volume: null });
  Object.assign(st.rooms[2], { can_play: false, note: "Master Bedroom can't play Spotify right now." });
  Object.assign(st.rooms[4], { hidden: true });
  st.floors[1].rooms = [];
  st.floors = st.floors.filter((f) => f.rooms.length);
  const w = whereHtml(st);
  assert.match(w, /Also playing: News/);
  assert.match(w, /data-room="living_room" aria-pressed="false" disabled/);
  assert.match(w, /Offline/);
  assert.match(w, /Master Bedroom can&#39;t play Spotify right now|Master Bedroom can't play Spotify right now/);
  assert.doesNotMatch(w, /data-room="tv_area"/);
  assert.match(w, /Edit rooms \(1 hidden\)/);
  const e = whereHtml(st, { edit: true });
  assert.match(e, /data-hide="tv_area" data-to="show"/);
  assert.match(e, /data-hide="kitchen" data-to="hide"/);
  assert.match(e, />Done</);
});

test('errors are shown where the control would be, in room words', () => {
  const st = base({ rooms_reason: 'casa is not connected to Home Assistant.' });
  assert.match(whereHtml(st), /role="alert"[^>]*>casa is not connected to Home Assistant/);
  assert.match(whereHtml(base({ rooms: [], floors: [], chips: [] })), /no rooms with a speaker/);
  const notLinked = base({ spotify: { configured: true, linked: false, reason: 'Your Spotify is not linked yet.' } });
  assert.match(nowHtml(notLinked), /data-link/);
  assert.match(nowHtml(base({ idle_reason: 'Spotify is not answering (HTTP 503).' })), /Spotify is not answering/);
  assert.match(nowHtml(null), /Asking Spotify/);
});

test('quiet rooms are explained in room words', () => {
  const st = playing(['kitchen', 'living_room']);
  st.via = { kind: 'group_quiet', quiet: ['bedroom'] };
  assert.match(whereHtml(st), /Master Bedroom is kept silent so the music stays in sync/);
});

test('Change music sheet: room chips, four tabs, items play by uri; needs rooms', () => {
  const st = playing(['office']);
  const sh = { tab: 'recent', q: '', res: null, busy: false, err: null, rooms: new Set(['office']), lists: { recent: { items: [{ kind: 'track', uri: 'spotify:track:9', name: 'S<1>', subtitle: 'A' }], reason: null } } };
  const html = sheetHtml(st, sh);
  assert.match(html, /role="dialog"/);
  assert.match(html, /Play in Office/);
  assert.match(html, /data-to="office" aria-pressed="true"/);
  assert.match(html, /data-to="kitchen" aria-pressed="false"/);
  assert.deepEqual(TABS.map(([k]) => k), ['search', 'playlists', 'recent', 'liked']);
  for (const [k] of TABS) assert.match(html, new RegExp(`data-tab="${k}"`));
  assert.match(html, /data-tab="recent" aria-selected="true"/);
  assert.match(html, /data-track="spotify:track:9"/);
  assert.match(html, /S&lt;1&gt;/);
  assert.match(sheetHtml(st, { ...sh, rooms: new Set() }), /Pick rooms to play in/);
  assert.match(sheetHtml(st, { ...sh, err: 'Pick one or more rooms first.' }), /role="alert"[^>]*>Pick one or more rooms first/);
  assert.match(itemsHtml(null, 'your Liked Songs'), /Reading your Liked Songs/);
  assert.match(itemsHtml({ error: 'link Spotify again (Unlink, then Link Spotify)' }), /role="alert"/);
  assert.match(itemsHtml({ items: [], reason: 'No liked songs.' }), /No liked songs/);
  assert.equal(sheetHtml(st, null), '');
});

test('no speaker, group or device names anywhere on the page', () => {
  const cases = [base(), playing(['office']), playing(['kitchen', 'living_room', 'bedroom', 'office']), playing(['kitchen', 'living_room', 'bedroom', 'office', 'tv_area'])];
  const q = playing(['kitchen', 'living_room']); q.via = { kind: 'group_quiet', quiet: ['bedroom'] }; cases.push(q);
  for (const st of cases) {
    const html = all(st) + all(st, { edit: true });
    const text = html.replace(/<[^>]+>/g, ' ');
    assert.doesNotMatch(text, DEVICE_WORDS, text.match(DEVICE_WORDS)?.[0]);
  }
});

test('names and ids are escaped', () => {
  const st = base();
  st.rooms[0].name = '<img src=x>';
  assert.doesNotMatch(tileHtml(st.rooms[0], { live: false, pick: new Set(), busy: new Set(), edit: false, onCount: 0 }), /<img src=x>/);
});

test('volume: the let-go value stays against a stale poll until the speaker agrees (within one Echo step) or time runs out', () => {
  const st = playing(['office']);
  st.rooms.find((r) => r.id === 'office').volume = 20;
  const pend = new Map([['office', { value: 70, until: 10_000, live: false }]]);
  let v = volumeView(st, pend, 1000);
  assert.equal(v.st.rooms.find((r) => r.id === 'office').volume, 70, 'stale 20 does not win');
  assert.deepEqual(v.settled, []);
  assert.equal(st.rooms.find((r) => r.id === 'office').volume, 20, 'the state itself is not changed');
  st.rooms.find((r) => r.id === 'office').volume = 70 - VOLUME_STEP + 1;
  v = volumeView(st, pend, 1000);
  assert.deepEqual(v.settled, ['office'], 'within a step: settled');
  assert.equal(v.st.rooms.find((r) => r.id === 'office').volume, 61, 'and the speaker is shown');
  st.rooms.find((r) => r.id === 'office').volume = 20;
  assert.deepEqual(volumeView(st, pend, 10_000).settled, ['office'], 'timed out: the speaker wins');
  const live = new Map([['office', { value: 70, until: Infinity, live: true }]]);
  st.rooms.find((r) => r.id === 'office').volume = 70;
  v = volumeView(st, live, 99_999);
  assert.deepEqual(v.settled, [], 'never settled while the finger is down');
  assert.equal(v.st.rooms.find((r) => r.id === 'office').volume, 70);
});

test('volume: All rooms shows the loudest room; while dragged the rooms preview their balance times it', () => {
  const st = playing(['kitchen', 'office']);
  st.rooms.find((r) => r.id === 'kitchen').volume = 50;
  st.rooms.find((r) => r.id === 'office').volume = 25;
  st.rooms.find((r) => r.id === 'bedroom').volume = 90; // off: not part of the mix
  assert.equal(masterOf(st), 50);
  assert.deepEqual(balancesOf(st), { kitchen: 1, office: 0.5 });
  st.rooms.find((r) => r.id === 'office').balance = 0.4;
  assert.deepEqual(balancesOf(st), { kitchen: 1, office: 0.4 }, 'the server balance wins over the shown levels');
  assert.equal(scaled(0.5, 130), 65);
  assert.equal(scaled(1, 130), 100, 'clamped at 100');
  assert.equal(scaled(0.5, 25), 13);
  const pend = new Map([['*', { value: 20, until: Infinity, live: true, base: { kitchen: 1, office: 0.5 } }]]);
  const v = volumeView(st, pend, 0);
  assert.equal(v.master, 20, 'the dragged value, not a recomputed one');
  assert.equal(v.st.rooms.find((r) => r.id === 'kitchen').volume, 20);
  assert.equal(v.st.rooms.find((r) => r.id === 'office').volume, 10);
  assert.equal(v.st.rooms.find((r) => r.id === 'bedroom').volume, 90, 'rooms that are off are left alone');
  assert.match(whereHtml(v.st, { master: v.master }), /data-master[^>]*value="20"|value="20"[^>]*data-master/);
  const done = new Map([['*', { value: 20, until: 5000, live: false, base: { kitchen: 1, office: 0.5 } }]]);
  st.rooms.find((r) => r.id === 'kitchen').volume = 20;
  assert.deepEqual(volumeView(st, done, 100).settled, ['*'], 'the loudest room agrees: settled');
});

test('a room whose volume change was never taken says so under its slider; three separate targets per room', () => {
  const st = playing(['office', 'kitchen']);
  st.rooms.find((r) => r.id === 'kitchen').volume_note = "The volume didn't change here: too many changes too quickly. Try again in a moment.";
  const w = whereHtml(st);
  assert.match(w, /data-rvol="kitchen"[^>]*>[\s\S]*?<p class="mu-vnote" role="alert">The volume didn't change here/);
  assert.equal((w.match(/mu-vnote/g) || []).length, 1, 'only on the room it is about');
  // On/off and Only/Move in the head row, the slider in a row of its own (full card width on a phone).
  assert.match(w, /<div class="mu-rhead"><button type="button" class="mu-rtop" data-room="kitchen"[\s\S]*?<button type="button" class="mu-only" data-only="kitchen"[^>]*>Only here<\/button><\/div>\s*<div class="mu-rbot"><input type="range"[^>]*style="--p:20%"/);
  assert.match(w, /<label class="mu-master">[\s\S]*?<input type="range"[^>]*style="--p:20%"[^>]*data-master/);
  assert.doesNotMatch(w.replace(/<[^>]*>/g, ' '), DEVICE_WORDS, 'no device names in what the page says');
});

test('one speaker pipe: anyone sees and controls what plays, "Started by" says who; no link only hides picking music', () => {
  const st = playing(['kitchen']);
  st.started_by = 'Vida';
  assert.match(nowHtml(st), /class="mu-by">Started by Vida</);
  assert.doesNotMatch(nowHtml(playing(['kitchen'])), /Started by/);
  const guest = playing(['kitchen']);
  guest.spotify = { configured: true, linked: false, reason: 'Your Spotify is not linked yet.' };
  const g = nowHtml(guest);
  assert.match(g, /Dancing Queen/);
  assert.match(g, /data-player="pause"/);
  assert.match(g, /data-repeat=/);
  assert.match(g, /data-link/);
  assert.doesNotMatch(g, /data-change/, 'picking music needs your own Spotify');
  assert.match(g, /You can still control what plays/);
  assert.match(nowHtml(base({ spotify: { configured: false, reason: 'Spotify is not set up on this casa yet.' } })), /not set up/);
});
