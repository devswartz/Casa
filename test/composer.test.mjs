/*
 * The Claude composer's draft store and the rules of a send (web/assets/composer.js).
 * The DOM half (patchComposer, the native bridge) is exercised in WebKit by
 * the Playwright repro described in the commit; this is the pure half plus a
 * source check that app.js is wired to it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DraftStore, draftKey, restoreText } from '../web/assets/composer.js';
import { composerHtml, composerModel } from '../web/assets/claude-view.js';

const mem = () => { const m = {}; return { m, getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = v; } }; };

test('a draft key per chat: session id, terminal session, new', () => {
  assert.equal(draftKey('claude/abc'), 'abc');
  assert.equal(draftKey('claude/new'), 'new');
  assert.equal(draftKey('claude/ext/r1/x9', { runner: 'r1', id: 'x9' }), 'ext:r1:x9');
  assert.equal(draftKey('claude'), null);
});

test('drafts are per session and their text survives a new store (a reload)', () => {
  const st = mem();
  const a = new DraftStore(st);
  a.get('s1').text = 'hello';
  a.save('s1');
  a.get('s2').text = 'other';
  a.save('s2');
  assert.equal(a.get('s1'), a.get('s1'), 'the same live object every time');
  const b = new DraftStore(st);
  assert.equal(b.get('s1').text, 'hello');
  assert.equal(b.get('s2').text, 'other');
  assert.equal(b.get('s3').text, '');
  b.get('s1').text = '  ';
  b.save('s1');
  assert.equal(new DraftStore(st).get('s1').text, '', 'an emptied draft is forgotten');
});

test('attachments are memory-only and make a reload unsafe', () => {
  const s = new DraftStore(mem());
  assert.equal(s.unsavedAttachments(), false);
  s.get('s1').images.push({ mime: 'image/jpeg', data: 'x' });
  assert.equal(s.unsavedAttachments(), true);
  s.save('s1');
  assert.doesNotMatch(JSON.stringify(s.saved), /image/);
});

test('old drafts age out; a broken or missing storage never throws', () => {
  let t = 0;
  const st = mem();
  const s = new DraftStore(st, () => t);
  s.get('old').text = 'x'; s.save('old');
  t = 31 * 24 * 3600e3;
  s.get('new').text = 'y'; s.save('new');
  assert.deepEqual(Object.keys(JSON.parse(st.m['casa.drafts.v1'])), ['new']);
  assert.equal(new DraftStore({ getItem: () => '{not json', setItem() { throw new Error('full'); } }).get('a').text, '');
  const n = new DraftStore(null); n.get('a').text = 'z'; n.save('a');
  assert.equal(n.get('a').text, 'z');
});

test('a failed send gives the text back without losing what was typed since', () => {
  assert.equal(restoreText('sent', ''), 'sent');
  assert.equal(restoreText('sent', 'typed after'), 'sent\ntyped after');
  assert.equal(restoreText('', 'typed after'), 'typed after');
});

test('the composer model: placeholder, blocked, stop, and the send button says it is sending', () => {
  assert.deepEqual(composerModel({ online: true, status: 'running', queue: true }), { busy: true, blocked: false, noAttach: false, placeholder: 'Queue a follow-up…' });
  assert.equal(composerModel({ online: false, status: 'idle', queue: true }).placeholder, 'Offline: queued until it is back…');
  assert.equal(composerModel({ online: false, status: 'idle', queue: true }).blocked, false, 'offline casa sessions still take a message');
  assert.equal(composerModel({ online: true, status: 'idle', lock: 'x' }).blocked, true);
  assert.match(composerHtml({ online: true, status: 'idle', sending: true }), /class="csend sending"[^>]*aria-busy="true"/);
  assert.doesNotMatch(composerHtml({ online: true, status: 'idle' }), /sending|aria-busy/);
});

test('app.js: patched, per-session, one send path for web and native', () => {
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  const paint = app.slice(app.indexOf('function claudePaintComposer_('), app.indexOf('function claudeWatchComposer('));
  assert.match(paint, /patchComposer\(c, composerHtml/);
  assert.doesNotMatch(paint, /c\.innerHTML = composerHtml/, 'the composer is never re-created by a repaint');
  assert.doesNotMatch(app, /CL\.draft = \{ text: ''/, 'no route empties the draft any more');
  assert.match(app, /AbortSignal\.timeout\(SEND_TIMEOUT_MS\)/, 'a hung send cannot leave Send dead');
  assert.match(app, /window\.casaComposer = \{[\s\S]*?claudeSend\(undefined, \{ text/, 'native sends go through claudeSend');
  assert.match(app, /messageHandlers\?\.casaComposer/, 'native mode only when the shell has the handler');
  assert.match(readFileSync(new URL('../web/assets/composer.js', import.meta.url), 'utf8'), /!ev\.isComposing/, 'Enter never sends mid-composition');
  assert.match(app, /enterSends\(ev\)/);
  assert.doesNotMatch(app, /matchMedia\('\(hover:hover\)'\)/, 'Enter-to-send no longer needs hover:hover');
});

test('shouldRestoreFocus: gives back only a focus the page took from a typist', async () => {
  const { shouldRestoreFocus: r } = await import('../web/assets/composer.js');
  assert.equal(r({ sinceUser: 5000, sinceTyped: 800 }), true, 'lost with nothing named while typing');
  assert.equal(r({ to: {}, sinceUser: 5000, sinceTyped: 800 }), false, 'focus went somewhere named (Tab, a click on a field)');
  assert.equal(r({ sinceUser: 40, sinceTyped: 800 }), false, 'a pointer or Tab just before: the reader moved it');
  assert.equal(r({ windowFocused: false, sinceUser: 5000, sinceTyped: 800 }), false, 'the window lost focus, not the box');
  assert.equal(r({ sinceUser: 5000, sinceTyped: 60_000 }), false, 'not typing any more');
  assert.equal(r({ sinceUser: 5000 }), false, 'never typed');
});

test('enterSends: desktop (even with touch/pen) sends, touch-only phones do not', async () => {
  const { enterSends, touchOnly } = await import('../web/assets/composer.js');
  const mm = (coarse, fine) => (q) => ({ matches: q.includes('any-pointer') ? fine : coarse });
  const enter = { key: 'Enter' };
  assert.equal(enterSends(enter, mm(false, true)), true, 'mouse desktop');
  assert.equal(enterSends(enter, mm(true, true)), true, 'Windows touchscreen laptop with a mouse/pen');
  assert.equal(enterSends(enter, mm(true, false), { userAgent: 'iPhone' }), false, 'phone/tablet: newline');
  assert.equal(touchOnly(undefined, null), false, 'no matchMedia: not touch-only');
  assert.equal(touchOnly(mm(true, false), { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120' }), false, 'Windows UA is never touch-only');
  assert.equal(touchOnly(mm(true, false), { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari' }), true);
  assert.equal(enterSends({ key: 'Enter', shiftKey: true }, mm(false, true)), false, 'Shift+Enter = newline');
  assert.equal(enterSends({ key: 'Enter', isComposing: true }, mm(false, true)), false, 'IME composing');
  assert.equal(enterSends({ key: 'a' }, mm(false, true)), false);
});
