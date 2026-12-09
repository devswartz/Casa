/*
 * Notes between people on the Map (src/messages.ts, src/messages-routes.ts,
 * web/assets/map-messages.js): who may send to whom (role surface, per-person
 * visibility both ways, pets and non-users), Vida's `member` role sending AND
 * receiving, the rate limit and double-tap dedupe, the visible no-device
 * error, a paused person's check-in answer carrying no location, the APNs
 * payload (thread-id per sender, deep link, category), mute, the body-free
 * log, and the card markup.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';

const M = await import('../dist/messages.js');
const { registerMessageRoutes } = await import('../dist/messages-routes.js');
const { canSurface } = await import('../dist/policy.js');
const V = await import('../web/assets/map-messages.js');

const { Messages, messagePayload, okayBody, RATE_PER_HOUR, DEDUPE_MS, LOVE_EMOJI, SWEET_LINES, MAX_TEXT } = M;

/* The example policy (member opens home, media, people), and a copy narrowed
   the way the deployment narrows it: member keeps exactly Home, Media and Map. */
const EXAMPLE = YAML.parse(readFileSync(new URL('../config/policy.example.yaml', import.meta.url), 'utf8'));
const RESTRICTED = { ...EXAMPLE, surfaces: Object.fromEntries(Object.entries(EXAMPLE.surfaces).map(([k, v]) => [k, ['home', 'media', 'people'].includes(k) ? v : { roles: ['admin'] }])) };

const ROSTER = [
  { key: 'devon', name: 'Devon Swartz', ha_person: 'person.devon', visible_to: ['admin', 'member'] },
  { key: 'vida', name: 'Vida Wolff', ha_person: 'person.vida', visible_to: ['admin', 'member'] },
  { key: 'miley', name: 'Miley', visible_to: ['admin', 'member'] },
  { key: 'secret', name: 'Admin Only', ha_person: 'person.secret', visible_to: ['admin'] },
];
const USERS = { devon: 'admin', vida: 'member', secret: 'admin', guest: 'guest' };

function rig({ policy = RESTRICTED, devices = { devon: ['d1'], vida: ['v1', 'v2'], secret: ['s1'] }, paused = [], live = {}, now = 1_800_000_000_000, sendImpl } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'casa-msg-'));
  const pushes = [];
  const clock = { t: now };
  let seed = 0;
  const push = {
    devicesFor: (u) => devices[u] ?? [],
    async sendToUser(user, payload) {
      pushes.push({ user, payload });
      if (sendImpl) return sendImpl(user, payload);
      return { sent: (devices[user] ?? []).length, failed: 0, pruned: 0, errors: [] };
    },
  };
  const surfaceAllowed = (role) => canSurface(policy, role, 'people').allow;
  const messages = new Messages({
    dataDir: dir,
    people: {
      list: () => ROSTER,
      one: (k) => live[k] ?? null,
      isPaused: (k) => paused.includes(k),
    },
    roleOf: (u) => USERS[u] ?? null,
    surfaceAllowed,
    push,
    now: () => clock.t,
    rng: () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; },
  });
  return { messages, pushes, clock, surfaceAllowed, policy };
}

async function app(r, principal) {
  const { default: Fastify } = await import('fastify');
  const a = Fastify();
  a.addHook('preHandler', (req, _rep, done) => { req.principal = principal; done(); });
  const audits = [];
  registerMessageRoutes(a, {
    messages: r.messages, audit: { log: (e) => audits.push(e) },
    surfaceAllowed: r.surfaceAllowed,
    logAllowed: (role) => canSurface(r.policy, role, 'audit').allow,
    nameOf: (k) => ROSTER.find((c) => c.key === k)?.name ?? null,
  });
  await a.ready();
  a.audits = audits;
  return a;
}
const P = (user) => ({ user, role: USERS[user] ?? 'member', device: null, sub: user });

test('Vida (member, Home/Media/Map only) can send to Devon and Devon to Vida', async () => {
  const r = rig();
  assert.equal(r.surfaceAllowed('member'), true, 'the restricted member role still opens the Map');
  const a = await r.messages.send('vida', 'member', 'devon', { kind: 'love' });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(r.pushes.at(-1).user, 'devon');
  const b = await r.messages.send('devon', 'admin', 'vida', { kind: 'emoji', emoji: '🫶' });
  assert.equal(b.ok, true);
  assert.equal(b.sent, 2, 'every one of Vida’s registered devices');
  assert.equal(r.pushes.at(-1).user, 'vida');
  assert.equal(r.pushes.at(-1).payload.aps.alert.body, '🫶');
});

