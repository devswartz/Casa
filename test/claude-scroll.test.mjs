/*
 * An open Claude session: lands on the latest message and follows only while
 * the reader is at the bottom (web/assets/claude-scroll.js), and getting out
 * of it works the same from the back control, the browser and the swipe
 * (web/assets/claude-nav.js). Plain objects stand in for the page.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { AUTO_MS, Follow, NEAR_PX, atBottom } from '../web/assets/claude-scroll.js';
import { LIST, goBack, goTo, landOn, replaceWith } from '../web/assets/claude-nav.js';
import { sessionHeadHtml } from '../web/assets/claude-view.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A page: `height` of content, a `client`-tall window, scrolled to `top`. */
function page({ height = 5000, client = 800, top = 0 } = {}) {
  const pg = { height, client, top, t: 1000, pill: null, land: null };
  pg.f = new Follow({
    metrics: () => ({ top: pg.top, height: pg.height, client: pg.client }),
    scrollTo: (y) => { pg.top = Math.max(0, Math.min(y, pg.height - pg.client)); },
    landing: () => pg.land,
    pill: (show) => { pg.pill = show; },
    now: () => pg.t,
  });
  pg.user = (top) => { pg.t += AUTO_MS + 1; pg.top = top; pg.f.scrolled(); };
  return pg;
}

test('atBottom allows the near band and no more', () => {
  assert.ok(atBottom({ top: 4200, height: 5000, client: 800 }));
  assert.ok(atBottom({ top: 4200 - NEAR_PX, height: 5000, client: 800 }));
  assert.ok(!atBottom({ top: 4200 - NEAR_PX - 1, height: 5000, client: 800 }));
});

test('opening a session lands on the LATEST message, not the first', () => {
  const pg = page();
  pg.f.open();
  assert.equal(pg.top, 4200);
  assert.equal(pg.pill, false);
});

test('opening lands on an open approval card when it is taller than the screen', () => {
  const pg = page();
  pg.land = 3900;
  pg.f.open();
  assert.equal(pg.top, 3900, 'the top of the card, not past it');
  pg.land = 4800; // a short card at the very bottom: the bottom wins
  pg.f.open();
  assert.equal(pg.top, 4200);
});

test('THE BUG: an image that loads after the paint no longer strands the reader', () => {
  const pg = page();
  pg.f.open();
  pg.height += 600; // an <img> arrives; the old code then measured "not near the bottom" and stopped following
  pg.f.changed();
  assert.equal(pg.top, 4800, 're-pinned');
  // Our own scroll event arrives late; it must not unpin.
  pg.height += 300; pg.f.scrolled();
  assert.equal(pg.f.pinned, true);
  pg.f.changed();
  assert.equal(pg.top, 5100);
});

test('scrolled up to read: streaming does not yank, the pill appears, and tapping it goes down', () => {
  const pg = page();
  pg.f.open();
  pg.user(1500);
  assert.equal(pg.f.pinned, false);
  pg.height += 400; pg.f.changed();
  assert.equal(pg.top, 1500, 'not moved');
  assert.equal(pg.pill, true);
  pg.f.latest();
  assert.equal(pg.top, pg.height - pg.client);
  assert.equal(pg.pill, false);
  assert.equal(pg.f.pinned, true);
});

test('scrolling back down to the bottom by hand resumes following', () => {
  const pg = page();
  pg.f.open();
  pg.user(1000);
  pg.user(4200 - 40);
  assert.equal(pg.f.pinned, true);
  pg.height += 100; pg.f.changed();
  assert.equal(pg.top, 4300);
});

test('expanding a tool card keeps it where it is on screen; nothing jumps to the bottom', () => {
  const pg = page();
  pg.f.open();
  let cardY = 300; // viewport px of the summary the reader tapped
  pg.f.holdAt(() => cardY);
  pg.height += 900; // the card opens below its summary; the summary did not move
  pg.f.changed();
  assert.equal(pg.top, 4200, 'no scroll at all');
  assert.equal(pg.f.pinned, false, 'the reader is reading the card now, not the bottom');
  // Collapsing it when the browser shifted the summary by 120 px: compensated.
  pg.f.holdAt(() => cardY);
  cardY = 180; pg.height -= 900;
  pg.f.changed();
  assert.equal(pg.top, 4200 - 120);
});

test('a click that toggled nothing does not hold a later change hostage', () => {
  const pg = page();
  pg.f.open();
  pg.f.holdAt(() => 300);
  pg.t += 1500;
  pg.height += 200; pg.f.changed();
  assert.equal(pg.top, 4400, 'followed normally');
});

function fakeHistory() {
  const h = { stack: [{ state: null, url: '#home' }], i: 0, shown: [] };
  h.history = {
    get state() { return h.stack[h.i].state; },
    pushState(state, _t, url) { h.stack.splice(h.i + 1); h.stack.push({ state, url }); h.i++; },
    replaceState(state, _t, url) { h.stack[h.i] = { state, url }; },
    back() { h.i--; h.shown.push(h.stack[h.i].url.slice(1)); }, // the hashchange handler shows it
  };
  h.show = (r) => h.shown.push(r);
  return h;
}

