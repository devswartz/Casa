/*
 * Audiobooks player (web/assets/books-player.js): switching EDITIONS mid-listen.
 * No browser and no jsdom: a small fake DOM below gives the player what it
 * touches (elements that remember innerHTML/textContent, and <audio> elements
 * that fire their events a task later, as browsers do). The casa API is a mock
 * that behaves like ABS behind casa: one open session per device (opening
 * another closes it), progress saved on sync/close, 404 for a session ABS no
 * longer has open. Nothing here reaches a real server.
 *
 * What these pin down, per switch:
 *   - the old edition is silenced first, its position saved and its session
 *     closed BEFORE the other edition's session is opened;
 *   - the new edition starts at ITS OWN saved position; switching back resumes
 *     the old one where it was left;
 *   - nothing from the old file (late events, a sync already on its way) lands
 *     on the new one; speed and the sleep timer carry over sensibly;
 *   - two taps in flight never leave a session open; a failed close does not
 *     block the switch and is shown; a failed open is shown, nothing plays, and
 *     the edition chips still lead back;
 *   - the chips' progress follows the switch;
 *   - a session ABS expired is replaced, not synced into the void every 15 s;
 *   - in the iOS shell the native engine gets pause, then a new numbered load
 *     with the new edition's metadata, and late events from the old load are
 *     ignored.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

/* ------------------------------------------------------------ fake DOM -- */
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 12) => { for (let i = 0; i < n; i++) await tick(); };

class El {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase(); this.hidden = false; this.dataset = {}; this.textContent = ''; this.value = '';
    this.disabled = false; this.innerHTML = ''; this.attrs = {}; this.kids = new Map(); this.on = {};
    this.style = { setProperty() {} };
    const cls = new Set();
    this.classList = { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c),
      toggle: (c, f) => { (f ?? !cls.has(c)) ? cls.add(c) : cls.delete(c); } };
  }
  querySelector(sel) { if (!this.kids.has(sel)) this.kids.set(sel, new El()); return this.kids.get(sel); }
  querySelectorAll() { return []; }
  append() {}
  closest() { return null; }
  setAttribute(k, v) { this.attrs[k] = v; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(t, f) { (this.on[t] ||= []).push(f); }
  fire(type) { for (const f of this.on[type] || []) f({ type, target: this }); }
  later(type) { setTimeout(() => this.fire(type), 0); }
}

class FakeAudio extends El {
  constructor() { super('audio'); this._src = ''; this.paused = true; this.currentTime = 0; this.readyState = 0; this.duration = NaN; this.playbackRate = 1; this.ended = false; this.error = null; }
  get src() { return this._src; }
  set src(v) { this._src = v; this.readyState = 0; }
  removeAttribute(k) { if (k === 'src') this._src = ''; else super.removeAttribute(k); }
  load() {
    if (!this.paused) { this.paused = true; this.later('pause'); }
    if (this.currentTime !== 0) { this.currentTime = 0; this.later('timeupdate'); }   // the spec's reset to 0
    if (this._src) setTimeout(() => { if (!this._src) return; this.readyState = 1; this.duration = 3600; this.fire('loadedmetadata'); }, 0);
  }
  play() {
    if (!this._src) return Promise.reject(new Error('no source'));
    if (this.paused) { this.paused = false; this.later('play'); this.later('playing'); }
    return Promise.resolve();
  }
  pause() { if (!this.paused) { this.paused = true; this.later('timeupdate'); this.later('pause'); } }
}

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
globalThis.document = { body: new El('body'), visibilityState: 'visible', createElement: (t) => new El(t), addEventListener() {} };
globalThis.Audio = FakeAudio;
globalThis.HTMLMediaElement = FakeAudio;
globalThis.location = { href: 'https://home.example/' };
globalThis.addEventListener = () => {};
// The player's 1 s clock and 15 s sync timers must not keep the test process alive.
const setI = globalThis.setInterval;
globalThis.setInterval = (...a) => setI(...a).unref();
const setT = globalThis.setTimeout;
globalThis.setTimeout = (f, ms, ...a) => { const t = setT(f, ms, ...a); if (ms > 1000) t.unref(); return t; };

