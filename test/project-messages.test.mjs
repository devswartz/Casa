/*
 * Project managers messaging each other (message_project, runner team.mjs):
 * the Petersen app manager on Work PC asks the Drawing Automation manager
 * about the SolidWorks engine. casa routes by project name across every
 * runner and delivers into the target manager's chat exactly as an agent's
 * send: labelled "From <project> manager", no reply owed, no push. Offline
 * targets queue (and wake). Unknown or ambiguous names answer with the names.
 * A pair stops after XP_PAIR_MAX messages in a rolling XP_PAIR_WINDOW_MS (or until Devon writes).
 *
 * FAKE RUNNERS over a real WebSocket. Synthetic data only.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, XP_PAIR_MAX, XP_PAIR_WINDOW_MS, authenticateRunner, parseRunners, parseWake, secretHash } from '../dist/claude.js';

const SECRETS = { ct105: 'c'.repeat(48), workpc: 'w'.repeat(48), homepc: 'h'.repeat(48) };
const ENTRIES = Object.entries(SECRETS).map(([id, s]) => `${id}:${id === 'ct105' ? 'personal' : 'work'}:${secretHash(s)}`).join(',');
const MACHINE = { ct105: 'HomeLab', workpc: 'Work PC', homepc: 'Home PC' };
const PROJECTS = { ct105: ['casa', 'Notes'], workpc: ['Petersen app', 'Drawing Automation', 'Notes'], homepc: ['Games'] };
const WAKE = 'homepc:08B4D2EC4F28:192.168.12.255:192.168.12.179:ct105';
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const pause = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const closers = [];
after(() => { for (const c of closers) c(); });

async function setup() {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-xproj-')));
  const audits = [];
  const pushed = [];
  const push = { configured: () => true, chatDonePref: () => true, devicesFor: () => ['tok1'], send: async (_t, p) => { pushed.push(p); return { status: 200, body: '' }; } };
  const { entries } = parseRunners(ENTRIES);
  const hub = new ClaudeHub(store, entries, { push, audit: { log: (e) => audits.push(e) }, log: () => {}, signingSecret: 's3cret', wake: parseWake(WAKE, entries.map((e) => e.id)).entries, wakeTimeoutMs: 60_000 });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (!a.ok) { ws.close(); return; } hub.attachRunner(ws, a.entry, '127.0.0.1'); });
  await new Promise((r) => wss.on('listening', r));
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); });
  return { hub, store, audits, pushed, url: `ws://127.0.0.1:${wss.address().port}` };
}

async function runner(h, id, { features = ['team1', 'accounts1', 'wake1', 'xproj1'] } = {}) {
  const ws = new WebSocket(h.url, { headers: { Authorization: `Bearer casarun1.${id}.${SECRETS[id]}` } });
  const got = [];
  ws.on('message', (b) => {
    const f = JSON.parse(String(b));
    got.push(f);
    if (f.type === 'req') ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: true, data: f.op === 'wake' ? { mac: 'x', bytes: 102, sent: [] } : { ok: true } }));
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: id, account: id === 'ct105' ? 'personal' : 'work', machine: MACHINE[id], platform: 'linux', projects: PROJECTS[id].map((name) => ({ name, path: `/p/${name}` })), models: [], commands: [], live: [], features }));
  await until(() => got.some((f) => f.type === 'welcome'));
  closers.push(() => ws.terminate());
  const frame = (f) => ws.send(JSON.stringify(f));
  /** message_project as the runner sends it; resolves with casa's project_msg_result. */
  const msg = async (sid, project, text) => {
    const fid = `xp-${Math.random()}`;
    frame({ type: 'project_msg', id: fid, sid, project, text, ts: Date.now() });
    await until(() => got.some((f) => f.type === 'project_msg_result' && f.id === fid));
    assert.ok(got.some((f) => f.type === 'ack' && [].concat(f.ids ?? f.id).includes(fid)), 'acked, so the outbox drops it');
    return got.find((f) => f.type === 'project_msg_result' && f.id === fid);
  };
  const ev = async (sid, e) => {
    const eid = `e-${Math.random()}`;
    frame({ type: 'ev', id: eid, sid, ts: Date.now(), e });
    await until(() => got.some((f) => f.type === 'ack' && [].concat(f.ids ?? f.id).includes(eid)));
  };
  const sends = () => got.filter((f) => f.type === 'req' && f.op === 'send');
  return { ws, got, frame, msg, ev, sends };
}

const mgr = (h, runnerId, project) => h.hub.start({ runner: runnerId, project, text: `lead ${project}`, owner: 'devon', manager: true });
const users = (h, sid) => h.store.events(sid).filter((x) => x.e.k === 'user').map((x) => x.e);
const textOf = (f) => f.args.content.filter((b) => b.type === 'text').map((b) => b.text).join('');

