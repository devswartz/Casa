/*
 * iMessage through BlueBubbles (src/imessage*.ts, web/assets/imessage-view.js;
 * docs/imessage.md), against the mock server in test/imessage-mock.mjs.
 *
 * Asserted: config + password scrubbing; normalising chats/messages/tapbacks/
 * group events; the push rule; every banner state (not configured, Mac
 * unreachable, password refused, Private API off, helper down, ok, live link
 * reconnecting); admin-only routes (404 otherwise); chats, threads, paging,
 * contacts, send (private-api vs AppleScript), reply/react/edit/unsend gated on
 * the Private API; attachment proxy (safe types, nosniff, cache, Range, no
 * password leak); live events -> page frames and pushes (muted, viewing, hide
 * text); reconnect catch-up; the page's socket; the view's pure helpers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import Fastify from 'fastify';
import WebSocket from 'ws';
import { startMockBB, PNG } from './imessage-mock.mjs';

const { readBBConfig, scrub, backoffMs, BBClient } = await import('../dist/imessage-bb.js');
const { IMessage, normMessage, normChat, reactionOf, targetOf, normAddress, pushDecision, clipText, CATCHUP_PUSH_MAX_AGE_MS } = await import('../dist/imessage.js');
const { registerIMessageRoutes, imessageSocket, parseRange, safeType } = await import('../dist/imessage-routes.js');
const V = await import('../web/assets/imessage-view.js');

const waitFor = async (fn, ms = 4000, what = 'condition') => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error(`timed out waiting for ${what}`);
};

function fakePush() {
  const sent = [];
  return { sent, sendToUser: async (user, payload) => { sent.push({ user, payload }); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } };
}

async function rig(o = {}) {
  const mock = o.mock ?? await startMockBB(o.mockOpts);
  const data = mkdtempSync(join(tmpdir(), 'imsg-'));
  const push = fakePush();
  const logs = [];
  let cfg = o.cfg === undefined ? { url: mock.url, password: mock.password } : o.cfg;
  const im = new IMessage({ dataDir: data, config: () => cfg, push, pushTo: 'devon', log: (m) => logs.push(m), probeMs: 3_600_000, socket: { backoff: () => 50 }, now: o.now });
  if (o.phonePush !== false) { im.setSettings({ push: true }); }   // phone push is OFF by default; the push-path tests opt in
  const app = Fastify();
  const who = { admin: true };
  app.addHook('preHandler', async (req) => { req.principal = { user: who.admin ? 'devon' : 'vida', role: who.admin ? 'admin' : 'member' }; });
  const audits = [];
  registerIMessageRoutes(app, { im, audit: { log: (e) => audits.push(e) }, canView: () => who.admin, dataDir: data, cache: { capBytes: 6000, maxFileBytes: 5000 } });
  await app.ready();
  const req = async (method, url, payload, headers) => {
    const r = await app.inject({ method, url, payload, headers });
    return { status: r.statusCode, headers: r.headers, json: () => JSON.parse(r.body), body: r.rawPayload };
  };
  const done = async () => { im.stop(); await app.close(); await mock.close(); };
  return { mock, im, app, req, push, logs, audits, who, data, setCfg: (c) => { cfg = c; }, done };
}

/* ------------------------------------------------------------------ units */

test('config: env, _FILE, secrets json; scrub hides the password raw and encoded', () => {
  const files = { '/pw': 'p@ss word\n', '/secrets/bluebubbles.json': JSON.stringify({ url: 'http://mac:1234/', password: 'fromfile' }) };
  const rf = (p) => files[p] ?? null;
  assert.deepEqual(readBBConfig({ CASA_BB_URL: 'http://a:1/', CASA_BB_PASSWORD: 'x' }, rf), { url: 'http://a:1', password: 'x' });
  assert.deepEqual(readBBConfig({ CASA_BB_URL: 'http://a:1', CASA_BB_PASSWORD_FILE: '/pw' }, rf), { url: 'http://a:1', password: 'p@ss word' });
  assert.deepEqual(readBBConfig({}, rf), { url: 'http://mac:1234', password: 'fromfile' });
  assert.equal(readBBConfig({}, () => null), null);
  assert.equal(readBBConfig({}, () => '{bad json'), null);
  assert.equal(scrub('http://x/?password=p%40ss%20word and p@ss word', 'p@ss word'), 'http://x/?password=*** and ***');
  const b = new BBClient({ url: 'http://m', password: 'pw' });
  assert.match(b.url('chat/x', { limit: 5 }), /\/api\/v1\/chat\/x\?limit=5&password=pw$/);
  assert.ok(backoffMs(0, () => 0.5) === 1000 && backoffMs(3, () => 0.5) === 8000 && backoffMs(20, () => 0.5) === 60000);
});

test('normalise: tapbacks (numbers and strings), targets, addresses, group events, links, attachments', () => {
  assert.deepEqual(reactionOf(2000), { type: 'love', remove: false });
  assert.deepEqual(reactionOf(3003), { type: 'laugh', remove: true });
  assert.deepEqual(reactionOf('-question'), { type: 'question', remove: true });
  assert.equal(reactionOf('nope'), null);
  assert.deepEqual(targetOf('p:2/ABC'), { guid: 'ABC', part: 2 });
  assert.deepEqual(targetOf('bp:ABC'), { guid: 'ABC', part: 0 });
  assert.equal(normAddress('+1 (555) 010-0001'), normAddress('5550100001'));
  assert.equal(normAddress('Bob@Example.com'), 'bob@example.com');
  const names = (a) => ({ '5550100001': 'Alice' })[normAddress(a)] ?? null;
  const r = normMessage({ guid: 'r1', text: 'Loved “hi”', isFromMe: false, handle: { address: '+15550100001', service: 'iMessage' }, dateCreated: 5, associatedMessageGuid: 'p:0/M1', associatedMessageType: 2000 }, names, 'c');
  assert.equal(r.kind, 'reaction');
  assert.deepEqual(r.reaction, { target: 'M1', part: 0, type: 'love', emoji: null, remove: false });
  assert.equal(r.sender.name, 'Alice');
  const ev = normMessage({ guid: 'e', itemType: 2, groupTitle: 'Fam', isFromMe: true, dateCreated: 1 }, names, 'c');
  assert.equal(ev.kind, 'event');
  assert.equal(ev.text, 'You named the conversation “Fam”');
  const l = normMessage({ guid: 'l', text: 'look https://example.com/a?b=1 ok￼', dateCreated: 1, dateRetracted: 9, dateEdited: 8,
    attachments: [{ guid: 'a', mimeType: 'image/jpeg', transferName: 'x.jpg', totalBytes: 3 }, { guid: 'p', transferName: 'x.pluginPayloadAttachment' }] }, names, 'SMS;-;+1');
  assert.equal(l.link, 'https://example.com/a?b=1');
  assert.equal(l.text, 'look https://example.com/a?b=1 ok');
  assert.equal(l.unsent, true);
  assert.equal(l.edited_at, 8);
  assert.equal(l.attachments.length, 1);
  assert.equal(l.service, 'SMS');
  const c = normChat({ guid: 'iMessage;+;chat1', style: 43, displayName: '', participants: [{ address: '+15550100001' }, { address: 'x@y.z' }] }, names, { unread: true, pinned: false, muted: false });
  assert.equal(c.is_group, true);
  assert.equal(c.name, 'Alice, x@y.z');
});

test('push rule: own, muted, viewing, too old are quiet; group title; hide text; attachments and tapbacks in words', () => {
  const base = { kind: 'message', text: 'hi there', from_me: false, sender: { address: '+1', name: 'Alice' }, attachments: [], reaction: null };
  const p = (m, o = {}) => pushDecision({ message: { ...base, ...m }, chat: { name: 'Family', is_group: true }, muted: false, viewing: false, hideText: false, enabled: true, ageMs: 0, ...o });
  assert.deepEqual(p({}), { push: true, title: 'Alice · Family', body: 'hi there' });
  assert.equal(p({ from_me: true }).push, false);
  assert.equal(p({}, { muted: true }).why, 'chat muted');
  assert.equal(p({}, { viewing: true }).why, 'Messages open in casa');
  assert.equal(p({}, { enabled: false }).push, false);
  assert.equal(p({}, { ageMs: CATCHUP_PUSH_MAX_AGE_MS + 1 }).push, false);
  assert.equal(p({}, { hideText: true }).body, 'New message');
  assert.equal(p({ text: '', attachments: [{ mime: 'image/heic', sticker: false }] }).body, 'Photo');
  assert.equal(p({ kind: 'reaction', text: '', reaction: { type: 'love', remove: false, emoji: null } }).body, 'Reacted ♥');
  assert.equal(pushDecision({ message: { ...base }, chat: { name: 'Alice', is_group: false }, muted: false, viewing: false, hideText: false, enabled: true, ageMs: 0 }).title, 'Alice');
});

test('attachments: safe types and Range parsing', () => {
  assert.deepEqual(safeType('image/png'), { type: 'image/png', inline: true });
  assert.deepEqual(safeType('text/html'), { type: 'application/octet-stream', inline: false });
  assert.deepEqual(safeType('image/svg+xml'), { type: 'application/octet-stream', inline: false });
  assert.deepEqual(parseRange('bytes=0-9', 100), [0, 9]);
  assert.deepEqual(parseRange('bytes=90-', 100), [90, 99]);
  assert.deepEqual(parseRange('bytes=-10', 100), [90, 99]);
  assert.equal(parseRange('bytes=200-', 100), 'bad');
  assert.equal(parseRange(undefined, 100), null);
});

/* ---------------------------------------------------------- banner states */

test('status: not configured, then ok with the live link, never the password in a reply', async () => {
  const r = await rig({ cfg: null });
  try {
    let s = (await r.req('GET', '/api/v1/imessage/status')).json().status;
    assert.equal(s.state, 'connecting');
    s = (await r.req('POST', '/api/v1/imessage/status/check')).json().status;
    assert.equal(s.state, 'not_configured');
    assert.match(s.reason, /not configured/);
    const chats = await r.req('GET', '/api/v1/imessage/chats');
    assert.equal(chats.status, 503, 'not configured is an error, never an empty list');
    assert.equal(chats.json().error, 'not_configured');
    r.setCfg({ url: r.mock.url, password: r.mock.password });
    s = (await r.req('POST', '/api/v1/imessage/status/check')).json().status;
    assert.equal(s.state, 'ok');
    assert.equal(s.private_api, true);
    assert.equal(s.server_version, '1.9.9');
    await waitFor(() => r.im.getStatus().live, 4000, 'socket');
    const body = (await r.req('GET', '/api/v1/imessage/status')).body.toString();
    assert.ok(!body.includes(r.mock.password));
  } finally { await r.done(); }
});

