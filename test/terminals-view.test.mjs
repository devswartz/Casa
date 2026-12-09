/*
 * The Terminals page (web/assets/terminals-view.js): grouping, chain folding,
 * what "Archive" touches, the html, and the swipe gesture.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SWIPE_COMMIT, archiveAllCopy, archiveItems, bucket, foldChains, rowHtml, terminalsHtml, terminalsModel, wireSwipe } from '../web/assets/terminals-view.js';
import { mergeSessions } from '../web/assets/claude-view.js';

const NOW = new Date('2026-12-01T15:00:00').getTime();
const H = 3_600_000;
const D = 24 * H;
let n = 0;
const ext = (o) => ({ kind: 'ext', id: `id${++n}`, runner: 'ct105', title: `t${n}`, cwd: '/p', state: 'resumable', headless: false, continued_from: null, last: NOW - H, ...o });

test('groups: live, today, scripts (headless), earlier by bucket; unknown headless is a chat', () => {
  const items = [
    ext({ title: 'live one', state: 'live', last: NOW - 1000 }),
    ext({ title: 'today chat', last: NOW - 2 * H }),
    ext({ title: 'probe', headless: true, last: NOW - 3 * H }),
    ext({ title: 'unknown', headless: null, last: NOW - 4 * H }),
    ext({ title: 'yday', last: NOW - 1 * D - 4 * H }),
    ext({ title: 'week', last: NOW - 4 * D }),
    ext({ title: 'old', last: NOW - 20 * D }),
    { kind: 'casa', id: 'c', runner: 'ct105', title: 'casa', last: NOW },
  ];
  const m = terminalsModel(items, { now: NOW });
  assert.deepEqual(m.live.map((r) => r.title), ['live one']);
  assert.deepEqual(m.today.map((r) => r.title), ['today chat', 'unknown']);
  assert.deepEqual(m.scripts.map((r) => r.title), ['probe']);
  assert.deepEqual([m.earlier.yesterday.length, m.earlier.week.length, m.earlier.older.length], [1, 1, 1]);
  assert.equal(m.total, 7, "casa's own sessions are not terminals");
  assert.equal(bucket(NOW - 1000, NOW), 'today');
});

test('a runner that predates the tags: no Scripts group, everything is still listed', () => {
  const m = terminalsModel([ext({ headless: null }), ext({ headless: null })], { now: NOW });
  assert.equal(m.scripts.length, 0);
  assert.equal(m.today.length, 2);
  assert.equal(m.anyHeadlessKnown, false);
});

test('machine segment filters every group', () => {
  const items = [ext({ runner: 'ct105' }), ext({ runner: 'workpc' }), ext({ runner: 'workpc', headless: true })];
  const m = terminalsModel(items, { machine: 'workpc', now: NOW });
  assert.deepEqual([m.today.length, m.scripts.length, m.total], [1, 1, 2]);
});

test('chains fold into the newest member; live anywhere keeps the chain live and unarchivable', () => {
  const a = ext({ id: 'a', last: NOW - 3 * H });
  const b = ext({ id: 'b', continued_from: 'a', last: NOW - 2 * H });
  const c = ext({ id: 'c', continued_from: 'b', last: NOW - H });
  const lone = ext({ id: 'z', last: NOW - 30 * 60_000 });
  const other = ext({ id: 'a', runner: 'workpc', last: NOW - 5 * H }); // same id on another machine is a different row
  const rows = foldChains([a, b, c, lone, other]);
  assert.equal(rows.length, 3);
  const head = rows.find((r) => r.id === 'c');
  assert.deepEqual(head.folded.map((r) => r.id), ['b', 'a']);
  assert.deepEqual(archiveItems([head]).map((i) => i.id), ['c', 'b', 'a'], 'archiving the head archives the chain');
  // A continued_from outside the set (older page, other machine) is just a row.
  assert.equal(foldChains([ext({ id: 'q', continued_from: 'gone' })]).length, 1);
  // A cycle must not hang or lose rows.
  assert.equal(foldChains([ext({ id: 'x', continued_from: 'y' }), ext({ id: 'y', continued_from: 'x' })]).flatMap((r) => [r, ...r.folded]).length, 2);
  const liveOld = foldChains([ext({ id: 'a', state: 'live', last: NOW - 3 * H }), ext({ id: 'b', continued_from: 'a', last: NOW - H })])[0];
  assert.equal(liveOld.state, 'live');
  assert.deepEqual(archiveItems([liveOld]), [], 'a chain with a live member is not archived at all, not half of it');
  assert.equal(archiveItems([ext({ state: 'live' })]).length, 0);
});

test('archiveAllCopy names the count, the machine and the chain rule', () => {
  const rows = foldChains([ext({ id: 'a' }), ext({ id: 'b', continued_from: 'a' }), ext({ id: 'c' })]);
  const c = archiveAllCopy('scripts and probes', rows, 'Work PC');
  assert.equal(c.title, 'Archive 3 scripts and probes?');
  assert.match(c.body, /Work PC/);
  assert.match(c.body, /earlier runs/);
  assert.match(c.body, /Nothing is deleted/);
});

test('html: groups, counts, Archive all on Today/Scripts/Earlier but never Live; escaping; previews expand', () => {
  const items = [
    ext({ title: '<b>x</b>', state: 'live', last: NOW - 1000 }),
    ...Array.from({ length: 8 }, (_, i) => ext({ title: `today ${i}`, last: NOW - (i + 1) * 60_000 })),
    ...Array.from({ length: 5 }, (_, i) => ext({ title: `probe ${i}`, headless: true, last: NOW - 2 * H - i })),
    ext({ title: 'old', last: NOW - 20 * D }),
  ];
  const m = terminalsModel(items, { now: NOW });
  const html = terminalsHtml(m, { now: NOW, machines: [{ id: 'ct105', name: 'HomeLab' }, { id: 'workpc', name: 'Work PC' }], machineName: () => 'HomeLab', ago: () => '5m ago' });
  for (const t of ['Live now', 'Today', 'Scripts &amp; probes', 'Earlier']) assert.ok(html.includes(`<b>${t}</b>`), t);
  assert.ok(!html.includes('<b>x</b>'), 'titles are escaped');
  assert.equal((html.match(/data-term-all=/g) || []).length, 3);
  assert.ok(!/Live now<\/b><span>1<\/span><button/.test(html), 'no Archive all on Live');
  assert.match(html, /3 more today/);
  assert.match(html, /3 more · started by claude -p/);
  assert.match(html, /Older 1/);
  assert.equal((html.match(/data-swipe=/g) || []).length, 5 + 2 + 0, 'live rows carry no swipe; collapsed groups draw only their preview');
  assert.match(html, /aria-pressed="true"[^>]*>Both/);
  const open = terminalsHtml(m, { open: new Set(['today', 'scripts', 'e:older']), now: NOW, machineName: () => 'x', ago: () => '' });
  assert.equal((open.match(/data-swipe=/g) || []).length, 8 + 5 + 1);
  assert.match(open, /Show fewer/);
  // One machine: no segment (nothing to choose).
  assert.ok(!terminalsHtml(m, { machines: [{ id: 'ct105', name: 'HomeLab' }], now: NOW }).includes('data-term-machine'));
});

test('html: empty, loading and error are each said, not left blank', () => {
  const m = terminalsModel([], { now: NOW });
  assert.match(terminalsHtml(m, { now: NOW }), /No terminal sessions/);
  assert.match(terminalsHtml(m, { now: NOW, loading: true }), /Loading/);
  assert.match(terminalsHtml(m, { now: NOW, error: 'runner offline' }), /Could not list terminal sessions: runner offline/);
  assert.ok(!/No terminal sessions/.test(terminalsHtml(m, { now: NOW, error: 'x' })), 'an error is not "nothing here"');
});

test('rows: a folded chain shows +N earlier; a row is a real button that opens the session', () => {
  const [head] = foldChains([ext({ id: 'a', last: NOW - 2 * H }), ext({ id: 'b', continued_from: 'a' })]);
  const html = rowHtml(head, { now: NOW, machineName: () => 'Work PC', ago: () => '1h ago' });
  assert.match(html, /\+1 earlier/);
  assert.match(html, /data-ext-open="ct105\/b"/);
  assert.match(html, /Work PC · 1h ago/);
});

test('mergeSessions carries the runner tags through to the rows', () => {
  const ov = { runners: [{ id: 'ct105', online: true, projects: [] }], sessions: [] };
  const items = mergeSessions(ov, { ct105: { sessions: [{ id: 'x', title: 't', cwd: '/p', last: NOW, headless: true, continued_from: 'w' }, { id: 'y', title: 'u', last: NOW }] } }, NOW);
  assert.deepEqual(items.map((i) => [i.id, i.headless, i.continued_from]).sort(), [['x', true, 'w'], ['y', null, null]]);
});

// ------------------------------------------------------------------ swipe ---
function fakeRoot() {
  const l = {};
  const row = { dataset: { swipe: 'ct105/s1' }, style: {}, classList: { s: new Set(), add(c) { this.s.add(c); }, remove(...c) { c.forEach((x) => this.s.delete(x)); }, contains(c) { return this.s.has(c); }, toggle(c, on) { on ? this.s.add(c) : this.s.delete(c); } },
    addEventListener(t, f) { (this.l ||= []).push([t, f]); }, removeEventListener() {}, setPointerCapture() {} };
  const target = (isX) => ({ closest: (sel) => (sel === '[data-swipe]' ? row : isX && sel === '[data-term-archive]' ? {} : null) });
  const root = { addEventListener: (t, f) => { l[t] = f; }, removeEventListener() {} };
  const fire = (type, x, y, over = {}) => l[type]({ type, clientX: x, clientY: y, pointerId: 1, pointerType: 'touch', target: target(false), ...over });
  return { row, root, fire, l };
}

test('swipe: a long left drag archives once; a short one springs back; vertical is scrolling; the × is not a swipe', () => {
  const got = [];
  let f = fakeRoot();
  wireSwipe(f.root, (k) => got.push(k));
  f.fire('pointerdown', 300, 100); f.fire('pointermove', 300 - SWIPE_COMMIT - 20, 104); f.fire('pointerup', 300 - SWIPE_COMMIT - 20, 104);
  assert.deepEqual(got, ['ct105/s1']);
  assert.ok(f.row.classList.contains('gone'));
  // The click after a drag is swallowed.
  assert.equal(f.row.l.filter(([t]) => t === 'click').length, 1);

  f = fakeRoot(); got.length = 0; wireSwipe(f.root, (k) => got.push(k));
  f.fire('pointerdown', 300, 100); f.fire('pointermove', 260, 102); f.fire('pointerup', 260, 102);
  assert.deepEqual(got, []);
  assert.equal(f.row.style.transform, '', 'sprang back');

  f = fakeRoot(); got.length = 0; wireSwipe(f.root, (k) => got.push(k));
  f.fire('pointerdown', 300, 100); f.fire('pointermove', 200, 260); f.fire('pointerup', 120, 300);
  assert.deepEqual(got, [], 'mostly vertical: never a swipe');

  f = fakeRoot(); got.length = 0; wireSwipe(f.root, (k) => got.push(k));
  f.fire('pointerdown', 300, 100); f.fire('pointermove', 450, 100); f.fire('pointerup', 450, 100);
  assert.deepEqual(got, [], 'rightwards: nothing');

  f = fakeRoot(); got.length = 0; wireSwipe(f.root, (k) => got.push(k));
  f.fire('pointerdown', 300, 100); f.fire('pointermove', 100, 100); f.fire('pointercancel', 100, 100);
  assert.deepEqual(got, [], 'a cancelled gesture is not a commit');

  f = fakeRoot(); got.length = 0; wireSwipe(f.root, (k) => got.push(k));
  f.fire('pointerdown', 300, 100, { target: { closest: (s) => (s === '[data-swipe]' ? f.row : s === '[data-term-archive]' ? {} : null) } });
  f.fire('pointermove', 100, 100); f.fire('pointerup', 100, 100);
  assert.deepEqual(got, []);
});

test('a live head with stopped earlier runs: nothing in that chain is archived', () => {
  const [row] = foldChains([ext({ id: 'a', last: NOW - 3 * H }), ext({ id: 'b', continued_from: 'a', state: 'live', last: NOW - 1000 })]);
  assert.deepEqual(archiveItems([row]), []);
});

test('idle in terminal: its own group, watch-only, real age instead of "now", not archivable', () => {
  const m = terminalsModel([
    ext({ id: 'l', state: 'live', last: NOW - 30_000 }),
    ext({ id: 'i', state: 'idle', last: NOW - 5 * 86_400_000 }),
    ext({ id: 'r', state: 'resumable', last: NOW - H }),
  ], { now: NOW });
  assert.deepEqual([m.live.length, m.idle.length, m.total], [1, 1, 3]);
  assert.equal(archiveItems(m.idle).length, 0);
  const html = terminalsHtml(m, { now: NOW, ago: () => 'x' });
  assert.match(html, /Idle in terminal/);
  assert.match(html, /5d ago/); assert.match(html, /just now/); assert.doesNotMatch(html, />now</);
  assert.doesNotMatch(html, /data-term-archive="ct105\/i"/);
});