test('ROUTING: a name resolves case-insensitively across runners; the message lands labelled as the sender manager, with a reply header, audited', async () => {
  const h = await setup();
  const work = await runner(h, 'workpc');
  const lab = await runner(h, 'ct105');
  const pet = await mgr(h, 'workpc', 'Petersen app');
  const casa = await mgr(h, 'ct105', 'casa');

  const r = await work.msg(pet.id, 'CASA', 'Does casa expose the SolidWorks queue?');
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.data, { delivered: true, to: 'casa (HomeLab)' });
  const sent = lab.sends().at(-1);
  assert.equal(sent.args.sid, casa.id);
  assert.equal(sent.args.from, 'agent', 'not Devon\'s words: no reply owed');
  const body = textOf(sent);
  assert.match(body.split('\n')[0], /^\[From the Petersen app manager \(Work PC\); answer with message_project\(\{project: "Petersen app"\}\) if it needs one\.\]$/);
  assert.match(body, /\n\nDoes casa expose the SolidWorks queue\?$/);
  const u = users(h, casa.id).at(-1);
  assert.equal(u.agent, 'Petersen app manager', 'the chat shows "From Petersen app manager"');
  assert.equal(u.xp, true);
  const a = h.audits.filter((x) => x.method === 'claude.project_message');
  assert.equal(a.length, 1);
  assert.deepEqual([a[0].user, a[0].target, a[0].decision, a[0].reason], ['Petersen app manager', casa.id, 'allow', 'delivered']);

  // The reply goes back the same way.
  const back = await lab.msg(casa.id, 'petersen APP', 'No; it is on Work PC only.');
  assert.equal(back.ok, true, back.error);
  assert.equal(work.sends().at(-1).args.sid, pet.id);
  assert.equal(users(h, pet.id).at(-1).agent, 'casa manager');
});

test('NO DEBT, NO PUSH: the receiving manager\'s reply and its finished turn push nothing; Devon\'s own message still does', async () => {
  const h = await setup();
  const work = await runner(h, 'workpc');
  const pet = await mgr(h, 'workpc', 'Petersen app');
  const draw = await mgr(h, 'workpc', 'Drawing Automation');
  // Settle the managers' own first turns (Devon started them, so they owe and push).
  for (const s of [pet, draw]) { await work.ev(s.id, { k: 'text', text: 'on it' }); await work.ev(s.id, { k: 'turn', subtype: 'success', usage: {} }); }
  await pause();
  const before = h.pushed.length;

  assert.equal((await work.msg(pet.id, 'drawing automation', 'How does the engine export DXF?')).ok, true);
  await work.ev(draw.id, { k: 'text', text: 'It uses the DXF exporter in engine/export.' });
  await work.ev(draw.id, { k: 'turn', subtype: 'success', usage: {} });
  await pause();
  assert.equal(h.pushed.length, before, 'no push for a project-to-project exchange');

  // Devon writes: the same reply and turn end reach his phone as always.
  await h.hub.send(h.store.get(draw.id), { text: 'what did you tell them?', by: 'devon' });
  await work.ev(draw.id, { k: 'result', subtype: 'success' });
  await work.ev(draw.id, { k: 'text', text: 'The DXF exporter.' });
  await pause();
  assert.equal(h.pushed.length, before + 1);
});

test('OFFLINE: a target whose machine sleeps is queued (and woken); it delivers at the next hello', async () => {
  const h = await setup();
  const lab = await runner(h, 'ct105');
  const casa = await mgr(h, 'ct105', 'casa');
  let pc = await runner(h, 'homepc');
  const games = await mgr(h, 'homepc', 'Games');
  pc.ws.close();
  await until(() => !h.hub.online('homepc'));

  const r = await lab.msg(casa.id, 'games', 'Is the Minecraft bot still yours?');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.queued, true);
  assert.match(r.data.note, /Home PC is offline: the message is queued/);
  await until(() => lab.got.some((f) => f.type === 'req' && f.op === 'wake'));
  assert.equal(h.audits.find((x) => x.method === 'claude.project_message').reason, 'queued');

  pc = await runner(h, 'homepc');
  await until(() => pc.sends().length === 1);
  assert.equal(pc.sends()[0].args.sid, games.id);
  assert.match(textOf(pc.sends()[0]), /^\[From the casa manager \(HomeLab\)/);
});