test('status: password refused, Private API off, helper down, Mac unreachable, live link reconnecting', async () => {
  const r = await rig();
  try {
    r.setCfg({ url: r.mock.url, password: 'wrong' });
    let s = await r.im.probe();
    assert.equal(s.state, 'auth_failed');
    assert.ok(!JSON.stringify(s).includes('wrong'));
    r.setCfg({ url: r.mock.url, password: r.mock.password });
    r.mock.state.privateApi = false;
    s = await r.im.probe();
    assert.equal(s.state, 'private_api_off');
    assert.match(s.reason, /Private API is off/);
    r.mock.state.privateApi = true; r.mock.state.helper = false;
    assert.equal((await r.im.probe()).state, 'helper_down');
    r.mock.state.helper = true;
    assert.equal((await r.im.probe()).state, 'ok');
    await waitFor(() => r.im.getStatus().live, 4000, 'socket');
    r.mock.state.refuseSocket = true;
    r.mock.dropSockets();
    await waitFor(() => !r.im.getStatus().live, 2000, 'socket down');
    s = r.im.getStatus();
    assert.equal(s.state, 'ok');
    assert.match(s.reason, /reconnecting/);
    r.mock.state.refuseSocket = false;
    await waitFor(() => r.im.getStatus().live, 4000, 'socket back');
    // The Mac goes away entirely: unreachable, and calls fail with the reason.
    const dead = http.createServer(); await new Promise((ok) => dead.listen(0, '127.0.0.1', ok));
    const port = dead.address().port; await new Promise((ok) => dead.close(ok));
    r.setCfg({ url: `http://127.0.0.1:${port}`, password: 'pw-unreach' });
    s = await r.im.probe();
    assert.equal(s.state, 'unreachable');
    assert.match(s.reason, /Mac is unreachable/);
    const c = await r.req('GET', '/api/v1/imessage/chats?fresh=1');
    assert.equal(c.status, 502);
    assert.equal(c.json().status.state, 'unreachable');
    assert.ok(!r.logs.join('\n').includes('pw-unreach') && !r.logs.join('\n').includes(r.mock.password), 'no password in logs');
  } finally { await r.done(); }
});

/* ------------------------------------------------------------------ routes */

test('routes are Devon-only: 404 for anyone else', async () => {
  const r = await rig();
  try {
    r.who.admin = false;
    for (const [m, u] of [['GET', '/api/v1/imessage/status'], ['GET', '/api/v1/imessage/chats'], ['GET', '/api/v1/imessage/attachments/att-png'], ['POST', '/api/v1/imessage/chats/x/send']]) {
      assert.equal((await r.req(m, u, m === 'POST' ? {} : undefined)).status, 404, `${m} ${u}`);
    }
  } finally { await r.done(); }
});

test('chats and threads: names from contacts, unread, pin/mute, paging back, search', async () => {
  const r = await rig();
  try {
    await r.im.probe();
    const { chats } = (await r.req('GET', '/api/v1/imessage/chats')).json();
    assert.equal(chats.length, 3);
    const fam = chats.find((c) => c.guid === 'iMessage;+;chat123');
    assert.equal(fam.name, 'Family');
    assert.equal(fam.is_group, true);
    assert.deepEqual(fam.participants.map((p) => p.name), ['Alice Example', 'Bob Builder']);
    const dm = chats.find((c) => c.guid === 'iMessage;-;+15550100001');
    assert.equal(dm.name, 'Alice Example');
    assert.equal(chats.find((c) => c.guid.startsWith('SMS')).service, 'SMS');
    // pin moves it to the top; mute is remembered
    const g = encodeURIComponent('SMS;-;+15550109999');
    assert.deepEqual((await r.req('PATCH', `/api/v1/imessage/chats/${g}`, { pinned: true, muted: true })).json(), { pinned: true, muted: true });
    const again = (await r.req('GET', '/api/v1/imessage/chats')).json().chats;
    assert.equal(again[0].guid, 'SMS;-;+15550109999');
    assert.equal(again[0].muted, true);
    // thread: newest first, then page back with `before`
    const gd = encodeURIComponent(dm.guid);
    const p1 = (await r.req('GET', `/api/v1/imessage/chats/${gd}/messages?limit=25`)).json();
    assert.equal(p1.messages.length, 25);
    assert.equal(p1.more, true);
    assert.equal(p1.messages[0].text, 'hello 59');
    const oldest = p1.messages.at(-1).at;
    const p2 = (await r.req('GET', `/api/v1/imessage/chats/${gd}/messages?limit=25&before=${oldest}`)).json();
    assert.equal(p2.messages[0].text, 'hello 34');
    assert.ok(p2.messages.every((m) => m.at < oldest));
    const s = (await r.req('GET', '/api/v1/imessage/search?q=dinner')).json();
    assert.equal(s.messages.length, 1);
    assert.equal(s.messages[0].chat, 'iMessage;+;chat123');
    assert.equal((await r.req('GET', '/api/v1/imessage/search?q=BRUNCH')).json().messages.length, 1, 'found though SQL text is NULL');
    const ct = (await r.req('GET', '/api/v1/imessage/contacts?q=bob')).json().contacts;
    assert.equal(ct.length, 1);
    assert.equal(ct[0].name, 'Bob Builder');
    assert.deepEqual(ct[0].addresses, [{ address: 'bob@example.com', label: null, kind: 'email' }]);
    assert.deepEqual((await r.req('GET', '/api/v1/imessage/contacts?q=5550100001')).json().contacts.map((c) => c.name), ['Alice Example']);
    // ranking: name prefix first ("Ja Rule", then Jake/Jacob by word start), substring last (Elijah)
    const ja = (await r.req('GET', '/api/v1/imessage/contacts?q=ja')).json().contacts.map((c) => c.name);
    assert.deepEqual(ja.slice(0, 3).sort(), ['Ja Rule', 'Jacob Keiderling', 'Jake Sherry']);
    assert.equal(ja[3], 'Elijah Herring');
    // one person, every address, labels cleaned
    const jake = (await r.req('GET', '/api/v1/imessage/contacts?q=jake sh')).json().contacts[0];
    assert.deepEqual(jake.addresses.map((a) => [a.address, a.label, a.kind]), [['+1 (555) 020-0002', 'mobile', 'phone'], ['+1 (555) 020-0012', 'home', 'phone'], ['jake@example.com', null, 'email']]);
    // phone digits, formatted differently from the stored form
    assert.equal((await r.req('GET', '/api/v1/imessage/contacts?q=555-020-0012')).json().contacts[0].name, 'Jake Sherry');
    // people texted but not in the address book show up; recents first when empty
    assert.ok((await r.req('GET', '/api/v1/imessage/contacts?q=5550109999')).json().contacts.some((c) => c.addresses[0].address === '+15550109999'));
    const rec = (await r.req('GET', '/api/v1/imessage/contacts?q=')).json().contacts;
    assert.ok(rec.length >= 1 && rec.every((c) => c.recent));
    assert.deepEqual((await r.req('GET', '/api/v1/imessage/availability?address=%2B15550109999')).json(), { imessage: false });
  } finally { await r.done(); }
});

test('unread: an incoming last message after the read mark; mark read clears it and tells the Mac', async () => {
  let t = Date.now();
  const r = await rig({ now: () => t });
  try {
    await r.im.probe();
    const id = 'iMessage;+;chat123';
    r.mock.state.addMessage(id, { text: 'new!', from: 'bob@example.com', at: t + 1000 });
    t += 5000;
    let fam = (await r.req('GET', '/api/v1/imessage/chats?fresh=1')).json().chats.find((c) => c.guid === id);
    assert.equal(fam.unread, true);
    const rd = (await r.req('POST', `/api/v1/imessage/chats/${encodeURIComponent(id)}/read`, {})).json();
    assert.deepEqual(rd, { remote: true });
    assert.ok(r.mock.state.calls.some((c) => c.path === `/api/v1/chat/${encodeURIComponent(id)}/read`));
    fam = (await r.req('GET', '/api/v1/imessage/chats')).json().chats.find((c) => c.guid === id);
    assert.equal(fam.unread, false);
  } finally { await r.done(); }
});

test('send: Private API method when on, AppleScript when off; reply/react/edit/unsend need it (409 with the reason)', async () => {
  const r = await rig();
  try {
    await r.im.probe();
    const g = encodeURIComponent('iMessage;-;+15550100001');
    const sent = await r.req('POST', `/api/v1/imessage/chats/${g}/send`, { text: 'hi from casa', reply_to: 'msg-5' });
    assert.equal(sent.status, 200);
    assert.equal(sent.json().message.from_me, true);
    assert.equal(sent.json().message.reply_to, 'msg-5');
    let call = r.mock.state.calls.filter((c) => c.path === '/api/v1/message/text').at(-1);
    assert.equal(call.body.method, 'private-api');
    assert.equal(call.body.selectedMessageGuid, 'msg-5');
    assert.match(call.body.tempGuid, /^temp-/);
    assert.ok(r.audits.some((a) => a.method === 'POST /api/v1/imessage/send' && !JSON.stringify(a).includes('hi from casa')), 'audited without the body');
    assert.equal((await r.req('POST', `/api/v1/imessage/chats/${g}/react`, { target: 'msg-5', type: 'love' })).status, 200);
    assert.equal(r.mock.state.calls.find((c) => c.path === '/api/v1/message/react').body.reaction, 'love');
    assert.equal((await r.req('POST', `/api/v1/imessage/chats/${g}/react`, { target: 'msg-5', type: 'love', remove: true })).status, 200);
    assert.equal(r.mock.state.calls.filter((c) => c.path === '/api/v1/message/react').at(-1).body.reaction, '-love');
    assert.equal((await r.req('POST', '/api/v1/imessage/messages/msg-6/edit', { text: 'fixed' })).status, 200);
    assert.equal((await r.req('POST', '/api/v1/imessage/messages/msg-6/unsend', {})).status, 200);
    assert.equal((await r.req('POST', `/api/v1/imessage/chats/${g}/typing`, { on: true })).status, 200);
    assert.ok(r.mock.state.calls.some((c) => c.method === 'POST' && c.path.endsWith('/typing')));
    assert.equal((await r.req('POST', `/api/v1/imessage/chats/${g}/send`, { text: '  ' })).status, 400);

    r.mock.state.privateApi = false;
    await r.im.probe();
    assert.equal((await r.req('POST', `/api/v1/imessage/chats/${g}/send`, { text: 'plain' })).status, 200);
    call = r.mock.state.calls.filter((c) => c.path === '/api/v1/message/text').at(-1);
    assert.equal(call.body.method, 'apple-script');
    const no = await r.req('POST', `/api/v1/imessage/chats/${g}/react`, { target: 'msg-5', type: 'love' });
    assert.equal(no.status, 409);
    assert.equal(no.json().error, 'private_api_off');
    assert.equal((await r.req('POST', `/api/v1/imessage/chats/${g}/send`, { text: 'x', reply_to: 'msg-5' })).status, 409);
    assert.equal((await r.req('POST', '/api/v1/imessage/messages/msg-6/unsend', {})).status, 409);
    assert.deepEqual((await r.req('POST', `/api/v1/imessage/chats/${g}/read`, {})).json(), { remote: false, why: 'private_api_off' });
  } finally { await r.done(); }
});

test('new conversation and attachment upload reach BlueBubbles', async () => {
  const r = await rig();
  try {
    await r.im.probe();
    const n = await r.req('POST', '/api/v1/imessage/chats', { addresses: ['+15550102222'], text: 'hello new', service: 'SMS' });
    assert.equal(n.status, 201);
    // the Mac says this number IS on iMessage, so the page's SMS hint does not win
    assert.equal(n.json().chat.guid, 'iMessage;-;+15550102222');
    assert.equal(r.mock.state.calls.find((c) => c.path === '/api/v1/chat/new').body.service, 'iMessage');
    assert.equal((await r.req('POST', '/api/v1/imessage/chats', { addresses: [], text: 'x' })).status, 400);
    const g = encodeURIComponent('iMessage;-;+15550100001');
    const up = await r.req('POST', `/api/v1/imessage/chats/${g}/attachment?name=photo.png`, PNG, { 'content-type': 'image/png' });
    assert.equal(up.status, 200);
    assert.equal(up.json().message.attachments[0].guid, 'att-up');
    const call = r.mock.state.calls.find((c) => c.path === '/api/v1/message/attachment');
    assert.match(call.ctype, /^multipart\/form-data/);
    assert.ok(call.bytes > PNG.length);
  } finally { await r.done(); }
});

