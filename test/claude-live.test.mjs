/*
 * The Claude page's socket must notice a link that is open but dead (a phone
 * that slept or changed network leaves it half-open: the browser cannot see
 * casa's protocol pings), reconnect, and resync. Driven with a fake WebSocket
 * and a fake clock; the real browser run is tools/chat-stale/repro.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONNECT_MS, PING_MS, PONG_WAIT_MS, RETRY_MS, connLine, liveSocket } from '../web/assets/claude-live.js';

function rig({ visible = true } = {}) {
  let t = 0; let id = 0;
  const pending = new Map();
  const timers = {
    setTimeout: (fn, ms) => { const k = ++id; pending.set(k, { at: t + ms, fn }); return k; },
    clearTimeout: (k) => pending.delete(k),
    setInterval: (fn, ms) => { const k = ++id; const run = () => { pending.set(k, { at: t + ms, fn: () => { run(); fn(); } }); }; run(); return k; },
    clearInterval: (k) => pending.delete(k),
  };
  const advance = (ms) => {
    const end = t + ms;
    for (;;) {
      const due = [...pending.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      pending.delete(due[0]); t = due[1].at; due[1].fn();
    }
    t = end;
  };
  const sockets = [];
  class FakeWS {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(s) { if (this.readyState !== 1) throw new Error('not open'); this.sent.push(JSON.parse(s)); }
    close() { this.readyState = 3; this.closed = true; }
    // test side
    accept() { this.readyState = 1; this.onopen?.(); }
    frame(f) { this.onmessage?.({ data: JSON.stringify(f) }); }
    pongs() { for (const p of this.sent.filter((x) => x.type === 'ping' && !x.answered)) { p.answered = true; this.frame({ type: 'pong', id: p.id }); } }
  }
  const got = []; const states = []; let opens = 0;
  const v = { visible };
  const live = liveSocket({ url: () => 'ws://x/api/v1/claude/stream', onFrame: (f) => got.push(f), onOpen: () => opens++, onState: (s) => states.push(s), visible: () => v.visible, WS: FakeWS, now: () => t, timers });
  return { live, sockets, got, states, advance, opens: () => opens, v, now: () => t };
}

test('a socket that stays OPEN but goes silent is detected within one ping + wait, dropped, reopened, and onOpen resyncs', () => {
  const r = rig();
  r.live.open();
  r.sockets[0].accept();
  assert.equal(r.opens(), 1);
  r.sockets[0].frame({ type: 'overview' });
  assert.equal(r.got.length, 1);
  // Healthy: every ping answered, nothing dropped.
  for (let i = 0; i < 3; i++) { r.advance(PING_MS); r.sockets[0].pongs(); }
  assert.equal(r.sockets.length, 1);
  assert.equal(r.got.length, 1, 'pongs are not frames for the page');
  // Dead: the server stops answering but the socket never closes.
  r.advance(PING_MS);
  assert.equal(r.sockets[0].sent.at(-1).type, 'ping');
  r.advance(PONG_WAIT_MS);
  assert.equal(r.sockets[0].closed, true, 'the half-open socket is dropped');
  assert.equal(r.live.state, 'down');
  r.advance(RETRY_MS);
  assert.equal(r.sockets.length, 2, 'and a new one opened');
  r.sockets[1].accept();
  assert.equal(r.opens(), 2, 'the page resyncs on every (re)open');
  assert.deepEqual(r.states, ['connecting', 'open', 'down', 'connecting', 'open']);
});

test('any frame counts as an answer; a late event from the dropped socket is ignored', () => {
  const r = rig();
  r.live.open(); r.sockets[0].accept();
  r.live.probe();
  r.sockets[0].frame({ type: 'ev', seq: 1 });
  r.advance(PONG_WAIT_MS + 1);
  assert.equal(r.sockets.length, 1, 'an ev proved the link');
  r.live.probe(); r.advance(PONG_WAIT_MS);
  assert.equal(r.sockets[0].closed, true);
  r.sockets[0].onmessage?.({ data: '{"type":"ev","seq":2}' }); // detached: no handler left
  assert.equal(r.got.filter((f) => f.seq === 2).length, 0);
});

test('coming back to the page probes at once (no waiting for the next 20 s tick)', () => {
  const r = rig({ visible: false });
  r.live.open(); r.sockets[0].accept();
  r.advance(PING_MS * 5);
  assert.equal(r.sockets[0].sent.length, 0, 'no pings while hidden');
  r.v.visible = true;
  r.live.probe(); // what app.js does on visibilitychange / pageshow / focus / online
  r.advance(PONG_WAIT_MS);
  assert.equal(r.sockets[0].closed, true);
  r.advance(RETRY_MS);
  r.sockets[1].accept();
  assert.equal(r.opens(), 2);
});

test('a connect that hangs is given up and retried; a closed socket is retried', () => {
  const r = rig();
  r.live.open();
  r.advance(CONNECT_MS);
  assert.equal(r.sockets[0].closed, true);
  r.advance(RETRY_MS);
  assert.equal(r.sockets.length, 2);
  r.sockets[1].accept();
  r.sockets[1].readyState = 3; r.sockets[1].onclose();
  r.advance(RETRY_MS);
  assert.equal(r.sockets.length, 3);
  // probe() with no socket opens one, and one in flight is not doubled.
  r.live.probe(); r.live.open();
  assert.equal(r.sockets.length, 3);
});

test('send only on an open socket', () => {
  const r = rig();
  r.live.open();
  assert.equal(r.live.send({ type: 'focus' }), false);
  r.sockets[0].accept();
  assert.equal(r.live.send({ type: 'focus', sid: 's1' }), true);
  assert.equal(r.sockets[0].sent[0].sid, 's1');
});

test('the head line: nothing while live; "Reconnecting…" and since when otherwise', () => {
  assert.equal(connLine('open', 1), '');
  assert.equal(connLine('idle', 0), '');
  assert.equal(connLine('connecting', 0, 1000), 'Reconnecting…');
  assert.equal(connLine('down', 1000, 3000), 'Reconnecting… updated just now');
  assert.equal(connLine('down', 0 + 1, 42_000), 'Reconnecting… updated 42 s ago');
  assert.equal(connLine('down', 1, 5 * 60_000), 'Reconnecting… updated 5 min ago');
});
