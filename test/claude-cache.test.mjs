/*
 * Switching chats paints at once (Devon, 2026-12-03: "switching between chats
 * is laggy while the chat loads in"). The page keeps the chats it read
 * (web/assets/claude-cache.js) and opens on a small newest page.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ChatCache, CHATS_MAX, EARLIER_PAGE, OPEN_PAGE, earlierQuery, syncQuery } from '../web/assets/claude-cache.js';

const evs = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ seq: from + i, ts: 0, e: { k: 'text', text: `line ${from + i}` } }));

test('a chat read before comes back as it was left: events, seq, Earlier, session', () => {
  const c = new ChatCache();
  c.put('a', { events: evs(1, 5), lastSeq: 5, earlier: 0, session: { id: 'a', title: 'A' }, team: null, commands: [{ name: 'compact' }], online: true });
  const g = c.get('a');
  assert.deepEqual(g.events.map((x) => x.seq), [1, 2, 3, 4, 5]);
  assert.equal(g.lastSeq, 5);
  assert.equal(g.session.title, 'A');
  assert.deepEqual(g.commands, [{ name: 'compact' }]);
  assert.equal(g.online, true);
  assert.equal(c.get('b'), null, 'a chat never read: nothing');
});

test('pending approvals are never kept: a card only ever comes from the server\'s current list', () => {
  const c = new ChatCache();
  c.put('a', { events: evs(1, 2), lastSeq: 2, pending: [{ rid: 'r1' }] });
  assert.equal('pending' in c.get('a'), false);
});

test('what get() returns is a copy: the open chat appending does not edit what is kept', () => {
  const c = new ChatCache();
  c.put('a', { events: evs(1, 3), lastSeq: 3 });
  const g = c.get('a');
  g.events.push(...evs(4, 4));
  assert.equal(c.get('a').events.length, 3);
});

test('at most CHATS_MAX chats; the least recently opened goes first', () => {
  const c = new ChatCache(3);
  for (const id of ['a', 'b', 'c']) c.put(id, { events: evs(1, 1), lastSeq: 1 });
  c.get('a'); // opened again: now the newest
  c.put('d', { events: evs(1, 1), lastSeq: 1 });
  assert.equal(c.size, 3);
  assert.equal(c.get('b'), null, 'b was the oldest use');
  assert.ok(c.get('a') && c.get('c') && c.get('d'));
  assert.ok(CHATS_MAX >= 4);
});

test('a long-open chat keeps only its newest events; "Earlier" then starts where they do', () => {
  const c = new ChatCache(8, 100);
  c.put('a', { events: evs(1, 250), lastSeq: 250, earlier: 0 });
  const g = c.get('a');
  assert.equal(g.events.length, 100);
  assert.equal(g.events[0].seq, 151);
  assert.equal(g.earlier, 151, 'the trimmed part is offered as Earlier, never silently lost');
  assert.equal(g.lastSeq, 250);
});

test('drop: an archived or deleted chat is forgotten', () => {
  const c = new ChatCache();
  c.put('a', { events: evs(1, 1), lastSeq: 1 });
  c.drop('a');
  assert.equal(c.get('a'), null);
});

test('reads ask for a small page: newest OPEN_PAGE on open, EARLIER_PAGE back', () => {
  assert.equal(syncQuery(0), `?after=0&limit=${OPEN_PAGE}`);
  assert.equal(syncQuery(3123), `?after=3123&limit=${OPEN_PAGE}`);
  assert.equal(earlierQuery(2824), `?before=2824&limit=${EARLIER_PAGE}`);
  assert.ok(OPEN_PAGE <= 500, 'a chat switch must not be a multi-MB read again');
});

test('app.js: a chat opens from the cache or the overview row before its read, and streamed events repaint once a frame', () => {
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /const hit = CHATS\.get\(sub\);/);
  assert.match(app, /CL\.session = \(CL\.ov\?\.sessions \|\| \[\]\)\.find\(\(x\) => x\.id === sub\)/);
  assert.match(app, /sessions\/\$\{sid\}\$\{syncQuery\(CL\.lastSeq\)\}/);
  assert.match(app, /sessions\/\$\{sid\}\$\{earlierQuery\(CL\.earlier\)\}/);
  assert.match(app, /claudeAccept\(\[\{ seq: f\.seq, ts: f\.ts, e: f\.e \}\], true\)/);
  // Pending cards are cleared on open and only refilled by claudeSync_.
  assert.match(app, /CL\.gen\+\+; CL\.syncedSid = null; CL\.pending = \[\];/);
});