test('list -> session -> back control: history.back(), so the swipe and the button are one step', () => {
  const h = fakeHistory();
  h.history.pushState(null, '', '#claude');
  goTo('claude/abc', h);
  assert.equal(h.stack[h.i].url, '#claude/abc');
  assert.equal(goBack(h), 'back');
  assert.equal(h.stack[h.i].url, '#claude');
  assert.equal(h.shown.at(-1), 'claude');
  assert.equal(h.stack.length, 3, 'the session entry is still FORWARD, not a new entry on top');
});

test('a deep link or push (no list behind it): back replaces with the list instead of leaving casa', () => {
  const h = fakeHistory();
  h.history.replaceState(null, '', '#claude/abc'); // opened straight from a notification
  assert.equal(goBack(h), 'replace');
  assert.equal(h.stack.length, 1);
  assert.equal(h.stack[h.i].url, `#${LIST}`);
  assert.equal(h.shown.at(-1), 'claude');
});

test('a reload keeps the entry state, so back still goes to the list', () => {
  const h = fakeHistory();
  h.history.pushState(null, '', '#claude');
  goTo('claude/abc', h);
  // reload: same stack, same state (browsers keep history.state across reloads)
  assert.equal(goBack(h), 'back');
  assert.equal(h.stack[h.i].url, '#claude');
});

test('new session -> its session: replaced, so back skips the empty form', () => {
  const h = fakeHistory();
  h.history.pushState(null, '', '#claude');
  goTo('claude/new', h);
  replaceWith('claude/xyz', h);
  assert.equal(goBack(h), 'back');
  assert.equal(h.stack[h.i].url, '#claude');
});

test('landing straight in a session (push / casa:// link, More was the page before): the list goes underneath', () => {
  // The iOS shell loads /claude/<id> as a new document on top of #apps; the
  // edge swipe is WKWebView history and must reach the list, not More.
  const h = fakeHistory();
  h.history.replaceState({}, '', '#apps');
  h.history.pushState(null, '', '#claude/abc'); // the new document's entry, no mark
  assert.equal(landOn('claude/abc', h), true);
  assert.deepEqual(h.stack.map((e) => e.url), ['#apps', '#claude', '#claude/abc']);
  assert.equal(h.history.state.clFrom, 'list');
  assert.equal(h.shown.length, 0, 'landOn never shows anything (start() does)');
  h.history.back(); // the swipe
  assert.equal(h.stack[h.i].url, '#claude', 'back from the chat is the Claude list');
  h.history.back();
  assert.equal(h.stack[h.i].url, '#apps', 'back from the list is where Devon was, as before');
});

test('landOn: a reload of a page entered from the list, the list itself, and other tabs are left alone', () => {
  const h = fakeHistory();
  h.history.pushState(null, '', '#claude');
  goTo('claude/abc', h);
  const before = JSON.stringify(h.stack);
  assert.equal(landOn('claude/abc', h), false, 'marked: already has the list behind it');
  assert.equal(JSON.stringify(h.stack), before);
  const g = fakeHistory();
  assert.equal(landOn('claude', g), false);
  assert.equal(landOn('apps', g), false);
  assert.equal(landOn('claudex/1', g), false);
  assert.equal(g.stack.length, 1);
});

test('start() puts the list under a Claude landing before showing it', () => {
  const app = readFileSync(join(root, 'web/assets/app.js'), 'utf8');
  assert.match(app, /if \(want && want\.split\('\/'\)\[0\] === 'claude'\) landOn\(want, CLNAV\);\n  if \(want && want !== 'home'\) show_\(want, false\);/);
});

test('the session header has a labelled back control', () => {
  const head = sessionHeadHtml({ id: 'x', runner: 'r', project: 'p', machine: 'M', account: 'a', title: 't', status: 'idle', mode: 'default' }, { runners: [] }, true);
  assert.match(head, /<button class="back" data-back type="button" aria-label="Back to sessions">.*<\/button>/);
});

test('app.js is wired to all of it', () => {
  const app = readFileSync(join(root, 'web/assets/app.js'), 'utf8');
  assert.match(app, /if \(t\.closest\('\[data-back\]'\)\) \{ goBack\(CLNAV\); return; \}/);
  assert.match(app, /if \(row\) \{ claudeGo\(`claude\/\$\{row\.dataset\.sid\}`\); return; \}/);
  assert.match(app, /CL\.follow = followDom\(/);
  assert.match(app, /CL\.follow\?\.open\(\)/);
  assert.match(app, /data-latest/);
  assert.doesNotMatch(app, /location\.hash = 'claude'/, 'the old push-a-new-entry back');
  assert.doesNotMatch(app, /nearBottom/, 'the measure-at-paint follow is gone');
  const css = readFileSync(join(root, 'web/assets/claude.css'), 'utf8');
  assert.match(css, /#cl-head \.chead\{position:sticky;top:0/, 'the back control stays reachable at the bottom of a long session');
});