test('visibility: a person the sender cannot see is a 404, mutual visibility is required', async () => {
  const r = rig();
  const hidden = await r.messages.send('vida', 'member', 'secret', { kind: 'love' });
  assert.equal(hidden.ok, false);
  assert.equal(hidden.status, 404, 'same as a key that does not exist');
  assert.equal((await r.messages.send('vida', 'member', 'nobody', { kind: 'love' })).status, 404);
  // Devon (admin) can see `secret`, but cannot send there if secret's role could not see Devon.
  const one = await r.messages.send('secret', 'admin', 'devon', { kind: 'love' });
  assert.equal(one.ok, true);
  // `secret` is visible to admins only, so Vida (member) could not see who wrote: refused.
  const notMutual = await r.messages.send('secret', 'admin', 'vida', { kind: 'love' });
  assert.equal(notMutual.status, 400);
  assert.equal(notMutual.error, 'not_mutual');
  assert.equal(r.messages.peers('secret', 'admin').find((x) => x.key === 'vida').can, false);
  // A role without the people surface gets 404 everywhere.
  assert.equal((await r.messages.send('devon', 'guest', 'vida', { kind: 'love' })).status, 404);
  assert.equal(r.messages.peers('x', 'guest').length, 0);
});

test('a role that cannot open the Map cannot receive: not_a_user', async () => {
  const policy = { ...RESTRICTED, surfaces: { ...RESTRICTED.surfaces, people: { roles: ['admin'] } } };
  const r = rig({ policy });
  const out = await r.messages.send('devon', 'admin', 'vida', { kind: 'love' });
  assert.equal(out.status, 400);
  assert.equal(out.error, 'not_a_user');
  assert.equal(r.pushes.length, 0);
});

test('pets get no Message: meta says can=false and a send is refused', async () => {
  const r = rig();
  const peers = r.messages.peers('devon', 'admin');
  const miley = peers.find((x) => x.key === 'miley');
  assert.equal(miley.can, false);
  assert.match(miley.why, /Miley can’t read messages/);
  assert.equal(peers.some((x) => x.key === 'devon'), false, 'never yourself');
  const out = await r.messages.send('devon', 'admin', 'miley', { kind: 'love' });
  assert.equal(out.status, 400);
  assert.equal(out.error, 'not_a_person');
  assert.equal((await r.messages.send('devon', 'admin', 'devon', { kind: 'love' })).error, 'self');
  // The card renders nothing for a pet.
  const ms = { meta: { peers, emoji: LOVE_EMOJI, max_len: MAX_TEXT } };
  assert.equal(V.loveHtml({ key: 'miley', name: 'Miley', kind: 'tracker' }, ms, null), '');
  assert.match(V.loveHtml({ key: 'vida', name: 'Vida Wolff' }, ms, null), /Thinking of you/);
  assert.equal(V.loveHtml({ key: 'devon', name: 'Devon', is_me: true }, ms, null), '');
});

test('no registered device: a visible error in words, logged, nothing pushed', async () => {
  const r = rig({ devices: { devon: ['d1'] } });
  const out = await r.messages.send('devon', 'admin', 'vida', { kind: 'love' });
  assert.equal(out.ok, false);
  assert.equal(out.status, 409);
  assert.equal(out.error, 'no_device');
  assert.equal(out.reason, 'Vida hasn’t enabled notifications in CasaHub.');
  assert.equal(r.pushes.length, 0);
  assert.equal(r.messages.log()[0].result, 'no_device');
  const peer = r.messages.peers('devon', 'admin').find((x) => x.key === 'vida');
  assert.equal(peer.can, true);
  assert.equal(peer.devices, false);
  assert.match(V.loveHtml({ key: 'vida', name: 'Vida' }, { meta: { peers: [peer] } }, null), /hasn’t enabled notifications in CasaHub/);
});