test('attachment proxy: inline safe types, HTML as a download, nosniff, cached, Range, cap', async () => {
  const r = await rig();
  try {
    await r.im.probe();
    const a = await r.req('GET', '/api/v1/imessage/attachments/att-png');
    assert.equal(a.status, 200);
    assert.equal(a.headers['content-type'], 'image/png');
    assert.equal(a.headers['x-content-type-options'], 'nosniff');
    assert.match(a.headers['content-disposition'], /^inline; filename="IMG_0001.png"/);
    assert.deepEqual(a.body, PNG);
    const downloads = () => r.mock.state.calls.filter((c) => c.path.endsWith('/download')).length;
    const before = downloads();
    const b = await r.req('GET', '/api/v1/imessage/attachments/att-png');
    assert.deepEqual(b.body, PNG);
    assert.equal(downloads(), before, 'second read is from the cache');
    const h = await r.req('GET', '/api/v1/imessage/attachments/att-html');
    assert.equal(h.headers['content-type'], 'application/octet-stream');
    assert.match(h.headers['content-disposition'], /^attachment;/);
    assert.match(h.headers['content-security-policy'], /sandbox/);
    const v = await r.req('GET', '/api/v1/imessage/attachments/att-big', undefined, { range: 'bytes=100-199' });
    assert.equal(v.status, 206);
    assert.equal(v.headers['content-range'], 'bytes 100-199/4096');
    assert.equal(v.body.length, 100);
    assert.equal(v.headers['content-type'], 'video/mp4');
    // the cap (6000 bytes) evicts the least recently used: png + html + big > cap
    const bins = readdirSync(join(r.data, 'imessage-cache')).filter((f) => f.endsWith('.bin'));
    assert.ok(r.data && bins.length >= 1 && bins.length <= 3);
    const miss = await r.req('GET', '/api/v1/imessage/attachments/nope');
    assert.equal(miss.status, 502);
    assert.ok(!miss.body.toString().includes(r.mock.password));
  } finally { await r.done(); }
});

/* --------------------------------------------------------------- realtime */

test('live: new message -> page frame + push (sender, group, text); muted, own and viewing are quiet; hide text', async () => {
  const r = await rig();
  try {
    await r.im.probe();
    await r.im.listChats();
    await waitFor(() => r.im.getStatus().live, 4000, 'socket');
    const frames = [];
    r.im.subscribe((f) => frames.push(f));
    const fam = r.mock.state.chats[1];
    const m1 = r.mock.state.addMessage(fam.guid, { text: 'are you coming?', from: 'bob@example.com', at: Date.now() });
    r.mock.emit('new-message', m1);
    await waitFor(() => r.push.sent.length === 1, 3000, 'push');
    assert.equal(r.push.sent[0].user, 'devon');
    assert.deepEqual(r.push.sent[0].payload.aps.alert, { title: 'Bob Builder · Family', body: 'are you coming?' });
    assert.equal(r.push.sent[0].payload.casa_url, `casa://imessage/${encodeURIComponent(fam.guid)}`);
    const f = frames.find((x) => x.type === 'message');
    assert.equal(f.message.guid, m1.guid);
    assert.equal(f.chat.guid, fam.guid);
    // the same message again (socket + catch-up overlap) is not pushed twice
    r.mock.emit('new-message', m1);
    // own message: no push
    r.mock.emit('new-message', r.mock.state.addMessage(fam.guid, { text: 'mine', isFromMe: true, at: Date.now() }));
    // muted chat: no push
    r.im.setChatPref(fam.guid, { muted: true });
    r.mock.emit('new-message', r.mock.state.addMessage(fam.guid, { text: 'muted one', from: 'bob@example.com', at: Date.now() }));
    r.im.setChatPref(fam.guid, { muted: false });
    // Messages open and visible in casa: no push
    const viewer = {};
    r.im.setViewer(viewer, true);
    r.mock.emit('new-message', r.mock.state.addMessage(fam.guid, { text: 'while viewing', from: 'bob@example.com', at: Date.now() }));
    await waitFor(() => r.im.pushes.skipped >= 2, 3000, 'skips');
    r.im.setViewer(viewer, false);
    r.im.setSettings({ hide_text: true });
    r.mock.emit('new-message', r.mock.state.addMessage(fam.guid, { text: 'secret words', from: 'bob@example.com', at: Date.now() }));
    await waitFor(() => r.push.sent.length === 2, 3000, 'second push');
    assert.equal(r.push.sent[1].payload.aps.alert.body, 'New message');
    assert.ok(!JSON.stringify(r.push.sent[1]).includes('secret words'));
    // typing, read, updated
    r.mock.emit('typing-indicator', { display: true, guid: fam.guid });
    await waitFor(() => frames.some((x) => x.type === 'typing' && x.on), 2000, 'typing');
    assert.deepEqual(r.im.typingNow(), [fam.guid]);
    r.mock.emit('updated-message', { ...m1, dateRead: Date.now() });
    await waitFor(() => frames.some((x) => x.type === 'updated' && x.message.read_at), 2000, 'updated');
    r.mock.emit('chat-read-status-changed', { chatGuid: fam.guid, read: true });
    await waitFor(() => frames.some((x) => x.type === 'read' && x.chat === fam.guid), 2000, 'read');
    assert.ok(!r.logs.join('\n').includes('are you coming'), 'message bodies are not logged');
  } finally { await r.done(); }
});

test('reconnect: messages that arrived while the link was down are caught up and pushed once', async () => {
  const r = await rig();
  try {
    await r.im.probe();
    await waitFor(() => r.im.getStatus().live, 4000, 'socket');
    // Prime last-seen through a live message.
    const dm = r.mock.state.chats[0];
    r.mock.emit('new-message', r.mock.state.addMessage(dm.guid, { text: 'first', at: Date.now() - 2000 }));
    await waitFor(() => r.push.sent.length === 1, 3000, 'first push');
    r.mock.state.refuseSocket = true;
    r.mock.dropSockets();
    await waitFor(() => !r.im.getStatus().live, 2000, 'down');
    r.mock.state.addMessage(dm.guid, { text: 'missed while down', at: Date.now() - 1000 });
    r.mock.state.addMessage(dm.guid, { text: 'ancient', at: Date.now() - CATCHUP_PUSH_MAX_AGE_MS - 60_000 });
    r.mock.state.refuseSocket = false;
    await waitFor(() => r.push.sent.length === 2, 5000, 'catch-up push');
    assert.equal(r.push.sent[1].payload.aps.alert.body, 'missed while down');
    const q = r.mock.state.calls.filter((c) => c.path === '/api/v1/message/query').at(-1);
    assert.equal(q.body.sort, 'ASC');
    assert.ok(q.body.after > 0);
    await new Promise((ok) => setTimeout(ok, 150));
    assert.equal(r.push.sent.length, 2, 'nothing pushed twice; the old one is not pushed');
  } finally { await r.done(); }
});

test('page socket: refused without the gate; status on connect; focus pauses pushes', async () => {
  const mock = await startMockBB();
  const data = mkdtempSync(join(tmpdir(), 'imsg-ws-'));
  const im = new IMessage({ dataDir: data, config: () => ({ url: mock.url, password: mock.password }), push: fakePush(), pushTo: 'devon', log: () => {}, socket: { backoff: () => 50 } });
  let allow = false;
  const s = imessageSocket(im, () => allow);
  const srv = http.createServer();
  srv.on('upgrade', (req, sock, head) => s.handle(req, sock, head));
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const url = `ws://127.0.0.1:${srv.address().port}/api/v1/imessage/stream`;
  try {
    await assert.rejects(new Promise((ok, no) => { const w = new WebSocket(url); w.on('open', ok); w.on('error', no); w.on('unexpected-response', (_q, res) => no(new Error(String(res.statusCode)))); }), /404/);
    allow = true;
    const w = new WebSocket(url);
    const got = [];
    w.on('message', (b) => got.push(JSON.parse(String(b))));
    await new Promise((ok) => w.on('open', ok));
    await waitFor(() => got.some((f) => f.type === 'status'), 2000, 'status frame');
    assert.equal(im.viewing(), false);
    w.send(JSON.stringify({ type: 'focus', visible: true }));
    await waitFor(() => im.viewing(), 2000, 'viewing');
    w.close();
    await waitFor(() => !im.viewing(), 2000, 'viewer dropped');
  } finally { im.stop(); s.wss.close(); await new Promise((ok) => srv.close(ok)); await mock.close(); }
});

/* -------------------------------------------------------------- the page */

test('new message to a non-iMessage number goes out as SMS; failures are plain language with a next step', async () => {
  const r = await rig();
  try {
    await r.im.probe();
    const ok = await r.req('POST', '/api/v1/imessage/chats', { addresses: ['+15550109999'], text: 'hi android' });
    assert.equal(ok.status, 201);
    const call = r.mock.state.calls.filter((c) => c.path === '/api/v1/chat/new').at(-1);
    assert.equal(call.body.service, 'SMS');
    assert.equal(call.body.method, r.im.privateApi ? 'private-api' : 'apple-script');
    assert.equal(ok.json().chat.guid, 'SMS;-;+15550109999');
    assert.equal(ok.json().chat.service, 'SMS');
    // SMS send fails -> Text Message Forwarding named, with the iPhone path
    r.mock.state.sendFail = { sms: true, status: 500, message: 'Failed to send message: AppleScript error 1728' };
    const bad = await r.req('POST', '/api/v1/imessage/chats', { addresses: ['+15550109999'], text: 'again' });
    assert.equal(bad.status, 502);
    assert.equal(bad.json().error, 'sms_failed');
    assert.match(bad.json().reason, /Text Message Forwarding/);
    assert.match(bad.json().reason, /Settings → Messages/);
    // the same failure when sending into an existing SMS thread
    const g = encodeURIComponent('SMS;-;+15550109999');
    const bt = await r.req('POST', `/api/v1/imessage/chats/${g}/send`, { text: 'x' });
    assert.equal(bt.json().error, 'sms_failed');
    // an iMessage-side failure is not blamed on forwarding
    r.mock.state.sendFail = { status: 500, message: 'Not authorized to send Apple events to Messages (-1743)' };
    const perm = await r.req('POST', '/api/v1/imessage/chats', { addresses: ['+15550102222'], text: 'x' });
    assert.equal(perm.json().error, 'mac_permission');
    assert.match(perm.json().reason, /Automation/);
    r.mock.state.sendFail = { sms: false, status: 500, message: 'boom' };
    const gen = await r.req('POST', '/api/v1/imessage/chats', { addresses: ['+15550102222'], text: 'x' });
    assert.equal(gen.json().error, 'send_failed');
    assert.match(gen.json().reason, /Retry/);
    r.mock.state.sendFail = null;
    // groups: an SMS-only member means MMS, which is not supported; says so, sends nothing
    const before = r.mock.state.calls.filter((c) => c.path === '/api/v1/chat/new').length;
    const grp = await r.req('POST', '/api/v1/imessage/chats', { addresses: ['+15550102222', '+15550109999'], text: 'x' });
    assert.equal(grp.status, 409);
    assert.equal(grp.json().error, 'sms_group');
    assert.match(grp.json().reason, /MMS/);
    assert.equal(r.mock.state.calls.filter((c) => c.path === '/api/v1/chat/new').length, before);
    // an email that is not on iMessage cannot be texted
    r.mock.state.unavailable.push('nobody@');
    const em = await r.req('POST', '/api/v1/imessage/chats', { addresses: ['nobody@example.com'], text: 'x' });
    assert.equal(em.json().error, 'not_imessage');
    // Private API off: reply needs it, and the words say what to do
    r.mock.state.privateApi = false;
    await r.im.probe();
    const g2 = encodeURIComponent('iMessage;-;+15550100001');
    const rp = await r.req('POST', `/api/v1/imessage/chats/${g2}/send`, { text: 'x', reply_to: 'abc' });
    assert.equal(rp.json().error, 'private_api_off');
    assert.match(rp.json().reason, /Private API/);
    assert.match(rp.json().reason, /Messages on the Mac/);
  } finally { await r.done(); }
});