/* ------------------------------------------------- the API, ABS-shaped -- */
// Each edition: its files and chapters. Positions live in `progress` (what ABS holds).
const ED = {
  A: { dur: 600, url: '/a.mp3', chapters: [{ start: 0, end: 300, title: 'A one' }, { start: 300, end: 600, title: 'A two' }] },
  B: { dur: 700, url: '/b.mp3', chapters: [{ start: 0, end: 40, title: 'B one' }, { start: 40, end: 700, title: 'B two' }] },
  C: { dur: 650, url: '/c.mp3', chapters: [{ start: 0, end: 650, title: 'C one' }] },
};

function mockAbs({ log = [] } = {}) {
  const progress = { A: 120, B: 50, C: 0 };
  const open = new Map();                  // session id -> item (ABS's in-memory open sessions)
  let n = 0;
  const calls = [];
  const hooks = {};                        // path kind -> (body) => undefined | {status, body} | Promise
  const answer = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const api = async (path, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    const kind = path.endsWith('/play') ? 'play' : path.endsWith('/sync') ? 'sync' : path.endsWith('/close') ? 'close' : path;
    const id = kind === 'play' ? decodeURIComponent(path.split('/').at(-2)) : null;
    const entry = { kind, id, body, at: performance.now() };
    calls.push(entry); log.push(`api:${kind}${id ? ` ${id}` : ''}`);
    const h = hooks[kind] && await hooks[kind](entry);
    if (h === 'throw') throw new Error('Failed to fetch');
    if (h) return answer(h.status, h.body);
    if (kind === 'play') {
      for (const [sid] of open) open.delete(sid);               // ABS closes this device's open session
      const sid = `s${id}${++n}`;
      open.set(sid, id);
      const e = ED[id];
      return answer(200, { session_id: sid, position_sec: progress[id], duration_sec: e.dur,
        tracks: [{ index: 1, start_sec: 0, duration_sec: e.dur, url: e.url, mime: 'audio/mpeg' }], chapters: e.chapters });
    }
    const item = open.get(body.session_id);
    if (!item) return answer(404, { error: 'not_found', service: 'audiobookshelf', reason: 'Audiobookshelf no longer has this listening session open' });
    if (body.position_sec !== undefined) progress[item] = body.position_sec;
    if (kind === 'close') open.delete(body.session_id);
    return answer(200, { ok: true });
  };
  return { api, calls, progress, open, hooks, log };
}

const { normBook, editionBook } = await import('../web/assets/books-view.js');
const book = normBook({
  id: 'A', title: 'The Book', author: 'Someone', duration_sec: 600, cover: '/cover/a',
  editions: [
    { id: 'A', label: 'Narrator A', narrator: 'Narrator A', duration_sec: 600, progress: { position_sec: 120 } },
    { id: 'B', label: 'Narrator B', narrator: 'Narrator B', duration_sec: 700, progress: { position_sec: 50 } },
    { id: 'C', label: 'Narrator C', narrator: 'Narrator C', duration_sec: 650 },
  ],
});
const ed = (b, id) => editionBook(b, b.editions.find((e) => e.id === id));

// Capture what the player creates on <body>, to find its sheet.
const made = [];
const create = globalThis.document.createElement;
globalThis.document.createElement = (t) => { const e = create(t); made.push(e); return e; };
async function setup() {
  made.length = 0;
  const { createBooksPlayer } = await import('../web/assets/books-player.js');
  const abs = mockAbs();
  const p = createBooksPlayer({ api: abs.api });
  const sheet = made.find((e) => e.id === 'bk-player');
  const live = () => p._els.find((a) => a.src) ?? null;
  return { p, abs, sheet, live, msg: () => sheet.querySelector('[data-r="msg"]') };
}
const sounding = (p) => p._els.filter((a) => a.src && !a.paused);

/* ---------------------------------------------------------------- tests -- */