test('APNs failing is a failure, never a quiet success', async () => {
  const r = rig({ sendImpl: () => ({ sent: 0, failed: 1, pruned: 0, errors: ['APNs is not configured'] }) });
  const out = await r.messages.send('devon', 'admin', 'vida', { kind: 'love' });
  assert.equal(out.ok, false);
  assert.equal(out.status, 502);
  assert.match(out.reason, /APNs is not configured/);
  assert.equal(r.messages.log()[0].result, 'failed');
});

test('rate limit per sender->recipient and the 30 s double-tap dedupe', async () => {
  const r = rig();
  const a = await r.messages.send('devon', 'admin', 'vida', { kind: 'emoji', emoji: '💕' });
  assert.equal(a.ok, true);
  const dup = await r.messages.send('devon', 'admin', 'vida', { kind: 'emoji', emoji: '💕' });
  assert.equal(dup.status, 429);
  assert.equal(dup.error, 'duplicate');
  r.clock.t += DEDUPE_MS + 1;
  assert.equal((await r.messages.send('devon', 'admin', 'vida', { kind: 'emoji', emoji: '💕' })).ok, true);
  for (let i = 2; i < RATE_PER_HOUR; i++) {
    r.clock.t += 1000;
    const o = await r.messages.send('devon', 'admin', 'vida', { kind: 'text', text: `note ${i}` });
    assert.equal(o.ok, true, `send ${i}`);
  }
  r.clock.t += 1000;
  const over = await r.messages.send('devon', 'admin', 'vida', { kind: 'text', text: 'one too many' });
  assert.equal(over.status, 429);
  assert.equal(over.error, 'rate_limited');
  // A different pair is its own bucket.
  assert.equal((await r.messages.send('vida', 'member', 'devon', { kind: 'love' })).ok, true);
  r.clock.t += 3_600_001;
  assert.equal((await r.messages.send('devon', 'admin', 'vida', { kind: 'text', text: 'later' })).ok, true, 'the hour rolls');
});

test('push payload: title is the sender, thread-id per sender, deep link to the Map on the sender', async () => {
  const r = rig();
  const out = await r.messages.send('vida', 'member', 'devon', { kind: 'text', text: '  miss   you  ' });
  const p = r.pushes.at(-1).payload;
  assert.equal(p.aps.alert.title, 'Vida');
  assert.equal(p.aps.alert.body, 'miss you');
  assert.equal(p.aps['thread-id'], 'msg-vida');
  assert.equal(p.aps.sound, 'default');
  assert.equal(p.aps.category, 'CASA_LOVE');
  assert.equal(p.casa_url, `casa://map/vida/msg/${out.message.id}`);
  assert.deepEqual(p.casa_msg, { id: out.message.id, from: 'vida', kind: 'text' });
  assert.equal(V.noteIdOf(p.casa_url.replace('casa://', '')), out.message.id, 'the web route parses the same link');
  const c = messagePayload({ id: 9, sender: 'devon', kind: 'checkin' }, 'Devon Swartz', 'x');
  assert.equal(c.aps.category, 'CASA_CHECKIN');
  assert.equal(c.aps['thread-id'], 'msg-devon');
});

test('"Thinking of you" is affectionate, varied, and avoids repeating the last few lines', async () => {
  const r = rig();
  const bodies = [];
  for (let i = 0; i < 6; i++) {
    r.clock.t += 60_000;
    const o = await r.messages.send('devon', 'admin', 'vida', { kind: 'love' });
    assert.equal(o.ok, true, JSON.stringify(o));
    bodies.push(o.message.body);
  }
  for (const b of bodies) {
    assert.ok([...b].some((ch) => LOVE_EMOJI.some((e) => e.startsWith(ch))), `has a heart: ${b}`);
  }
  const lines = bodies.map((b) => SWEET_LINES.find((l) => b.startsWith(l))).filter(Boolean);
  for (let i = 1; i < lines.length; i++) assert.notEqual(lines[i], lines[i - 1], 'no line twice in a row');
  assert.ok(new Set(bodies).size === bodies.length, 'no two identical');
});