test('view helpers: routes, reactions folded, day separators, receipts, banner text', () => {
  assert.deepEqual(V.parseRoute('imessage'), { chat: null, compose: false });
  assert.deepEqual(V.parseRoute(`imessage/${encodeURIComponent('iMessage;-;+1555')}`), { chat: 'iMessage;-;+1555', compose: false });
  assert.deepEqual(V.parseRoute('imessage/new'), { chat: null, compose: true });
  assert.equal(V.parseRoute('library'), null);
  const day = 86_400_000, t = Date.UTC(2026, 11, 9, 15);
  const msgs = [
    { guid: 'a', kind: 'message', text: 'one', at: t, from_me: false, attachments: [] },
    { guid: 'r1', kind: 'reaction', at: t + 10, from_me: true, reaction: { target: 'a', part: 0, type: 'love', remove: false } },
    { guid: 'r2', kind: 'reaction', at: t + 20, from_me: false, sender: { address: 'x' }, reaction: { target: 'a', part: 0, type: 'laugh', remove: false } },
    { guid: 'r3', kind: 'reaction', at: t + 30, from_me: true, reaction: { target: 'a', part: 0, type: 'love', remove: true } },
    { guid: 'b', kind: 'message', text: 'two', at: t + day, from_me: true, attachments: [], delivered_at: t + day + 1, read_at: t + day + 5 },
  ];
  const folded = V.foldReactions(msgs);
  assert.deepEqual(folded.get('a').map((x) => [x.type, x.mine]), [['laugh', false]]);
  const rows = V.threadRows(msgs, 'UTC');
  assert.deepEqual(rows.map((x) => x.kind), ['day', 'msg', 'day', 'msg']);
  assert.equal(V.receipt(msgs[4]), 'Read');
  assert.equal(V.receipt({ from_me: true, delivered_at: 1 }), 'Delivered');
  assert.equal(V.receipt({ from_me: true, error: 4 }), 'Not delivered');
  assert.equal(V.receipt({ from_me: true, service: 'SMS', delivered_at: 1 }), 'Sent as SMS');
  assert.match(V.receipt({ from_me: true, service: 'SMS', error: 3 }), /Text Message Forwarding/);
  assert.equal(V.bannerHtml({ state: 'ok', live: true, reason: '' }), '');
  assert.match(V.bannerHtml({ state: 'unreachable', live: false, reason: 'The Mac is unreachable: x' }), /Mac is unreachable/);
  assert.match(V.bannerHtml({ state: 'private_api_off', live: true, reason: 'off <b>' }), /off &lt;b&gt;/);
  assert.equal(V.esc('<a href="x">'), '&lt;a href=&quot;x&quot;&gt;');
  assert.match(V.linkify('see https://ex.com/a?b=1&c=2 now'), /<a href="https:\/\/ex.com\/a\?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">/);
  assert.equal(V.linkify('javascript:alert(1)'), 'javascript:alert(1)');
});

test('sidebar badge: unread count, hidden at 0, red dot for a fault; desktop-only wiring', async () => {
  const B = await import('../web/assets/imessage-badge.js');
  const chats = [{ unread: true }, { unread: true, muted: true }, { unread: false }, { unread: true }];
  assert.equal(B.unreadCount(chats), 2);
  assert.equal(B.unreadCount(null), 0);
  assert.equal(B.badgeHtml(0, false), '');
  assert.match(B.badgeHtml(3, false), />3</);
  assert.match(B.badgeHtml(12, false), />9\+</);
  assert.match(B.badgeHtml(3, true), /imfault/);
  assert.doesNotMatch(B.badgeHtml(3, true), />3</);
  for (const s of ['unreachable', 'auth_failed', 'not_configured']) assert.equal(B.isFault({ state: s }), true, s);
  for (const s of ['ok', 'connecting', 'private_api_off', 'helper_down']) assert.equal(B.isFault({ state: s }), false, s);

  // live: a socket 'message' frame re-reads the list; a failed read is a fault, not zero
  let n = 1, fail = false; const seen = [];
  class FakeWS { constructor() { FakeWS.i = this; setTimeout(() => this.onopen?.(), 0); } close() { this.onclose?.(); } }
  const h = B.startBadge({ apiJson: async () => { if (fail) throw new Error('down'); return { chats: Array.from({ length: n }, () => ({ unread: true })), status: { state: 'ok' } }; },
    onChange: (st) => seen.push({ ...st }), WS: FakeWS, loc: { protocol: 'https:', host: 'x' } });
  await waitFor(() => seen.some((s) => s.count === 1));
  n = 3; FakeWS.i.onmessage({ data: JSON.stringify({ type: 'message' }) });
  await waitFor(() => h.state().count === 3);
  FakeWS.i.onmessage({ data: JSON.stringify({ type: 'status', status: { state: 'unreachable' } }) });
  assert.equal(h.state().fault, true);
  FakeWS.i.onmessage({ data: JSON.stringify({ type: 'status', status: { state: 'ok' } }) });
  assert.equal(h.state().fault, false);
  fail = true; await h.refresh(); assert.equal(h.state().fault, true);
  h.stop();

  const { readFileSync } = await import('node:fs');
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /\['claude', 'Claude', 'terminal'\], \['imessage', 'Messages', 'forum'\]\]/, 'Messages is directly below Claude');
  assert.doesNotMatch(app, /links\.unshift\(\['imessage'/, 'gone from More');
  assert.doesNotMatch(app, /UNDER_MORE = new Set\([^)]*imessage/);
  assert.match(app, /k === 'imessage' && imDesktop\(\)/, 'tab only at desktop width, admin only');
  assert.match(app, /=== 'imessage' && !imDesktop\(\)\) \{ route = 'home'/, 'phone redirected home');
  const base = readFileSync(new URL('../web/assets/styles.css', import.meta.url), 'utf8');
  const desk = readFileSync(new URL('../web/assets/desktop.css', import.meta.url), 'utf8');
  assert.match(base, /\[data-view="imessage"\]\{display:none\}/);
  assert.match(desk, /\[data-view="imessage"\]\{display:flex\}/);
});

test('new-message helpers: highlight, address detection, rows', () => {
  assert.equal(V.hl('Jake Sherry', 'ja'), '<mark>Ja</mark>ke Sherry');
  assert.equal(V.hl('<b>', 'x'), '&lt;b&gt;');
  assert.equal(V.hl('Jake Sherry', 'ja sh'), '<mark>ja</mark>'.replace('ja', 'Ja') + 'ke <mark>Sh</mark>erry');
  assert.ok(V.looksLikeAddress('+1 555 123 4567') && V.looksLikeAddress('a@b.co') && !V.looksLikeAddress('ja') && !V.looksLikeAddress('12345'));
  const hit = { name: 'Jake', addresses: [{ address: '+15550200002', label: 'mobile', kind: 'phone' }, { address: 'j@x.com', label: null, kind: 'email' }] };
  assert.deepEqual(V.buildRows([hit], 'ja', [], -1).map((r) => r.type), ['contact']);
  assert.deepEqual(V.buildRows([hit], 'ja', [], 0).map((r) => r.type), ['contact', 'addr', 'addr']);
  assert.deepEqual(V.buildRows([], '555 123 4567', []).map((r) => r.type), ['raw']);
  assert.deepEqual(V.buildRows([hit], '+1 555 020 0002', []).map((r) => r.type), ['contact'], 'no raw row when a contact already has it');
  assert.deepEqual(V.buildRows([], '555 123 4567', [{ address: '5551234567' }]).map((r) => r.type), [], 'already a chip');
});

test('phone push is OFF by default (an old saved push:true is ignored) and can be re-enabled', async () => {
  const r = await rig({ phonePush: false });
  try {
    assert.equal(r.im.settings().push, false);
    await r.im.probe();
    await waitFor(() => r.im.getStatus().live, 4000, 'socket');
    r.mock.emit('new-message', r.mock.state.addMessage(r.mock.state.chats[0].guid, { text: 'hello', at: Date.now() }));
    await waitFor(() => r.im.pushes.skipped >= 1, 3000, 'skip');
    assert.equal(r.push.sent.length, 0);
    assert.equal(r.im.setSettings({ push: true }).push, true);
  } finally { await r.done(); }
  const { writeFileSync } = await import('node:fs');
  const d = mkdtempSync(join(tmpdir(), 'imsg-old-'));
  writeFileSync(join(d, 'imessage.json'), JSON.stringify({ push: true }));
  const im = new IMessage({ dataDir: d, config: () => null, push: fakePush(), pushTo: 'devon', log: () => {} });
  assert.equal(im.settings().push, false);
  im.stop();
});

test('mark read: tells the Mac when Private API is on; says why when it cannot (never a silent success)', async () => {
  const r = await rig();
  try {
    await r.im.probe();
    const g = encodeURIComponent(r.mock.state.chats[0].guid);
    assert.deepEqual((await r.req('POST', `/api/v1/imessage/chats/${g}/read`, {})).json(), { remote: true });
    r.mock.state.privateApi = false;
    await r.im.probe();
    assert.deepEqual((await r.req('POST', `/api/v1/imessage/chats/${g}/read`, {})).json(), { remote: false, why: 'private_api_off' });
    // Private API on but the Mac refuses: still 200 with the reason, local mark kept, logged.
    r.mock.state.privateApi = true;
    await r.im.probe();
    r.mock.state.calls.length = 0;
    r.mock.state.failRead = true;
    assert.deepEqual((await r.req('POST', `/api/v1/imessage/chats/${g}/read`, {})).json(), { remote: false, why: 'mac_refused' });
  } finally { await r.done(); }
});