test('a switch silences A, saves and closes its session, THEN opens B at B\'s own position', async () => {
  const { p, abs, live } = await setup();
  await p.start(book); await settle();
  assert.equal(live().src, '/a.mp3');
  assert.equal(live().currentTime, 120, 'A resumes at its ABS position');
  live().currentTime = 200;                                    // listened on to 200 s
  let atClose = null;
  abs.hooks.close = () => { atClose = p._els.map((a) => ({ src: a.src, paused: a.paused })); };
  await p.start(ed(book, 'B')); await settle();
  assert.deepEqual(abs.calls.map((c) => `${c.kind}${c.id ? ` ${c.id}` : ''}`), ['play A', 'close', 'play B']);
  const close = abs.calls[1].body;
  assert.equal(close.session_id, 'sA1');
  assert.equal(close.position_sec, 200, 'the final position of A goes with the close');
  assert.ok(atClose.every((a) => !a.src && a.paused), 'A is silent and unloaded before its close is sent');
  assert.equal(abs.progress.A, 200);
  assert.equal(live().src, '/b.mp3');
  assert.equal(live().currentTime, 50, 'B starts at its own saved position, not A\'s');
  assert.equal(sounding(p).length, 1, 'one element sounding: no double audio');
  assert.deepEqual([...abs.open.keys()], ['sB2'], 'no session left open but B\'s');
  assert.equal(p.now().id, 'B');
});

test('switching back resumes A where it was left; B keeps its own place too', async () => {
  const { p, abs, live } = await setup();
  await p.start(book); await settle();
  live().currentTime = 200;
  await p.start(ed(book, 'B')); await settle();
  live().currentTime = 90;
  await p.start(ed(book, 'A')); await settle();
  assert.equal(live().src, '/a.mp3');
  assert.equal(live().currentTime, 200);
  assert.equal(abs.progress.B, 90);
  assert.deepEqual([...abs.open.values()], ['A']);
});

test('nothing from the old file lands on the new edition: the next save is B\'s session and position', async () => {
  const { p, abs, live } = await setup();
  await p.start(book); await settle();
  live().currentTime = 200;
  await p.start(ed(book, 'B')); await settle();
  // A late timeupdate/pause from whatever was playing before must not write A's place onto B.
  p.pause(); await settle();
  const syncs = abs.calls.filter((c) => c.kind === 'sync');
  assert.ok(syncs.length >= 1);
  for (const s of syncs) { assert.equal(s.body.session_id, 'sB2'); assert.equal(s.body.position_sec, 50); }
  assert.equal(abs.progress.A, 200, 'A keeps the position it was closed at');
});

test('a sync already on its way when the switch starts lands before the close, never after it', async () => {
  const { p, abs, live } = await setup();
  await p.start(book); await settle();
  live().currentTime = 150;
  let release;
  abs.hooks.sync = () => new Promise((r) => { release = r; });
  p.pause();                                   // queues a sync at 150 (held)
  await settle();
  live().currentTime = 150;
  const switching = p.start(ed(book, 'B'));
  await settle();
  assert.ok(!abs.calls.some((c) => c.kind === 'close'), 'close waits for the held sync');
  delete abs.hooks.sync; release();
  await switching; await settle();
  const order = abs.calls.map((c) => c.kind);
  assert.ok(order.indexOf('sync') < order.indexOf('close'));
  assert.ok(order.indexOf('close') < order.lastIndexOf('play'));
});

test('speed carries over; an end-of-chapter sleep timer means B\'s chapter, not A\'s chapter number', async () => {
  const { p, sheet, live } = await setup();
  await p.start(book); await settle();
  p.setSpeed(1.5);
  live().currentTime = 200;                    // A chapter 0
  p.setSleep('chapter');
  await p.start(ed(book, 'B')); await settle();   // B at 50 = B chapter 1
  live().fire('timeupdate'); await settle();
  assert.equal(live().paused, false, 'still playing: the timer did not fire on the chapter-number mismatch');
  assert.equal(live().playbackRate, 1.5);
  assert.equal(sheet.querySelector('[data-r="sleep"]').textContent, 'End of chapter');
  assert.equal(sheet.querySelector('[data-r="speed"]').textContent, '1.5×');
  assert.equal(sheet.querySelector('[data-r="chapter"]').textContent, 'B two');
});