test('NAMES: unknown, managerless and archived projects answer with the projects that have a manager; an ambiguous name lists name@machine; name@machine picks one', async () => {
  const h = await setup();
  const work = await runner(h, 'workpc');
  const lab = await runner(h, 'ct105');
  const pet = await mgr(h, 'workpc', 'Petersen app');
  const notesWork = await mgr(h, 'workpc', 'Notes');
  const notesLab = await mgr(h, 'ct105', 'Notes');
  const casa = await mgr(h, 'ct105', 'casa');

  let r = await work.msg(pet.id, 'Drawing Automation', 'hi');
  assert.equal(r.ok, false);
  assert.match(r.error, /^No project "Drawing Automation" with a manager\. Projects with a manager: /);
  for (const n of ['Notes@Work PC', 'Notes@HomeLab', 'casa']) assert.ok(r.error.includes(n), n);
  assert.ok(!r.error.includes('Petersen app'), 'not itself');
  assert.equal(work.sends().length + lab.sends().length, 0, 'no manager created, nothing sent');

  r = await work.msg(pet.id, 'notes', 'hi');
  assert.equal(r.ok, false);
  assert.equal(r.error, '"notes" is on several machines; name one: Notes@HomeLab, Notes@Work PC.');
  r = await work.msg(pet.id, 'notes@homelab', 'hi');
  assert.equal(r.ok, true, r.error);
  assert.equal(lab.sends().at(-1).args.sid, notesLab.id);
  r = await work.msg(pet.id, 'Notes@workpc', 'hi');
  assert.equal(work.sends().at(-1).args.sid, notesWork.id);

  h.store.update(casa.id, { archived: 1 });
  r = await work.msg(pet.id, 'casa', 'hi');
  assert.equal(r.ok, false);
  assert.match(r.error, /No project "casa" with a manager/);
  assert.ok(h.audits.filter((x) => x.method === 'claude.project_message' && x.decision === 'deny').length >= 3);

  // Only a top manager this runner owns may send.
  r = await lab.msg(pet.id, 'Notes@HomeLab', 'spoofed');
  assert.equal(r.ok, false);
  assert.match(r.error, /only a top manager/);
});

test(`LOOP GUARD: ${XP_PAIR_MAX} messages per pair (both ways) without Devon, then refused; Devon writing to either chat resets it; other pairs are unaffected`, async () => {
  const h = await setup();
  const work = await runner(h, 'workpc');
  const pet = await mgr(h, 'workpc', 'Petersen app');
  const draw = await mgr(h, 'workpc', 'Drawing Automation');
  const notes = await mgr(h, 'workpc', 'Notes');
  for (let i = 0; i < XP_PAIR_MAX; i++) {
    const [from, to] = i % 2 ? [draw, 'Petersen app'] : [pet, 'Drawing Automation'];
    assert.equal((await work.msg(from.id, to, `ping ${i}`)).ok, true, `message ${i}`);
  }
  const before = work.sends().length;
  let r = await work.msg(pet.id, 'Drawing Automation', 'one more');
  assert.equal(r.ok, false);
  assert.match(r.error, new RegExp(`^Refused: ${XP_PAIR_MAX} messages between Petersen app and Drawing Automation in the last 15 minutes .*try again in ~\\d+ min; or tell Devon what you need`));
  r = await work.msg(draw.id, 'Petersen app', 'the other way too');
  assert.equal(r.ok, false);
  assert.equal(work.sends().length, before, 'nothing delivered while tripped');
  assert.equal((await work.msg(pet.id, 'Notes', 'another pair')).ok, true);

  await h.hub.send(h.store.get(draw.id), { text: 'carry on', by: 'devon' });
  r = await work.msg(pet.id, 'Drawing Automation', 'after Devon');
  assert.equal(r.ok, true, r.error);
  void notes;
});

test('LOOP GUARD: the window rolls: after XP_PAIR_WINDOW_MS the pair may send again without Devon', async () => {
  const h = await setup();
  const work = await runner(h, 'workpc');
  const pet = await mgr(h, 'workpc', 'Petersen app');
  await mgr(h, 'workpc', 'Drawing Automation');
  const real = Date.now;
  let t = real();
  Date.now = () => t;
  try {
    for (let i = 0; i < XP_PAIR_MAX; i++) assert.equal((await work.msg(pet.id, 'Drawing Automation', `p${i}`)).ok, true);
    assert.equal((await work.msg(pet.id, 'Drawing Automation', 'x')).ok, false);
    t += XP_PAIR_WINDOW_MS + 1000;
    assert.equal((await work.msg(pet.id, 'Drawing Automation', 'later')).ok, true);
  } finally { Date.now = real; }
});

test('REPLAY: the same frame id twice (a lost ack) is delivered once and answered twice', async () => {
  const h = await setup();
  const work = await runner(h, 'workpc');
  const pet = await mgr(h, 'workpc', 'Petersen app');
  await mgr(h, 'workpc', 'Drawing Automation');
  const f = { type: 'project_msg', id: 'xp-fixed', sid: pet.id, project: 'Drawing Automation', text: 'once', ts: Date.now() };
  work.frame(f);
  work.frame(f);
  await until(() => work.got.filter((x) => x.type === 'project_msg_result' && x.id === 'xp-fixed').length === 2);
  assert.equal(work.sends().filter((s) => /once$/.test(textOf(s))).length, 1);
});