test('desktop notifier: rule, text, tag per chat, hide text, sound, click focuses the chat; never without permission', async () => {
  const N = await import('../web/assets/imessage-notify.js');
  const now = 1_000_000;
  const fr = (m = {}, chat = {}) => ({ type: 'message', message: { guid: 'g1', chat: 'c1', at: now, text: 'hi there', from_me: false, kind: 'message', sender: { name: 'Alice', address: 'a@x' }, ...m }, chat: { guid: 'c1', name: 'Alice', is_group: false, muted: false, ...chat } });
  const ctx = (o = {}) => ({ enabled: true, permission: 'granted', viewing: false, seen: new Set(), now, ...o });
  assert.equal(N.shouldNotify(fr(), ctx()).show, true);
  for (const [why, f, c] of [['off', fr(), { enabled: false }], ['perm', fr(), { permission: 'default' }], ['own', fr({ from_me: true }), {}], ['event', fr({ kind: 'event' }), {}],
    ['tapback', fr({ kind: 'reaction' }), {}], ['muted', fr({}, { muted: true }), {}], ['viewing', fr(), { viewing: true }], ['old', fr({ at: now - N.MAX_AGE_MS - 1 }), {}],
    ['dup', fr(), { seen: new Set(['g1']) }], ['updated', { ...fr(), type: 'updated' }, {}]]) assert.equal(N.shouldNotify(f, ctx(c)).show, false, why);
  assert.deepEqual(N.notificationFor(fr(), { hideText: false }), { title: 'Alice', body: 'hi there', tag: 'imessage-c1', guid: 'c1' });
  assert.equal(N.notificationFor(fr(), { hideText: true }).body, 'New message');
  assert.equal(N.notificationFor(fr({}, { is_group: true, name: 'Family' }), { hideText: false }).title, 'Alice · Family');

  const made = []; const nav = []; let perm = 'default'; let rang = 0;
  function FakeN(title, o) { made.push({ title, ...o }); this.close = () => {}; Object.defineProperty(FakeN, 'last', { value: this, configurable: true }); }
  Object.defineProperty(FakeN, 'permission', { get: () => perm });
  FakeN.requestPermission = async () => { perm = 'granted'; return perm; };
  const store = new Map();
  const win = { location: { hash: '#home' }, focus() { nav.push('focus'); } };
  const doc = { visibilityState: 'visible', hasFocus: () => true };
  const nt = N.createNotifier({ storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }, N: FakeN, doc, win, go: (r) => nav.push(r), now: () => now, audio: () => ({ play: () => { rang++; } }) });
  assert.equal(nt.onFrame(fr()).show, false, 'not enabled yet');
  assert.equal(await nt.enable(), 'granted');
  assert.equal(nt.settings().enabled, true);
  assert.equal(nt.onFrame(fr()).show, true);
  assert.equal(made.length, 1); assert.equal(made[0].tag, 'imessage-c1'); assert.equal(made[0].silent, true); assert.equal(rang, 0);
  FakeN.last.onclick(); assert.deepEqual(nav, ['focus', 'imessage/c1']);
  win.location.hash = '#imessage/c1';
  assert.equal(nt.onFrame(fr({ guid: 'g2' })).why, 'Messages open and focused');
  doc.hasFocus = () => false;
  nt.set('sound', true); nt.set('hideText', true);
  assert.equal(nt.onFrame(fr({ guid: 'g3', text: 'secret' })).show, true, 'Messages open but window not focused');
  assert.equal(made[1].body, 'New message'); assert.equal(made[1].silent, false); assert.equal(rang, 1);
  // unsupported browser (no Notification)
  const un = N.createNotifier({ storage: { getItem: () => null, setItem() {} }, N: undefined, doc, win });
  assert.equal(un.permission(), 'unsupported'); assert.equal(await un.enable(), 'unsupported'); assert.equal(un.onFrame(fr()).show, false);
});

/* ------------------------------------------------- staged attachments (helpers) */

test('staging helpers: sizes, send-button rule, oversize files are staged with a plain error', () => {
  assert.equal(V.fileSize(900), '900 B');
  assert.equal(V.fileSize(2048), '2 KB');
  assert.equal(V.fileSize(3.5 * 1024 * 1024), '3.5 MB');
  assert.equal(V.fileSize(40 * 1024 * 1024), '40 MB');
  assert.equal(V.canSend('', []), false);
  assert.equal(V.canSend('   ', undefined), false);
  assert.equal(V.canSend('hi', []), true);
  assert.equal(V.canSend('', [{}]), true);
  let n = 0;
  const [a, b, c] = V.stageFiles([{ name: 'a.png', type: 'image/png', size: 10 }, { name: '', type: 'image/png', size: 5 }, { name: 'big.mov', type: 'video/quicktime', size: V.UPLOAD_MAX + 1 }], () => ++n);
  assert.deepEqual([a.id, b.id, c.id], [1, 2, 3]);
  assert.equal(a.state, 'ready');
  assert.equal(b.name, 'Pasted image');
  assert.equal(c.state, 'error'); assert.ok(c.fatal); assert.match(c.err, /Too big.*limit is 100 MB/);
  const html = V.trayHtml([a, c, { ...b, state: 'error', err: 'Not sent: x', fatal: false }, { ...a, id: 9, state: 'sending' }], () => 'blob:t');
  assert.match(html, /data-attrm="1"/);
  assert.equal((html.match(/data-attretry/g) || []).length, 1, 'retry only on a retryable failure, not an oversize file');
  assert.match(html, /<img class="imt-th" src="blob:t"/);
  assert.match(html, /disabled/, 'cannot remove while it is sending');
  assert.doesNotMatch(V.trayHtml([{ ...a, name: '<b>x</b>' }]), /<b>x<\/b>/, 'names are escaped');
});

/* ----------------------------------------- staged attachments (headless Chromium) */