test('the sheet is redrawn for B (chapters, length) and the chips show the saved progress of both', async () => {
  const { p, sheet, live } = await setup();
  await p.start(book); await settle();
  live().currentTime = 300;
  await p.start(ed(book, 'B')); await settle();
  const html = sheet.innerHTML;
  assert.match(html, /max="700"/, 'scrubber spans B\'s length');
  assert.match(html, /The Book/);
  const chip = (id) => new RegExp(`data-edition="${id}"[^>]*>(.*?)</button>`).exec(html)?.[1] ?? '';
  assert.match(chip('A'), /50%/, 'A chip: 300 of 600 s, just saved');
  assert.match(chip('B'), /7%/, 'B chip: 50 of 700 s');
  assert.match(new RegExp('data-edition="B"[^>]*').exec(html)[0], /class="bk-ed on"/);
});

test('rapid taps: only the last edition opens and no session is left open', async () => {
  const { p, abs, live } = await setup();
  await p.start(book); await settle();
  p.start(ed(book, 'B'));
  await p.start(ed(book, 'C')); await settle();
  assert.deepEqual(abs.calls.filter((c) => c.kind === 'play').map((c) => c.id), ['A', 'C']);
  assert.equal(live().src, '/c.mp3');
  assert.deepEqual([...abs.open.values()], ['C']);
  assert.equal(sounding(p).length, 1);
});

test('a second tap while the first edition is still opening: the first session is closed unused', async () => {
  const { p, abs, live } = await setup();
  await p.start(book); await settle();
  let release;
  abs.hooks.play = (c) => (c.id === 'B' ? new Promise((r) => { release = () => r(undefined); }) : undefined);
  const first = p.start(ed(book, 'B'));
  await settle();
  const second = p.start(ed(book, 'C'));
  await settle();
  abs.hooks.play = undefined;
  // B's play now answers (as the mock's normal path)
  release(); await first; await second; await settle();
  const closes = abs.calls.filter((c) => c.kind === 'close');
  assert.equal(closes.length, 2, 'A closed, then the superseded B session closed');
  assert.equal(closes[1].body.position_sec, undefined, 'the unused B session saves nothing');
  assert.match(closes[1].body.session_id, /^sB/);
  assert.equal(live().src, '/c.mp3');
  assert.deepEqual([...abs.open.values()], ['C']);
  assert.equal(abs.progress.B, 50, 'B\'s progress untouched');
});

test('a failed close does not block the switch, and the lost save is shown', async () => {
  const { p, abs, live, msg } = await setup();
  await p.start(book); await settle();
  abs.hooks.close = () => 'throw';
  await p.start(ed(book, 'B')); await settle();
  assert.equal(live().src, '/b.mp3');
  assert.equal(msg().hidden, false);
  assert.match(msg().innerHTML, /Narrator A position was not saved/);
  assert.match(msg().innerHTML, /Could not reach casa/);
});

test('an already-expired session: the close reopens A briefly and saves into that, then B opens', async () => {
  const { p, abs, live } = await setup();
  await p.start(book); await settle();
  live().currentTime = 222;
  abs.open.clear();                            // ABS restarted / expired the session
  await p.start(ed(book, 'B')); await settle();
  assert.deepEqual(abs.calls.map((c) => `${c.kind}${c.id ? ` ${c.id}` : ''}`), ['play A', 'close', 'play A', 'close', 'play B']);
  assert.equal(abs.progress.A, 222);
  assert.deepEqual([...abs.open.values()], ['B']);
  assert.equal(live().src, '/b.mp3');
});

test('an expired session while playing: the next save opens a fresh one instead of failing every tick', async () => {
  const { p, abs, live, msg } = await setup();
  await p.start(book); await settle();
  live().currentTime = 140;
  abs.open.clear();
  p.pause(); await settle();
  assert.equal(abs.progress.A, 140);
  assert.equal(msg().hidden, true, 'nothing to report: it was saved');
  p.play(); await settle(); live().currentTime = 160; p.pause(); await settle();
  const last = abs.calls.filter((c) => c.kind === 'sync').at(-1);
  assert.equal(last.body.session_id, 'sA2', 'later saves use the fresh session');
  assert.equal(abs.progress.A, 160);
});