test('bad input is a 400 with words', async () => {
  const r = rig();
  assert.equal((await r.messages.send('devon', 'admin', 'vida', { kind: 'text', text: '   ' })).error, 'empty');
  assert.equal((await r.messages.send('devon', 'admin', 'vida', { kind: 'text', text: 'x'.repeat(MAX_TEXT + 1) })).error, 'too_long');
  assert.equal((await r.messages.send('devon', 'admin', 'vida', { kind: 'text', text: 'x'.repeat(MAX_TEXT) })).ok, true);
  assert.equal((await r.messages.send('devon', 'admin', 'vida', { kind: 'emoji', emoji: '💩' })).error, 'bad_emoji');
  assert.equal((await r.messages.send('devon', 'admin', 'vida', { kind: 'where' })).error, 'bad_kind');
});

test('check-in: the answer carries place, age and battery — and nothing of the sort while paused', async () => {
  const now = 1_800_000_000_000;
  const live = { vida: { key: 'vida', place_name: 'Home', geocode: null, last_ms: now - 120_000, battery: 81, kind: 'person' } };
  const r = rig({ live, now });
  const ask = await r.messages.send('devon', 'admin', 'vida', { kind: 'checkin' });
  assert.equal(ask.ok, true);
  assert.equal(r.pushes.at(-1).payload.aps.category, 'CASA_CHECKIN');
  assert.match(r.pushes.at(-1).payload.aps.alert.body, /Devon would love a quick check-in/);
  // Only the recipient may answer; anybody else gets a 404.
  assert.equal((await r.messages.reply('devon', 'admin', ask.message.id, { kind: 'okay' })).status, 404);
  const ok = await r.messages.reply('vida', 'member', ask.message.id, { kind: 'okay' });
  assert.equal(ok.ok, true);
  const back = r.pushes.at(-1);
  assert.equal(back.user, 'devon');
  assert.equal(back.payload.aps.alert.title, 'Vida');
  assert.equal(back.payload.aps.alert.body, 'Vida is okay · at Home, 2 min ago · 🔋 81%');
  assert.equal(back.payload.aps['thread-id'], 'msg-vida');
  assert.ok(r.messages.get(ask.message.id).answered_ms, 'marked answered');

  const rp = rig({ live, now, paused: ['vida'] });
  const ask2 = await rp.messages.send('devon', 'admin', 'vida', { kind: 'checkin' });
  const ok2 = await rp.messages.reply('vida', 'member', ask2.message.id, { kind: 'okay' });
  assert.equal(ok2.ok, true);
  const body = rp.pushes.at(-1).payload.aps.alert.body;
  assert.equal(body, 'Vida is okay · sharing is paused');
  assert.doesNotMatch(body, /Home|min ago|🔋/, 'a paused person leaks no location');
  // A paused person may still RECEIVE notes.
  assert.equal((await rp.messages.send('devon', 'admin', 'vida', { kind: 'love' })).ok, true);
  // "I'm okay" only answers a check-in; a heart answers anything.
  const love = await rp.messages.send('vida', 'member', 'devon', { kind: 'emoji', emoji: '🌙' });
  assert.equal((await rp.messages.reply('devon', 'admin', love.message.id, { kind: 'okay' })).error, 'not_checkin');
  const heart = await rp.messages.reply('devon', 'admin', love.message.id, { kind: 'heart' });
  assert.equal(heart.ok, true);
  assert.equal(rp.pushes.at(-1).user, 'vida');
  assert.equal(okayBody('Vida W', null, false, now), 'Vida is okay · no recent location');
});

test('mute: notes from a muted person are refused in words and not pushed', async () => {
  const r = rig();
  r.messages.setMute('vida', 'devon', true);
  const out = await r.messages.send('devon', 'admin', 'vida', { kind: 'love' });
  assert.equal(out.status, 409);
  assert.equal(out.error, 'muted');
  assert.equal(r.pushes.length, 0);
  assert.equal(r.messages.peers('vida', 'member').find((x) => x.key === 'devon').muted, true);
  r.messages.setMute('vida', 'devon', false);
  assert.equal((await r.messages.send('devon', 'admin', 'vida', { kind: 'love' })).ok, true);
});