{
  const { existsSync } = await import('node:fs');
  const { createRequire } = await import('node:module');
  let pw = null;
  try { pw = createRequire('/home/agent/x32-simulator/package.json')('playwright'); } catch { /* none */ }
  const HAVE = pw && existsSync(pw.chromium.executablePath());
  test('real browser: paste/drop/pick stage in a tray; Enter sends attachments then the caption; failure keeps it with Retry', { skip: !HAVE && 'playwright/chromium not available' }, async () => {
    const r = await rig();
    const { readFileSync } = await import('node:fs');
    const WEB = new URL('../web/', import.meta.url).pathname;
    const web = Fastify();
    web.get('/', async (_q, rep) => rep.type('text/html').send(`<!doctype html><meta charset=utf-8><link rel=stylesheet href=/w/assets/imessage.css><body style="margin:0;background:#0d1016;color:#e8ecf2;font:14px system-ui"><section id="view-imessage" class="view imui" style="height:860px"></section>
      <script type=module>import { createIMessage } from '/w/assets/imessage-view.js';
      const api = (p, o = {}) => fetch(p, typeof o.body === 'string' ? { ...o, headers: { 'content-type': 'application/json', ...o.headers } } : o); const apiJson = async (p, o) => { const r = await api(p, o); if (!r.ok) throw new Error(p + ' ' + r.status); return r.json(); };
      window.IM = createIMessage({ host: () => document.getElementById('view-imessage'), api, apiJson, go: (x) => { location.hash = x; IM.show(x); } }); IM.show(location.hash.slice(1) || 'imessage'); window.ready = true;</script>`));
    web.get('/w/*', async (q, rep) => { const f = join(WEB, q.params['*']); return rep.type(f.endsWith('.css') ? 'text/css' : 'text/javascript').send(readFileSync(f)); });
    web.all('/api/*', async (q, rep) => { const x = await r.app.inject({ method: q.method, url: q.url, payload: q.body, headers: { 'content-type': q.headers['content-type'] || 'application/json' } }); return rep.code(x.statusCode).headers({ 'content-type': x.headers['content-type'] }).send(x.rawPayload); });
    web.addContentTypeParser('*', { parseAs: 'buffer' }, (_q, b, d) => d(null, b));
    await web.listen({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${web.server.address().port}/`;
    const browser = await pw.chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
      await page.goto(`${url}#imessage/${encodeURIComponent('iMessage;-;+15550100001')}`);
      await page.waitForSelector('[data-text]');
      const sends = () => r.mock.state.calls.filter((c) => /^\/api\/v1\/message\/(text|attachment)$/.test(c.path)).map((c) => c.path.replace("/api/v1/", ""));
      const before = sends().length;
      const pasteImage = (name = 'shot.png', withText = false) => page.evaluate(async ({ b64, name, withText }) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const dt = new DataTransfer(); dt.items.add(new File([bytes], name, { type: 'image/png' })); if (withText) dt.setData('text/plain', 'some text');
        document.querySelector('[data-text]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, { b64: PNG.toString('base64'), name, withText });
      await pasteImage('shot.png', true);
      await pasteImage('two.png');
      await page.waitForSelector('.imt');
      assert.equal(await page.locator('.imt').count(), 2);
      assert.equal(await page.locator('.imt-th').count(), 2);
      assert.equal(await page.locator('[data-text]').inputValue(), '', 'clipboard text is not typed in when an image is pasted');
      assert.equal(sends().length, before, 'staged, not sent');
      assert.equal(await page.locator('[data-send]').isDisabled(), false, 'send is live with attachments only');
      await page.screenshot({ path: '/tmp/imessage-staged.png' });
      await page.locator('[data-attrm]').first().click();
      assert.equal(await page.locator('.imt').count(), 1, 'x removes one');
      await page.locator('[data-file]').setInputFiles({ name: 'notes.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 test') });
      assert.equal(await page.locator('.imt').count(), 2);
      assert.match(await page.locator('.imt').last().innerText(), /notes\.pdf[\s\S]*13 B/, 'file chip: name and size');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.imt').count(), 1, 'Esc removes the newest');
      // failure: stays staged with the reason and Retry
      r.mock.state.sendFail = { status: 500, message: 'Mac said no' };
      await page.locator('[data-text]').fill('look at this');
      await page.keyboard.press('Enter');
      await page.waitForSelector('.imt.error');
      assert.match(await page.locator('.imt-err').innerText(), /Not sent/);
      assert.equal(await page.locator('.imt').count(), 1, 'kept on failure');
      assert.equal(await page.locator('[data-text]').inputValue(), 'look at this', 'caption kept');
      await page.screenshot({ path: '/tmp/imessage-staged-failed.png' });
      r.mock.state.sendFail = null;
      await page.locator('[data-attretry]').click();
      await waitFor(async () => (await page.locator('.imt').count()) === 0, 4000, 'retry success clears the tray');
      assert.equal(await page.locator('[data-text]').inputValue(), 'look at this', 'retry sends only that file; caption waits');
      // Enter with attachment + caption: attachment then text
      await pasteImage('three.png');
      await page.waitForSelector('.imt');
      const mark = sends().length;
      await page.keyboard.press('Enter');
      await waitFor(async () => sends().length >= mark + 2, 4000, 'attachment and caption sent');
      assert.deepEqual(sends().slice(mark), ['message/attachment', 'message/text']);
      assert.equal(await page.locator('.imt').count(), 0);
      assert.equal(await page.locator('[data-text]').inputValue(), '');
      await page.screenshot({ path: '/tmp/imessage-sent.png' });
      // plain text paste still types normally and nothing is staged
      await page.locator('[data-text]').focus();
      await page.evaluate(() => { const dt = new DataTransfer(); dt.setData('text/plain', 'hello'); document.querySelector('[data-text]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); });
      assert.equal(await page.locator('.imt').count(), 0);
      assert.equal(await page.locator('[data-send]').isDisabled(), true, 'empty composer: send disabled');
    } finally { await browser.close(); await web.close(); await r.done(); }
  });
}

/* ------------------------------------------------------------------- emoji */

const E = await import('../web/assets/imessage-emoji.js');
const FAMILY = '👨‍👩‍👧‍👦', FLAG = '🇺🇸', THUMB = '👍🏽', HEART = '❤️', PRIDE = '🏳️‍🌈';

test('emoji set: built in, every category filled, compact, no network', async () => {
  const { readFileSync, statSync } = await import('node:fs');
  const dir = new URL('../web/assets/', import.meta.url).pathname;
  assert.deepEqual(E.EMOJI_CATS.map((c) => c.id), ['smileys', 'people', 'animals', 'food', 'activities', 'travel', 'objects', 'symbols', 'flags']);
  for (const c of E.EMOJI_CATS) assert.ok(E.byCategory(c.id).length >= 50, `${c.id} has emoji`);
  assert.ok(E.allEmoji().length > 1200);
  assert.ok(statSync(`${dir}imessage-emoji-data.js`).size < 100_000, 'data under 100 KB');
  assert.doesNotMatch(readFileSync(`${dir}imessage-emoji-data.js`, 'utf8') + readFileSync(`${dir}imessage-emoji.js`, 'utf8'), /https?:\/\//, 'no CDN or network');
  const seen = new Set(E.allEmoji().map((x) => x.e));
  for (const e of ['😀', '👍', HEART, FAMILY, PRIDE, FLAG, '🔥', '🎉', '🍕', '✈️']) assert.ok(seen.has(e), `${e} present`);
});

test('emoji search: by name and keyword; skin tones; recents in localStorage (and a broken store is harmless)', () => {
  assert.ok(E.searchEmoji('grin')[0].name.includes('grinning'));
  assert.ok(E.searchEmoji('thumbsup').some((x) => x.e === '👍'));
  assert.ok(E.searchEmoji('heart eyes').some((x) => x.e === '😍'), 'every word must match');
  assert.ok(E.searchEmoji('pizza').some((x) => x.e === '🍕'));
  assert.deepEqual(E.searchEmoji('zzzzqqq'), []);
  assert.deepEqual(E.searchEmoji('  '), []);
  const thumb = E.allEmoji().find((x) => x.e === '👍');
  assert.equal(E.withTone(thumb, 3), '👍🏽');
  assert.equal(E.withTone(thumb, 0), '👍');
  assert.equal(E.withTone(E.allEmoji().find((x) => x.e === '😀'), 4), '😀', 'a face takes no tone');
  assert.equal(E.withTone('✌️', 2), '✌🏼', 'variation selector dropped before the tone');
  const mem = new Map(); const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  assert.deepEqual(E.loadRecents(store), []);
  E.pushRecent(store, '😀'); E.pushRecent(store, FAMILY); E.pushRecent(store, '😀');
  assert.deepEqual(E.loadRecents(store), ['😀', FAMILY], 'newest first, no duplicates');
  for (let i = 0; i < 40; i++) E.pushRecent(store, String.fromCodePoint(0x1F600 + i));
  assert.equal(E.loadRecents(store).length, E.RECENT_MAX);
  mem.set(E.RECENT_KEY, '{not json'); assert.deepEqual(E.loadRecents(store), []);
  assert.deepEqual(E.loadRecents(null), []);
  assert.doesNotThrow(() => E.pushRecent({ getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } }, '😀'));
});

test(':shortcode: found only when typed right before the caret; matches by name and alias; insert keeps text around it', () => {
  assert.deepEqual(E.shortcodeAt('hi :smi', 7), { start: 3, end: 7, query: 'smi' });
  assert.deepEqual(E.shortcodeAt(':fire', 5), { start: 0, end: 5, query: 'fire' });
  assert.equal(E.shortcodeAt('meet at 12:30', 13), null, 'a time is not a shortcode');
  assert.equal(E.shortcodeAt('see http://x', 8), null);
  assert.equal(E.shortcodeAt('hi :s', 5), null, 'needs two letters');
  assert.equal(E.shortcodeAt('hi :smile and more', 3 + 6 + 4), null, 'caret must be right after it');
  const m = E.shortcodeMatches('smi');
  assert.ok(m.length > 1 && m.length <= 8 && m.every((x) => /smi/.test(x.code)));
  assert.equal(E.shortcodeMatches('thumbs')[0].e, '👍', 'name starts with it, best first');
  assert.equal(E.shortcodeMatches('+1')[0].e, '👍');
  assert.equal(E.shortcodeMatches('fire')[0].e, '🔥');
  assert.deepEqual(E.shortcodeMatches('x'), []);
  const a = E.insertAt('hi :smi there', 3, 7, '😀');
  assert.deepEqual(a, { value: 'hi 😀 there', caret: 3 + '😀'.length });
  assert.deepEqual(E.insertAt('abc', 1, 2, FAMILY), { value: `a${FAMILY}c`, caret: 1 + FAMILY.length }, 'replaces the selection');
  assert.deepEqual(E.insertAt('', undefined, undefined, '😀'), { value: '😀', caret: 2 });
});

test('emoji text is never cut in the middle: clip (view and server), ZWJ, flags, tones, variation selectors', () => {
  const cases = [FAMILY, FLAG, THUMB, HEART, PRIDE, '5️⃣', '😀'];
  for (const e of cases) {
    const s = `${'a'.repeat(4)}${e}${'b'.repeat(10)}`;
    for (const n of [5, 6]) {
      for (const out of [E.clip(s, n), V_clip(s, n)]) {
        assert.ok(!/[\ud800-\udbff]$|^[\udc00-\udfff]/.test(out.replace(/…$/, '')), `no lone surrogate for ${e} at ${n}`);
        const cut = out.replace(/…$/, '');
        const stripped = cut.slice(4);
        assert.ok(stripped === '' || stripped.startsWith(e) || !e.startsWith(stripped), `${e} not split at ${n}: ${JSON.stringify(out)}`);
      }
    }
  }
  assert.equal(E.clip(`aaa${FAMILY}bb`, 4), 'aaa…');
  assert.equal(E.clip(FAMILY.repeat(4), 3), `${FAMILY}${FAMILY}…`);
  assert.equal(E.clip(FAMILY.repeat(3), 3), FAMILY.repeat(3), 'exactly 3 characters: kept');
  assert.equal(E.clip('short', 90), 'short');
  assert.equal(E.clip(`${FAMILY}${FAMILY}${FAMILY}x`, 3, ''), FAMILY.repeat(3));
  const long = (FAMILY + FLAG + THUMB).repeat(80);
  const body = pushDecision({ message: { kind: 'message', text: long, from_me: false, sender: { name: 'A' }, attachments: [], at: Date.now() }, chat: { is_group: false, name: 'A' }, ageMs: 0, muted: false, viewing: false, hideText: false, enabled: true }).body;
  assert.ok(/…$/.test(body) && [...new Intl.Segmenter().segment(body)].length === 180, 'push body is 180 characters');
  assert.ok(!/[\ud800-\udbff]…$/.test(body), 'push body never ends in half a pair');
  assert.equal(clipText(`${'x'.repeat(179)}${FAMILY}`, 180), `${'x'.repeat(179)}${FAMILY}`, 'under the limit in characters though over in UTF-16 units: kept whole');
});
function V_clip(s, n) { return clipText(s, n); }

test('emoji-only messages: 1-3 emoji are big, anything else is a normal bubble', () => {
  for (const [t, n] of [['😀', 1], ['😀😂', 2], [`${FAMILY} ${FLAG} ${THUMB}`, 3], [HEART, 1], ['5️⃣', 1], [PRIDE, 1], [' 🎉 ', 1]]) assert.equal(E.emojiOnlyCount(t), n, t);
  for (const t of ['😀😀😀😀', 'hi 😀', '1', '12', '©', 'a', '', '😀!', 'ok']) assert.equal(E.emojiOnlyCount(t), 0, JSON.stringify(t));
  const o = { reactions: new Map(), byGuid: new Map(), group: false, last: false, privateApi: true };
  const html = (text, extra = {}) => V.messageHtml({ guid: 'g1', text, from_me: true, attachments: [], at: Date.now(), ...extra }, o);
  assert.match(html('😂'), /class="imbubble imbig n1"/);
  assert.match(html('🎉🎉'), /imbig n2/);
  assert.doesNotMatch(html('hello 😂'), /imbig/);
  assert.doesNotMatch(html('😂', { subject: 'Re' }), /imbig/);
  assert.doesNotMatch(html('😂', { unsent: true }), /imbig/);
  // they stay intact in the list preview, bubbles, quotes and the new-message rows
  assert.match(V.chatRowHtml({ guid: 'c', name: 'Mum 🌷', participants: [{ address: '+1' }], last: { text: `Love you ${FAMILY}`, from_me: true, at: 1 } }, { now: 2 }), new RegExp(`You: Love you ${FAMILY}`));
  assert.match(V.chatRowHtml({ guid: 'c', name: 'Mum 🌷', participants: [{ address: '+1' }], last: { text: 'x', at: 1 } }, { now: 2 }), /Mum 🌷/);
  assert.match(V.messageHtml({ guid: 'g2', text: 'ok', from_me: false, attachments: [], at: 1, reply_to: 'q' }, { ...o, byGuid: new Map([['q', { guid: 'q', text: FAMILY.repeat(120), from_me: true }]]) }), new RegExp(`${FAMILY}…`), 'a long quote is cut between emoji');
  assert.equal(V.avatarHtml({ name: '🌷 Garden club', participants: [{ address: 'x' }] }).includes('>🌷<'), true, 'an emoji-led name shows its emoji');
  assert.match(V.avatarHtml({ name: '𝓙ane Doe', participants: [{ address: 'x' }] }), />𝓙D</, 'astral letters are whole');
  assert.match(V.hl(`Pizza 🍕 night`, '🍕'), /<mark>🍕<\/mark>/);
});

test('"/query" trigger: only at the start or after whitespace; never in a URL, fraction or path', () => {
  const at = (v, c = v.length) => E.slashAt(v, c);
  assert.deepEqual(at('/'), { start: 0, end: 1, query: '' });
  assert.deepEqual(at('/smi'), { start: 0, end: 4, query: 'smi' });
  assert.deepEqual(at('hi /smi'), { start: 3, end: 7, query: 'smi' });
  assert.deepEqual(at('hi\n/Smi'), { start: 3, end: 7, query: 'smi' }, 'after a newline');
  assert.equal(at('heart eyes /heart eyes').query, 'heart eyes', 'a query may hold a space');
  for (const v of ['http://x/y', 'https://a.b', '1/2', 'and/or', 'a/b', 'x /y/z', '/ foo']) assert.equal(at(v), null, v);
  assert.deepEqual(at('hi /'), { start: 3, end: 4, query: '' });
  assert.equal(at('hi /smi there', 7).query, 'smi', 'reads what is before the caret');
  assert.equal(at('/' + 'a'.repeat(40)), null, 'a long run stops being a query');
});

test('"/query" results and keys: first row highlighted, Tab/Shift+Tab/arrows cycle, Enter inserts, Esc closes, otherwise keys are left alone', () => {
  const m = E.slashMatches('smi'); assert.ok(m.length > 3 && m.every((x) => x.name.includes('smi')));
  assert.ok(E.slashMatches('').length > 0, 'a bare "/" lists something');
  assert.equal(E.slashMatches('', ['🍕'])[0].e, '🍕', 'recents first');
  assert.deepEqual(E.slashMatches('zzzqq'), []);
  const k = (kind, sel, n, key, sh) => E.popupKey(kind, sel, n, key, sh);
  assert.deepEqual(k('slash', 0, 5, 'Tab'), { act: 'move', sel: 1 });
  assert.deepEqual(k('slash', 4, 5, 'Tab'), { act: 'move', sel: 0 }, 'wraps');
  assert.deepEqual(k('slash', 0, 5, 'Tab', true), { act: 'move', sel: 4 }, 'Shift+Tab wraps back');
  assert.deepEqual(k('slash', 2, 5, 'ArrowDown'), { act: 'move', sel: 3 });
  assert.deepEqual(k('slash', 0, 5, 'ArrowUp'), { act: 'move', sel: 4 });
  assert.deepEqual(k('slash', 2, 5, 'Enter'), { act: 'accept', sel: 2 });
  assert.deepEqual(k('colon', 2, 5, 'Tab'), { act: 'accept', sel: 2 }, ':shortcode keeps Tab = insert');
  assert.deepEqual(k('slash', 2, 5, 'Escape'), { act: 'close', sel: 2 });
  for (const key of ['a', ' ', 'Backspace', 'Shift']) assert.equal(k('slash', 0, 5, key).act, null, key);
  assert.equal(k('slash', 0, 0, 'Enter').act, null, 'no list: Enter is not taken (it sends)');
  assert.equal(k('colon', 0, 0, 'Tab').act, null);
  assert.match(V.slashHtml(E.slashMatches('pizza'), 0), /class="imsc-i sel"[^>]*>.*imsc-e">🍕.*imsc-n">[^<]*pizza/);
});

test('emoji menu opens without heavy work: data and search words are built once, the grid is cached DOM, sections skip off-screen layout', async () => {
  assert.equal(E.allEmoji(), E.allEmoji(), 'one parsed list, reused');
  assert.ok(E.allEmoji().every((x) => Array.isArray(x.hay)), 'search words are precomputed');
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../web/assets/imessage-view.js', import.meta.url), 'utf8');
  assert.match(src, /requestIdleCallback/, 'warmed when idle');
  assert.match(src, /browse\.get\(tone\)/, 'grid DOM cached per tone');
  assert.match(V.pickerHtml({ cached: true }), /imemo-scroll/);
  assert.doesNotMatch(V.pickerHtml({ cached: true }), /data-cat="smileys"/, 'the cached path leaves the 1,800 buttons out of the string');
  assert.match(readFileSync(new URL('../web/assets/imessage.css', import.meta.url), 'utf8'), /imemo-scroll section\{content-visibility:auto/);
});

test('picker and shortcode markup: categories, search, recents, tone; suggestions are escaped', () => {
  const h = V.pickerHtml({ recents: ['😀', FAMILY], tone: 0 });
  for (const c of E.EMOJI_CATS) assert.match(h, new RegExp(`data-cat="${c.id}"`));
  assert.match(h, /data-cat="recent"/); assert.match(h, /Recently used/);
  assert.equal((h.match(/data-emocat=/g) || []).length, 10, 'a tab per category plus recents');
  assert.equal((h.match(/data-tone=/g) || []).length, 6);
  assert.doesNotMatch(V.pickerHtml({ recents: [] }), /data-cat="recent"/);
  const t = V.pickerHtml({ tone: 3 });
  assert.match(t, /data-e="👍🏽"/); assert.match(t, /aria-pressed="true"/);
  const s = V.pickerHtml({ q: 'pizza' });
  assert.match(s, /data-e="🍕"/); assert.doesNotMatch(s, /data-emocat/, 'no tabs while searching');
  assert.match(V.pickerHtml({ q: '<b>zzzqq' }), /No emoji match “&lt;b&gt;zzzqq”/);
  const sc = V.shortcodeHtml(E.shortcodeMatches('thumbs'), 0);
  assert.match(sc, /class="imsc-i sel"/); assert.match(sc, /data-scpick="1"/); assert.match(sc, /:thumbsup:|:thumbs_up_sign:/);
});

test('sending emoji through BlueBubbles keeps every code point (ZWJ, surrogate pairs, variation selectors, tones)', async () => {
  const r = await rig();
  try {
    await r.im.probe();
    const g = encodeURIComponent('iMessage;-;+15550100001');
    const text = `${FAMILY} ${FLAG} ${THUMB} ${HEART} ${PRIDE} 5️⃣ 𝓙 日本語\nline 2 😀`;
    const sent = await r.req('POST', `/api/v1/imessage/chats/${g}/send`, { text });
    assert.equal(sent.status, 200);
    assert.equal(r.mock.state.calls.filter((c) => c.path === '/api/v1/message/text').at(-1).body.message, text, 'BlueBubbles received the exact text');
    assert.equal(sent.json().message.text, text, 'and it comes back the same');
    const sub = await r.req('POST', `/api/v1/imessage/chats/${g}/send`, { text: 'x', subject: `${'s'.repeat(199)}${FAMILY}` });
    assert.equal(sub.status, 200);
    const sb = r.mock.state.calls.filter((c) => c.path === '/api/v1/message/text').at(-1).body.subject;
    assert.ok(!/[\ud800-\udbff]$/.test(sb) && sb.length <= 200 + FAMILY.length, 'subject not cut inside an emoji');
    const th = await r.req('GET', `/api/v1/imessage/chats/${g}/messages?limit=5`);
    assert.ok(th.json().messages.some((m) => m.text === text));
    // a tapback still reaches BlueBubbles
    assert.equal((await r.req('POST', `/api/v1/imessage/chats/${g}/react`, { target: 'msg-5', type: 'laugh' })).status, 200);
    assert.equal(r.mock.state.calls.filter((c) => c.path === '/api/v1/message/react').at(-1).body.reaction, 'laugh');
    assert.equal((await r.req('POST', `/api/v1/imessage/chats/${g}/react`, { target: 'msg-5', type: 'bogus' })).status, 400);
  } finally { await r.done(); }
});

{
  const { existsSync } = await import('node:fs');
  const { createRequire } = await import('node:module');
  let pw2 = null;
  try { pw2 = createRequire('/home/agent/x32-simulator/package.json')('playwright'); } catch { /* none */ }
  const HAVE2 = pw2 && existsSync(pw2.chromium.executablePath());
  test('real browser: emoji picker inserts at the caret and keeps focus, :shortcodes complete, big emoji bubble, right-click tapback', { skip: !HAVE2 && 'playwright/chromium not available' }, async () => {
    const r = await rig();
    const { readFileSync } = await import('node:fs');
    const WEB = new URL('../web/', import.meta.url).pathname;
    await r.im.probe();
    r.mock.state.addMessage('iMessage;-;+15550100001', { text: '🎉', isFromMe: false });
    const web = Fastify();
    web.get('/', async (_q, rep) => rep.type('text/html').send(`<!doctype html><meta charset=utf-8><link rel=stylesheet href=/w/assets/imessage.css><body style="margin:0;background:#0d1016;color:#e8ecf2;font:14px system-ui"><section id="view-imessage" class="view imui" style="height:860px"></section>
      <script type=module>import { createIMessage } from '/w/assets/imessage-view.js';
      const api = (p, o = {}) => fetch(p, typeof o.body === 'string' ? { ...o, headers: { 'content-type': 'application/json', ...o.headers } } : o); const apiJson = async (p, o) => { const r = await api(p, o); if (!r.ok) throw new Error(p + ' ' + r.status); return r.json(); };
      window.IM = createIMessage({ host: () => document.getElementById('view-imessage'), api, apiJson, go: (x) => { location.hash = x; IM.show(x); } }); IM.show(location.hash.slice(1) || 'imessage'); window.ready = true;</script>`));
    web.get('/w/*', async (q, rep) => { const f = join(WEB, q.params['*']); return rep.type(f.endsWith('.css') ? 'text/css' : 'text/javascript').send(readFileSync(f)); });
    web.all('/api/*', async (q, rep) => { const x = await r.app.inject({ method: q.method, url: q.url, payload: q.body, headers: { 'content-type': q.headers['content-type'] || 'application/json' } }); return rep.code(x.statusCode).headers({ 'content-type': x.headers['content-type'] }).send(x.rawPayload); });
    await web.listen({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${web.server.address().port}/`;
    const browser = await pw2.chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
      await page.goto(`${url}#imessage/${encodeURIComponent('iMessage;-;+15550100001')}`);
      await page.waitForSelector('[data-text]');
      const ta = page.locator('[data-text]');
      // picker: open, search, pick in the middle of the text
      await ta.fill('hello world'); await ta.evaluate((el) => el.setSelectionRange(5, 5));
      await page.locator('[data-emoji]').click();
      await page.waitForSelector('.imemo');
      assert.ok(await page.locator('[data-emosearch]').evaluate((el) => el === document.activeElement), 'search box is focused');
      assert.equal(await page.locator('.imemo-tab').count(), 9);
      await page.locator('.imemo-tab').nth(4).click();
      await page.screenshot({ path: '/tmp/imessage-emoji-picker.png' });
      await page.locator('[data-emosearch]').fill('pizza');
      await page.locator('.imemo-e[data-e="🍕"]').click();
      assert.equal(await page.locator('.imemo').count(), 0, 'closes on pick');
      assert.equal(await ta.inputValue(), 'hello🍕 world', 'inserted at the caret');
      assert.ok(await ta.evaluate((el) => el === document.activeElement), 'textarea keeps focus');
      assert.equal(await ta.evaluate((el) => el.selectionStart), 'hello🍕'.length);
      assert.deepEqual(JSON.parse(await page.evaluate(() => localStorage.getItem('casa.imessage.emoji.recent'))), ['🍕']);
      // recents row, Escape, outside click
      await page.locator('[data-emoji]').click();
      assert.equal(await page.locator('[data-cat="recent"] .imemo-e').first().getAttribute('data-e'), '🍕');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.imemo').count(), 0, 'Esc closes');
      assert.ok(await ta.evaluate((el) => el === document.activeElement), 'and returns to the composer');
      await page.locator('[data-emoji]').click();
      await page.locator('.imhead').click();
      assert.equal(await page.locator('.imemo').count(), 0, 'outside tap closes');
      // skin tone sticks
      await page.locator('[data-emoji]').click();
      await page.locator('[data-tone="3"]').click();
      await page.locator('[data-emosearch]').fill('thumbs up');
      assert.match(await page.locator('.imemo-e').first().getAttribute('data-e'), /👍🏽/);
      await page.keyboard.press('Escape');
      // :shortcode
      await ta.fill(''); await ta.focus();
      await page.keyboard.type('great :fire');
      await page.waitForSelector('.imsc');
      assert.equal(await page.locator('.imsc-i').first().locator('.imsc-e').innerText(), '🔥');
      await page.screenshot({ path: '/tmp/imessage-emoji-shortcode.png' });
      await page.keyboard.press('Tab');
      assert.equal(await ta.inputValue(), 'great 🔥', 'Tab inserts');
      assert.equal(await page.locator('.imsc').count(), 0);
      const before = r.mock.state.calls.filter((c) => c.path === '/api/v1/message/text').length;
      await page.keyboard.type(' :thumbsup');
      await page.waitForSelector('.imsc');
      await page.keyboard.press('Enter');
      assert.match(await ta.inputValue(), /^great 🔥 👍/, 'Enter inserts and does not send');
      assert.equal(r.mock.state.calls.filter((c) => c.path === '/api/v1/message/text').length, before);
      await page.keyboard.type(' :sm'); await page.waitForSelector('.imsc');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.imsc').count(), 0, 'Esc closes the list');
      await ta.fill('at 12:30'); assert.equal(await page.locator('.imsc').count(), 0, 'times are left alone');
      await ta.fill(':grinning'); await page.waitForSelector('.imsc');
      await page.locator('.imsc-i').first().click();
      assert.equal(await ta.inputValue(), '😀');
      assert.ok(!(await ta.inputValue()).includes(':'));
      // "/smi": keyboard-only insert at the caret
      const sends = () => r.mock.state.calls.filter((c) => c.path === '/api/v1/message/text').length;
      const s0 = sends();
      await ta.fill(''); await ta.focus();
      await page.keyboard.type('hi /smi');
      await page.waitForSelector('.imsc-slash');
      assert.equal(await page.locator('.imsc-slash .imsc-i.sel').count(), 1, 'one row is highlighted');
      assert.equal(await page.locator('.imsc-slash .imsc-i').first().getAttribute('aria-selected'), 'true', 'first result pre-highlighted');
      assert.ok(await page.locator('.imsc-slash .imsc-n').first().innerText(), 'name shown');
      assert.equal(await ta.inputValue(), 'hi /smi', 'typed text stays as the query');
      assert.ok(await ta.evaluate((el) => el === document.activeElement), 'textarea keeps focus');
      await page.screenshot({ path: '/tmp/imessage-emoji-slash.png' });
      const row = (i) => page.locator('.imsc-slash .imsc-i').nth(i).locator('.imsc-e').innerText();
      const second = await row(1), first = await row(0);
      await page.keyboard.press('Tab');
      assert.equal(await page.locator('.imsc-slash .imsc-i.sel .imsc-e').innerText(), second, 'Tab moves to the next');
      await page.keyboard.press('Shift+Tab');
      assert.equal(await page.locator('.imsc-slash .imsc-i.sel .imsc-e').innerText(), first, 'Shift+Tab goes back');
      await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowUp');
      assert.equal(await page.locator('.imsc-slash .imsc-i.sel .imsc-e').innerText(), second, 'arrows too');
      await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Shift+Tab');
      assert.equal(await page.locator('.imsc-slash .imsc-i.sel .imsc-e').innerText(), first, 'Shift+Tab wraps around');
      assert.ok(await page.locator('.imsc-slash').evaluate((el) => el.scrollHeight >= el.clientHeight && el.clientHeight <= 8 * 40), 'at most about 8 rows visible');
      await page.keyboard.press('Enter');
      assert.equal(await ta.inputValue(), `hi ${first}`, 'Enter replaces "/smi" with the highlighted emoji');
      assert.equal(sends(), s0, 'Enter inserted, did not send');
      assert.equal(await page.locator('.imsc').count(), 0);
      // /smi + Enter straight away; Escape cancels and leaves the text; Backspace past "/" closes
      await ta.fill(''); await page.keyboard.type('/pizza'); await page.waitForSelector('.imsc-slash');
      await page.keyboard.press('Enter');
      assert.equal(await ta.inputValue(), '🍕');
      await page.keyboard.type(' /pizza'); await page.waitForSelector('.imsc-slash');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.imsc').count(), 0, 'Esc closes');
      assert.equal(await ta.inputValue(), '🍕 /pizza', 'Esc leaves what was typed');
      await page.keyboard.type('s'); assert.equal(await page.locator('.imsc').count(), 0, 'stays dismissed for the same /token');
      await ta.fill(''); await page.keyboard.type('/pi'); await page.waitForSelector('.imsc-slash');
      await page.keyboard.press('Backspace'); await page.keyboard.press('Backspace');
      assert.equal(await page.locator('.imsc-slash').count(), 1, 'a bare "/" still lists');
      await page.keyboard.press('Backspace');
      assert.equal(await page.locator('.imsc').count(), 0, 'Backspace past "/" closes');
      // no match closes, and then Enter sends
      await ta.fill(''); await page.keyboard.type('/zzzqq'); assert.equal(await page.locator('.imsc').count(), 0, 'no match, no list');
      await page.keyboard.press('Enter');
      await waitFor(() => sends() === s0 + 1, 4000, 'Enter with no list open still sends');
      // mid-message, after a newline, with text after the caret; never inside a word
      await ta.fill(''); await page.keyboard.type('lunch at noon /pizza'); await page.waitForSelector('.imsc-slash');
      await page.keyboard.press('Enter');
      assert.equal(await ta.inputValue(), 'lunch at noon 🍕', 'mid-message');
      await ta.fill(''); await page.keyboard.type('line one'); await page.keyboard.press('Shift+Enter'); await page.keyboard.type('/pizza'); await page.waitForSelector('.imsc-slash');
      await page.keyboard.press('Enter');
      assert.equal(await ta.inputValue(), 'line one\n🍕', 'after a newline');
      await ta.fill('see you tonight'); await page.keyboard.press('Home'); await page.keyboard.type('/pizza '); await page.keyboard.press('ArrowLeft');
      await page.waitForSelector('.imsc-slash'); await page.keyboard.press('Enter');
      assert.equal(await ta.inputValue(), '🍕 see you tonight', 'text after the caret is kept');
      await ta.fill(''); await page.keyboard.type('hello /pizza'); await page.waitForSelector('.imsc-slash'); await page.keyboard.press('Escape');
      assert.equal(await ta.inputValue(), 'hello /pizza', 'Esc leaves the text as typed');
      for (const t of ['x a/pizza', 'https://x/pizza', 'path/to/pizza', 'a/b']) { await ta.fill(''); await page.keyboard.type(t); assert.equal(await page.locator('.imsc-slash').count(), 0, `${t} does not open the search`); }
      await ta.fill('');
      // never inside a URL or a fraction
      for (const t of ['http://x/y', 'see 1/2', 'and/or', 'a/b/pizza']) { await ta.fill(''); await page.keyboard.type(t); assert.equal(await page.locator('.imsc').count(), 0, `${t} is left alone`); }
      assert.equal(sends(), s0 + 1);
      // ":" still works beside it
      await ta.fill(''); await page.keyboard.type(':pizza'); await page.waitForSelector('.imsc:not(.imsc-slash)');
      await page.keyboard.press('Tab'); assert.equal(await ta.inputValue(), '🍕');
      await ta.fill('');
      // fast open: the grid DOM was built once (warm-up) and every open reuses it
      const stats = () => page.evaluate(async () => { const m = await import('/w/assets/imessage-view.js'); return { ...m.emojiStats }; });
      await waitFor(async () => (await stats()).warmed, 4000, 'idle warm-up ran');
      const st0 = await stats(); assert.ok(st0.builds >= 1);
      const marks = [];
      for (let i = 0; i < 2; i++) {
        await page.locator('[data-emoji]').click(); await page.waitForSelector('.imemo');
        marks.push(await page.evaluate(() => { const b = document.querySelector('[data-browse]'); b.__mark ??= Math.random(); return { m: b.__mark, n: b.querySelectorAll('.imemo-e').length }; }));
        await page.keyboard.press('Escape');
      }
      assert.ok(marks[0].n > 1200); assert.equal(marks[0].m, marks[1].m, 'second open reuses the same built DOM');
      assert.equal((await stats()).builds, st0.builds, 'no rebuild on open');
      const ms = await page.evaluate(async () => { const b = document.querySelector('[data-emoji]'); const t = performance.now(); b.click(); await new Promise((f) => requestAnimationFrame(f)); return performance.now() - t; });
      assert.ok(ms < 250, `opens fast (${ms.toFixed(0)} ms)`);
      await page.keyboard.press('Escape');
      // send emoji text: bytes survive
      await ta.fill(`${FAMILY} ${THUMB}`); await page.keyboard.press('Enter');
      await waitFor(() => r.mock.state.calls.some((c) => c.path === '/api/v1/message/text' && c.body.message === `${FAMILY} ${THUMB}`), 4000, 'emoji text reached BlueBubbles');
      await waitFor(async () => (await page.locator('.imbubble.imbig.n2').count()) >= 1, 4000, 'sent emoji bubble is big');
      // emoji-only message from them is big, with no bubble colour
      await waitFor(async () => (await page.locator('.imbubble.imbig.n1').count()) >= 1, 4000, 'big emoji');
      const bg = await page.locator('.imbubble.imbig').first().evaluate((el) => getComputedStyle(el).backgroundColor);
      assert.equal(bg, 'rgba(0, 0, 0, 0)');
      assert.ok(await page.locator('.imbubble.imbig.n1').first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize)) > 40);
      await page.screenshot({ path: '/tmp/imessage-emoji-bubbles.png' });
      // right-click on a bubble: tapback row, picks send via BlueBubbles
      await page.locator('.imbubble').first().click({ button: 'right' });
      await page.waitForSelector('.impick');
      assert.equal(await page.locator('.impick [data-tap]').count(), 6);
      await page.locator('[data-tap="laugh"]').click();
      await waitFor(() => r.mock.state.calls.some((c) => c.path === '/api/v1/message/react' && c.body.reaction === 'laugh'), 4000, 'tapback sent');
      // hover toolbar: stays open while the pointer travels from the bubble to the react button
      await page.mouse.move(5, 5);
      const hm = page.locator('.immsg.them:has(.imbubble)').last(), hb = hm.locator('.imbubble').first();
      await hb.scrollIntoViewIfNeeded();
      const hbox = await hb.boundingBox();
      await page.mouse.move(hbox.x + hbox.width / 2, hbox.y + hbox.height / 2);
      const rb = hm.locator('[data-react]');
      await rb.waitFor({ state: 'visible' });
      const rbox = await rb.boundingBox();
      await page.mouse.move(rbox.x + rbox.width / 2, rbox.y + rbox.height / 2, { steps: 25 });
      assert.ok(await rb.isVisible(), 'toolbar still there after moving onto it');
      await rb.click();
      await page.waitForSelector('.impick');
      assert.equal(await page.locator('.impick [data-tap]').count(), 6);
      await page.mouse.move(rbox.x + rbox.width / 2, rbox.y - 20, { steps: 8 });
      assert.ok(await rb.isVisible(), 'toolbar stays while its popup is open');
      await page.locator('[data-tap="like"]').click();
      await waitFor(() => r.mock.state.calls.some((c) => c.path === '/api/v1/message/react' && c.body.reaction === 'like'), 4000, 'tapback from the hover toolbar sent');
      // a refusal is shown plainly
      r.mock.state.reactFail = true;
      await page.locator('.imbubble').first().click({ button: 'right' });
      await page.locator('[data-tap="love"]').click();
      await page.waitForSelector('.imtoast');
    } finally { await browser.close(); await web.close(); await r.done(); }
  });
}

test('selected chat row draws no dot; unread dot stays on other rows', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../web/assets/imessage.css', import.meta.url), 'utf8');
  assert.match(css, /\.imrow\.on \.imdot\{background:none\}/);
  assert.doesNotMatch(css, /\.imrow\.on \.imdot\{background:#fff\}/);
  assert.match(css, /\.imdot\{[^}]*background:var\(--blue\)/);
});