test('a failed open of B: shown with Retry, nothing plays, A was saved, and the chips lead back to A', async () => {
  const { p, abs, sheet, live, msg } = await setup();
  await p.start(book); await settle();
  live().currentTime = 210;
  abs.hooks.play = (c) => (c.id === 'B' ? 'throw' : undefined);
  await p.start(ed(book, 'B')); await settle();
  assert.equal(sounding(p).length, 0);
  assert.equal(msg().hidden, false);
  assert.match(msg().innerHTML, /Could not reach casa/);
  assert.match(msg().innerHTML, /data-retry/);
  assert.equal(abs.progress.A, 210);
  assert.match(sheet.innerHTML, /data-edition="A"/);
  p.play(); await settle();                    // play while it failed = try again (still failing)
  assert.equal(abs.calls.filter((c) => c.kind === 'play' && c.id === 'B').length, 2);
  abs.hooks.play = undefined;
  await p.start(ed(book, 'A')); await settle();
  assert.equal(live().src, '/a.mp3');
  assert.equal(live().currentTime, 210);
  assert.equal(msg().hidden, true);
});

test('play/toggle while the new edition is still opening does nothing odd', async () => {
  const { p, abs, live, msg } = await setup();
  await p.start(book); await settle();
  let release;
  abs.hooks.play = (c) => (c.id === 'B' ? new Promise((r) => { release = () => r(undefined); }) : undefined);
  const sw = p.start(ed(book, 'B')); await settle();
  p.play(); p.pause(); p.seek(10); await settle();
  assert.equal(abs.calls.filter((c) => c.kind === 'play').length, 2, 'no extra open');
  abs.hooks.play = undefined; release(); await sw; await settle();
  assert.equal(live().src, '/b.mp3');
  assert.equal(msg().hidden, true);
});

/* ---------------------------------------------------- iOS shell engine -- */

test('native engine: pause A, close, then a NEW numbered load for B with B\'s metadata; late A events ignored', async () => {
  const log = [];
  const msgs = [];
  globalThis.window = { webkit: { messageHandlers: { casaAudio: { postMessage: (m) => { msgs.push(m); log.push(`native:${m.op}`); } } } } };
  made.length = 0;
  const { createBooksPlayer } = await import('../web/assets/books-player.js?native');
  const abs = mockAbs({ log });
  const p = createBooksPlayer({ api: abs.api });
  await p.start(book); await settle();
  const loadA = msgs.find((m) => m.op === 'load');
  assert.equal(loadA.at, 120);
  window.casaAudioEvent({ kind: 'state', load: loadA.load, at: 260, playing: true, listened: 5 });
  p.setSleep('15');
  log.length = 0; msgs.length = 0;
  await p.start(ed(book, 'B')); await settle();
  assert.deepEqual(log.slice(0, 3), ['native:pause', 'api:close', 'api:play B']);
  const loadB = msgs.find((m) => m.op === 'load');
  assert.ok(loadB.load > loadA.load);
  assert.equal(loadB.at, 50);
  assert.equal(loadB.duration, 700);
  assert.equal(loadB.title, 'The Book');
  assert.deepEqual(loadB.chapters.map((c) => c.title), ['B one', 'B two']);
  assert.equal(loadB.tracks[0].url, 'https://home.example/b.mp3');
  assert.ok(msgs.findIndex((m) => m.op === 'sleep' && m.seconds > 0) > msgs.indexOf(loadB), 'the sleep timer is re-sent after the load (load resets it)');
  assert.equal(abs.calls.find((c) => c.kind === 'close').body.position_sec, 260);
  // A late event from A's load must not move B.
  window.casaAudioEvent({ kind: 'state', load: loadA.load, at: 999, playing: true });
  assert.equal(p.now().sec, 50);
  window.casaAudioEvent({ kind: 'state', load: loadB.load, at: 55, playing: true });
  assert.equal(p.now().sec, 55);
  assert.deepEqual([...abs.open.values()], ['B']);
});

test('stop (used before Mark finished) saves and closes the session, and nothing saves after it', async () => {
  const { p, abs, live } = await setup();
  await p.start(book); await settle();
  live().currentTime = 560;
  assert.equal(await p.stop(), null); await settle();
  assert.deepEqual(abs.calls.map((c) => c.kind), ['play', 'close']);
  assert.equal(abs.progress.A, 560);
  assert.equal(abs.open.size, 0);
  assert.equal(p.now(), null);
});

test('stop reports a close that failed', async () => {
  const { p, abs } = await setup();
  await p.start(book); await settle();
  abs.hooks.close = () => 'throw';
  assert.match((await p.stop()).reason, /Could not reach casa/);
});