test('routes: auth gates, 404s, the thread for its two people only, the body-free admin log', async () => {
  const r = rig();
  const vida = await app(r, P('vida'));
  const devon = await app(r, P('devon'));
  const guest = await app(r, { user: 'guest', role: 'guest', device: null });

  let res = await vida.inject({ method: 'GET', url: '/api/v1/messages/meta' });
  assert.equal(res.statusCode, 200);
  const meta = res.json();
  assert.deepEqual(meta.peers.map((x) => x.key).sort(), ['devon', 'miley'], 'Vida sees Devon and Miley, not the admin-only person');
  assert.equal(meta.peers.find((x) => x.key === 'miley').can, false);
  assert.equal((await guest.inject({ method: 'GET', url: '/api/v1/messages/meta' })).statusCode, 404);
  assert.equal((await guest.inject({ method: 'POST', url: '/api/v1/people/vida/message', payload: { kind: 'love' } })).statusCode, 404);

  res = await vida.inject({ method: 'POST', url: '/api/v1/people/devon/message', payload: { kind: 'text', text: 'hi you' } });
  assert.equal(res.statusCode, 200, res.body);
  const id = res.json().id;
  assert.equal((await vida.inject({ method: 'POST', url: '/api/v1/people/secret/message', payload: { kind: 'love' } })).statusCode, 404);
  assert.equal((await vida.inject({ method: 'POST', url: '/api/v1/people/miley/message', payload: { kind: 'love' } })).statusCode, 400);

  // The deep-linked note: its sender and recipient only.
  assert.equal((await devon.inject({ method: 'GET', url: `/api/v1/messages/${id}` })).json().text, 'hi you');
  const other = await app(r, P('secret'));
  assert.equal((await other.inject({ method: 'GET', url: `/api/v1/messages/${id}` })).statusCode, 404);
  res = await devon.inject({ method: 'POST', url: `/api/v1/messages/${id}/reply`, payload: { kind: 'heart' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((await vida.inject({ method: 'POST', url: `/api/v1/messages/${id}/reply`, payload: { kind: 'heart' } })).statusCode, 404, 'the sender cannot answer their own note');

  const thread = (await vida.inject({ method: 'GET', url: '/api/v1/messages?with=devon' })).json().messages;
  assert.equal(thread.length, 2);
  assert.equal((await vida.inject({ method: 'GET', url: '/api/v1/messages?with=secret' })).statusCode, 404);

  // No-device is a 409 with the sentence the card shows.
  const r2 = rig({ devices: {} });
  const d2 = await app(r2, P('devon'));
  res = await d2.inject({ method: 'POST', url: '/api/v1/people/vida/message', payload: { kind: 'love' } });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().reason, 'Vida hasn’t enabled notifications in CasaHub.');

  // The admin log: who, when, result — never the words.
  assert.equal((await vida.inject({ method: 'GET', url: '/api/v1/messages/log' })).statusCode, 404, 'member has no audit surface');
  const log = (await devon.inject({ method: 'GET', url: '/api/v1/messages/log' })).json().log;
  assert.ok(log.length >= 2);
  for (const row of log) { assert.equal('body' in row, false); assert.ok(row.sender && row.recipient && row.ts && row.result); }
  // ...and the audit trail carries kind and result, never the text.
  assert.ok(vida.audits.length > 0);
  for (const a of [...vida.audits, ...devon.audits]) assert.doesNotMatch(JSON.stringify(a), /hi you/);

  res = await vida.inject({ method: 'PUT', url: '/api/v1/messages/mute', payload: { person: 'devon', muted: true } });
  assert.equal(res.statusCode, 200);
  assert.equal((await vida.inject({ method: 'PUT', url: '/api/v1/messages/mute', payload: { person: 'secret', muted: true } })).statusCode, 404);
  for (const a of [vida, devon, guest, other, d2]) await a.close();
});

test('card markup: inbox, reply buttons, composer', () => {
  const peers = [{ key: 'vida', can: true, why: null, devices: true, muted: false }];
  const ms = { meta: { peers, emoji: LOVE_EMOJI, max_len: 140 }, open: 'vida', draft: 'hey', thread: [{ id: 1, mine: true, text: 'hi', ts: Date.now(), result: 'sent' }] };
  const vida = { key: 'vida', name: 'Vida Wolff' };
  const html = V.loveHtml(vida, ms, null);
  assert.match(html, /data-msg-love="vida"/);
  assert.match(html, /data-msg-emoji="🫶"/);
  assert.match(html, /maxlength="140"/);
  assert.match(html, /Ask Vida to check in/);
  assert.match(html, /Mute notes from Vida/);
  assert.doesNotMatch(html, /Where are you|Call me|Pick me up/, 'nothing practical');
  const note = { id: 5, from: 'vida', mine: false, kind: 'checkin', text: 'Vida would love…', ts: Date.now() };
  assert.match(V.inboxHtml(note, vida, {}), /data-msg-reply="okay"/);
  assert.match(V.inboxHtml({ ...note, kind: 'love' }, vida, {}), /data-msg-reply="heart"/);
  assert.match(V.inboxHtml({ ...note, answered_ms: 1 }, vida, {}), /You told them you’re okay/);
  assert.equal(V.inboxHtml({ ...note, mine: true }, vida, {}), '');
  assert.equal(V.inboxHtml(note, { key: 'devon', name: 'Devon' }, {}), '', 'only on the sender’s own card');
  assert.match(V.loveHtml(vida, { meta: { peers } }, null).replace(/\s+/g, ' '), /<button class="map-pill msg-main msg-big" data-msg-love/);
  assert.equal(V.noteIdOf('map/vida/msg/12'), 12);
  assert.equal(V.noteIdOf('map/vida'), null);
  assert.match(V.loveHtml(vida, { meta: { peers }, err: { key: 'vida', msg: 'Vida hasn’t enabled notifications in CasaHub.' } }, null), /role="alert">Vida hasn’t enabled/);
});

test('preview: the proposed "Thinking of you" is exactly what is sent and received', async () => {
  const r = rig();
  const text = r.messages.propose('devon', 'vida');
  assert.equal(Messages.isLoveText(text), true, text);
  const out = await r.messages.send('devon', 'admin', 'vida', { kind: 'love', text });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.message.body, text);
  assert.equal(r.pushes.at(-1).payload.aps.alert.body, text, 'the recipient’s push carries the previewed text unchanged');
});

test('preview: shuffle always changes the note; every proposal is valid', () => {
  const r = rig();
  let cur = r.messages.propose('devon', 'vida');
  for (let i = 0; i < 60; i++) {
    const next = r.messages.propose('devon', 'vida', cur);
    assert.notEqual(next, cur);
    assert.equal(Messages.isLoveText(next), true, next);
    cur = next;
  }
});

test('preview: arbitrary or malformed love text is refused (no spam through the love kind)', async () => {
  const r = rig();
  for (const text of ['buy crypto now', '💕', '💕💕💕💕', '💕💕', `${SWEET_LINES[0]}💕🥰`, `${SWEET_LINES[0]} 💕💕 extra`, 'Hi 💕🥰', 5, null]) {
    const out = await r.messages.send('devon', 'admin', 'vida', { kind: 'love', text });
    if (text === '💕💕') continue; // same heart twice is not a burst we make
    assert.equal(out.ok, false, String(text));
    assert.equal(out.error, 'bad_love', String(text));
  }
  assert.equal(r.pushes.length, 0);
  assert.equal(Messages.isLoveText('Miss you! 💕🥰'), true);
  assert.equal(Messages.isLoveText('💕🥰🌹'), true);
  assert.equal(Messages.isLoveText('❤️☀️'), true);
  assert.equal(Messages.isLoveText('💕💕'), false);
});

test('preview: the card shows the upcoming message on the button and "Sent:" after', () => {
  const peers = [{ key: 'vida', can: true, why: null, devices: true, muted: false }];
  const ms = { meta: { peers, emoji: LOVE_EMOJI, max_len: MAX_TEXT }, prop: { key: 'vida', text: 'Miss you! 💕🥰' }, sent: { key: 'vida', text: 'Sending you a hug 🌸✨' } };
  const html = V.loveHtml({ key: 'vida', name: 'Vida Wolff' }, ms, null);
  assert.match(html, /msg-prev">Miss you! 💕🥰</);
  assert.match(html, /data-msg-shuffle="vida"/);
  assert.match(html, /Sent: <q>Sending you a hug 🌸✨<\/q>/);
  const none = V.loveHtml({ key: 'vida', name: 'Vida Wolff' }, { ...ms, prop: null }, null);
  assert.match(none, /data-msg-love="vida"[^>]*disabled/, 'nothing to send until a message is shown');
});
