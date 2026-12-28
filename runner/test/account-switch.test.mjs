/*
 * Which account a session's process runs on (Devon, 2026-12-04): a new
 * session picks by room left; after that it is STICKY (a move re-reads its
 * whole context uncached) and moves only when its account is at its limit,
 * at once, instead of waiting hours for the reset.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountBook } from '../src/accounts.mjs';
import { SWITCH_DELAY_MS, SWITCH_TEXT } from '../src/autoresume.mjs';
import { Runner } from '../src/runner.mjs';
import { parseConfig } from '../src/config.mjs';
import { defaultScript, fakeSdk, fakeZ, limitTurn } from './fake-sdk.mjs';

const SID = '55555555-5555-4555-8555-555555555555';
const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);
const tok = (c) => 'sk-ant-oat01-' + c.repeat(40);
const TOKENS = { personal: tok('P'), work: tok('W') };
const R_PERSONAL = T0 / 1000 + 3 * 86_400;   // both weeks reset days away (neither about to be lost)
const R_WORK = T0 / 1000 + 4 * 86_400 + 3600;
const R5 = T0 / 1000 + 2 * 3600;             // the 5-hour window resets in two hours
const win = (u7, r7, u5 = 0.1) => ({ five_hour: { utilization: u5, resetsAt: R5, status: 'allowed' }, seven_day: { utilization: u7, resetsAt: r7, status: 'allowed' } });
const until = async (p, ms = 4000, what = 'condition') => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)); } };

async function makeRunner({ now, usage, limitOn = null }) {
  const root = mkdtempSync(join(tmpdir(), 'casa-runner-sw-'));
  const proj = join(root, 'proj');
  mkdirSync(proj);
  const config = parseConfig(JSON.stringify({
    runner: 'homepc', account: 'personal', machine: 'TEST', casa: 'wss://example.invalid/', secretFile: '/dev/null',
    accounts: [{ name: 'personal', tokenFile: '/p' }, { name: 'work', tokenFile: '/w' }],
    configDir: join(root, 'cfg'), teams: false, projects: [{ name: 'proj', path: proj }],
    accountStateFile: join(root, 'accounts-state.json'),
  }));
  const st = { limitOn };
  const sdk = fakeSdk({
    script: async function* (msg, options, interrupted) {
      const acct = options.env.CLAUDE_CODE_OAUTH_TOKEN === TOKENS.work ? 'work' : 'personal';
      if (st.limitOn === acct) { st.limitOn = null; yield* limitTurn(R5); return; }
      yield* defaultScript(msg, options, interrupted);
    },
  });
  const link = new EventEmitter();
  link.durable = []; link.sent = [];
  link.sendDurable = (f) => link.durable.push(f);
  link.send = (f) => link.sent.push(f);
  const r = new Runner({
    config, sdk, z: fakeZ, link, readToken: (n = 'personal') => TOKENS[n], log: () => {}, now, random: () => 0,
    parentEnv: { PATH: process.env.PATH, HOME: root },
    probeAccount: async (n) => usage[n],
  });
  link.emit('ready', { type: 'welcome', features: ['scan1', 'accounts1'] });
  for (const n of ['personal', 'work']) await r.book.evaluate(n);   // both checked, fresh
  const req = async (op, args) => {
    const rid = Math.random().toString(36).slice(2);
    link.emit('frame', { type: 'req', rid, op, args });
    await until(() => link.sent.find((f) => f.rid === rid), 4000, `reply to ${op}`);
    return link.sent.find((f) => f.rid === rid);
  };
  const events = (k) => link.durable.filter((f) => f.type === 'ev' && f.sid === SID && f.e.k === k).map((f) => f.e);
  const tokenOf = () => sdk.calls.queries.at(-1).options.env.CLAUDE_CODE_OAUTH_TOKEN;
  return { r, sdk, req, events, tokenOf, proj, st };
}

const start = (h) => h.req('start', { sid: SID, project: 'proj', mode: 'acceptEdits', content: [{ type: 'text', text: 'go' }] });
const send = (h, text) => h.req('send', { sid: SID, cwd: h.proj, mode: 'acceptEdits', content: [{ type: 'text', text }], from: 'devon' });

test('a new phone session takes the account with the most room, then STAYS on it when the other gets roomier', async () => {
  let clock = T0;
  const h = await makeRunner({ now: () => clock, usage: { personal: win(0.85, R_PERSONAL), work: win(0.30, R_WORK) } });
  assert.equal((await start(h)).ok, true);
  await until(() => h.r.live(SID)?.status === 'idle');
  assert.equal(h.tokenOf(), TOKENS.work, 'not the default: work has more room');
  // Work fills up, personal resets: still no move while work has room.
  h.r.book.note('personal', win(0.05, R_PERSONAL));
  h.r.book.note('work', win(0.90, R_WORK));
  h.r.live(SID).close('idle');
  await until(() => !h.r.sessions.has(SID));
  assert.equal((await send(h, 'more')).ok, true);
  await until(() => h.r.live(SID)?.status === 'idle');
  assert.equal(h.sdk.calls.queries.at(-1).options.resume, SID);
  assert.equal(h.tokenOf(), TOKENS.work, 'sticky: a move would re-read the whole context');
  assert.ok(!h.events('note').some((e) => /Continuing on the/.test(e.text)));
  h.r.live(SID)?.close();
});

test('a session that hits its limit carries on at once on the other account, with the same transcript', async () => {
  let clock = T0;
  const h = await makeRunner({ now: () => clock, usage: { personal: win(0.85, R_PERSONAL), work: win(0.30, R_WORK) }, limitOn: 'work' });
  await start(h);
  await until(() => h.events('autoresume').length === 1, 4000, 'autoresume frame');
  const ar = h.events('autoresume')[0];
  assert.equal(ar.state, 'scheduled');
  assert.match(ar.why, /limit was hit on the work account; continuing on personal now/);
  assert.ok(ar.due <= clock + 2 * SWITCH_DELAY_MS, 'not at the reset, two hours away');
  assert.equal(h.r.book.limitOf('work').key, 'five_hour', 'the limit is on the book even without a windows reading');
  clock += 2 * SWITCH_DELAY_MS;
  assert.deepEqual(await h.r.resumer.tick(), [SID]);
  await until(() => h.r.live(SID)?.status === 'idle', 4000, 'resumed turn');
  const q = h.sdk.calls.queries.at(-1).options;
  assert.equal(q.resume, SID, 'the same conversation');
  assert.equal(q.env.CLAUDE_CODE_OAUTH_TOKEN, TOKENS.personal);
  assert.equal(h.events('user').at(-1).text, SWITCH_TEXT);
  assert.ok(h.events('note').some((e) => /Continuing on the personal account \(was work\)/.test(e.text)));
  // And it stays on personal afterwards, even once work's window has reset.
  clock = R5 * 1000 + 60_000;
  h.r.book.note('work', win(0.30, R_WORK));
  h.r.book.note('personal', win(0.86, R_PERSONAL));
  h.r.live(SID).close('idle');
  await until(() => !h.r.sessions.has(SID));
  await send(h, 'next');
  await until(() => h.r.live(SID)?.status === 'idle');
  assert.equal(h.tokenOf(), TOKENS.personal);
  h.r.live(SID)?.close();
});

test('a pin picks where sessions start, but a session at the pinned account\'s limit still carries on elsewhere (2026-12-10)', async () => {
  let clock = T0;
  const h = await makeRunner({ now: () => clock, usage: { personal: win(0.85, R_PERSONAL), work: win(0.30, R_WORK) }, limitOn: 'personal' });
  h.r.book.setMode('personal');
  await start(h);
  assert.equal(h.sdk.calls.queries[0].options.env.CLAUDE_CODE_OAUTH_TOKEN, TOKENS.personal, 'the pin: personal, though work has more room');
  await until(() => h.events('autoresume').length === 1, 4000, 'autoresume frame');
  const ar = h.events('autoresume')[0];
  assert.match(ar.why, /limit was hit on the personal account; continuing on work now/, 'not parked until personal resets');
  clock += 2 * SWITCH_DELAY_MS;
  assert.deepEqual(await h.r.resumer.tick(), [SID]);
  await until(() => h.r.live(SID)?.status === 'idle', 4000, 'resumed turn');
  assert.equal(h.tokenOf(), TOKENS.work);
  assert.ok(h.events('note').some((e) => /Continuing on the work account \(was personal\): pinned to personal, which is at its limit/.test(e.text)));
  h.r.live(SID)?.close();
});

test('a live idle process on a limited account is replaced when Devon writes, not pushed into', async () => {
  let clock = T0;
  const h = await makeRunner({ now: () => clock, usage: { personal: win(0.85, R_PERSONAL), work: win(0.30, R_WORK) }, limitOn: 'work' });
  await start(h);
  await until(() => h.r.resumer.has(SID));
  const first = h.r.live(SID);
  assert.ok(first, 'still alive between turns');
  await send(h, 'carry on');
  await until(() => h.r.live(SID) && h.r.live(SID) !== first && h.r.live(SID).status === 'idle', 4000, 'relaunch');
  assert.equal(h.tokenOf(), TOKENS.personal);
  assert.equal(first.closed, true);
  h.r.live(SID)?.close();
});

test('both accounts at their limit: it waits, and for the FIRST reset', async () => {
  let clock = T0;
  const h = await makeRunner({ now: () => clock, usage: { personal: win(0.85, R_PERSONAL), work: win(0.30, R_WORK) }, limitOn: 'work' });
  h.r.book.noteLimit('personal', { resetsAt: R5 + 3600, type: 'five_hour' });
  await start(h);
  await until(() => h.r.resumer.has(SID));
  assert.equal(h.events('autoresume')[0].at, R5 * 1000, 'no switch: scheduled for work\'s own reset');
  h.r.live(SID)?.close();
});

test('book: a refusal stays a limit when the reading goes stale; pickNow skips that account', () => {
  let t = T0;
  const b = new AccountBook({
    accounts: [{ name: 'personal', tokenFile: '/p' }, { name: 'work', tokenFile: '/w' }], def: 'personal',
    readToken: (n) => TOKENS[n], now: () => t,
  });
  b.note('personal', { seven_day: win(0.20, R_PERSONAL).seven_day });   // no 5-hour window
  b.note('work', win(0.10, R_WORK));
  assert.equal(b.pickNow().account, 'work');
  b.noteLimit('work', { resetsAt: R5, type: 'five_hour' });
  assert.equal(b.atLimit('work'), true);
  assert.equal(b.pickNow().account, 'personal');
  t += 60 * 60_000;   // an hour later: stale numbers, but the window has not reset
  assert.equal(b.limitOf('work').key, 'five_hour');
  assert.match(b.evaluateNow('work').why, /at its 5-hour limit until/);
  t = R5 * 1000 + 1;
  assert.equal(b.limitOf('work'), null, 'the reset passed');
});

// ------------------------------------------- 2026-12-04: the two gaps ---

test('gap 1: every account is checked once at start-up, and again when its token file appears', async () => {
  let clock = T0;
  const tokens = { work: TOKENS.work };   // personal has no token on this PC yet
  const probes = [];
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const b = new AccountBook({
    accounts: [{ name: 'work', tokenFile: '/w' }, { name: 'personal', tokenFile: '/p' }],
    readToken: (n) => { if (!tokens[n]) throw enoent(); return tokens[n]; },
    now: () => clock, log: () => {},
    probe: async (n) => { probes.push(n); return n === 'work' ? win(0.6, R_WORK) : win(0.1, R_PERSONAL); },
  });
  assert.deepEqual(await b.checkAccounts(), ['work'], 'start-up: the account with a token is checked');
  assert.equal(b.evaluateNow('personal').why, 'has no token on this PC');
  assert.deepEqual(await b.checkAccounts(), [], 'nothing changed: no probe');
  clock += 60_000;
  tokens.personal = TOKENS.personal;   // Devon puts the token on the PC
  assert.deepEqual(await b.checkAccounts(), ['personal'], 'the new token is checked at once, not at the next launch');
  assert.equal(b.pickNow().account, 'personal', 'and it gets work: its unused week must be burned faster than work\'s');
  // A changed token drops its old numbers and is re-checked.
  tokens.work = tok('X');
  clock += 60_000;
  assert.deepEqual(await b.checkAccounts(), ['work']);
  assert.deepEqual(probes, ['work', 'personal', 'work']);
  // Within the per-hour cap: a third change inside the hour is not probed again.
  tokens.work = tok('Y'); await b.checkAccounts();
  tokens.work = tok('Z'); await b.checkAccounts();
  assert.equal(probes.filter((n) => n === 'work').length, 2);
});

test('gap 1: the runner checks every unchecked account when casa welcomes it (no default: config order irrelevant)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'casa-runner-sw-'));
  const config = parseConfig(JSON.stringify({
    runner: 'workpc', machine: 'TEST', casa: 'wss://example.invalid/', secretFile: '/dev/null',
    accounts: [{ name: 'work', tokenFile: '/w' }, { name: 'personal', tokenFile: '/p' }],
    configDir: join(root, 'cfg'), teams: false, projects: [{ name: 'proj', path: root }],
  }));
  const link = new EventEmitter();
  link.durable = []; link.sent = []; link.sendDurable = (f) => link.durable.push(f); link.send = (f) => link.sent.push(f);
  const probed = [];
  const r = new Runner({
    config, sdk: fakeSdk({}), z: fakeZ, link, readToken: (n) => TOKENS[n], log: () => {}, now: () => T0,
    parentEnv: { PATH: process.env.PATH, HOME: root },
    probeAccount: async (n) => { probed.push(n); return n === 'work' ? win(0.3, R_WORK) : win(0.2, R_PERSONAL); },
  });
  link.emit('ready', { type: 'welcome', features: ['accounts1'] });
  await until(() => r.book.fp.has('work') && r.book.fp.has('personal'), 4000, 'both checked');
  assert.deepEqual(probed.sort(), ['personal', 'work']);
  assert.equal(r.book.summary().accounts.every((a) => a.checked), true);
});

test('gap 2: a session WAITING for its reset moves as soon as another account has room (re-checked each minute)', async () => {
  let clock = T0;
  const h = await makeRunner({ now: () => clock, usage: { personal: win(0.85, R_PERSONAL), work: win(0.30, R_WORK) }, limitOn: 'work' });
  // Personal is at its own 5-hour limit when work hits its limit: nowhere to go, so it waits.
  h.r.book.noteLimit('personal', { resetsAt: R5 + 1800, type: 'five_hour' });
  await start(h);
  await until(() => h.r.resumer.has(SID));
  const e = h.r.resumer.get(SID);
  assert.equal(e.state, 'scheduled');
  assert.equal(e.switchTo, undefined, 'no account has room: it waits for the reset');
  assert.ok(e.due > clock + 3600_000);
  // A minute later: still nowhere, still waiting.
  clock += 61_000;
  assert.deepEqual(await h.r.resumer.tick(), []);
  assert.equal(h.r.resumer.get(SID).switchTo, undefined);
  // Personal's limit turns out to be over (a fresh reading with room): the next re-check moves it NOW.
  h.r.book.note('personal', win(0.5, R_PERSONAL));
  clock += 30_000;
  assert.deepEqual(await h.r.resumer.tick(), [], 'inside the minute: not re-checked yet');
  clock += 31_000;
  assert.deepEqual(await h.r.resumer.tick(), [SID]);
  await until(() => h.r.live(SID)?.status === 'idle', 4000, 'resumed turn');
  const q = h.sdk.calls.queries.at(-1).options;
  assert.equal(q.resume, SID);
  assert.equal(q.env.CLAUDE_CODE_OAUTH_TOKEN, TOKENS.personal);
  assert.equal(h.events('user').at(-1).text, SWITCH_TEXT);
  assert.ok(h.events('autoresume').some((f) => /personal has room now; continuing there instead of waiting/.test(f.why ?? '')));
  assert.equal(h.r.resumer.recent(SID), 1, 'counted against the cap');
  h.r.live(SID)?.close();
});

test('gap 2: a waiting session is not moved onto an account whose usage is unknown, nor past the cap', async () => {
  let clock = T0;
  const h = await makeRunner({ now: () => clock, usage: { personal: win(0.85, R_PERSONAL), work: win(0.30, R_WORK) }, limitOn: 'work' });
  h.r.book.noteLimit('personal', { resetsAt: R5 + 1800, type: 'five_hour' });
  await start(h);
  await until(() => h.r.resumer.has(SID));
  // Personal's limit has passed but its numbers are stale (unknown): not a known room, no move.
  clock = (R5 + 1800) * 1000 + 1000;
  h.r.book.usage.set('personal', { windows: { seven_day: win(0.5, R_PERSONAL).seven_day }, at: clock - 2 * 3600_000 });
  h.r.book.probes.set('personal', [clock, clock]);   // checks capped this hour: it stays unknown
  h.r.book.probes.set('work', [clock, clock]);
  h.r.resumer.get(SID).due = clock + 3600_000;          // its own reset still ahead in this scenario
  h.r.book.noteLimit('work', { resetsAt: clock / 1000 + 3600, type: 'five_hour' });
  await h.r.resumer.tick();
  assert.equal(h.r.resumer.get(SID).switchTo, undefined, 'unknown usage is not room for a move');
  // At the cap, never moved by the re-check either.
  h.r.book.note('personal', win(0.5, R_PERSONAL));
  h.r.resumer.history.set(SID, [clock, clock, clock]);
  clock += 61_000;
  await h.r.resumer.tick();
  assert.equal(h.r.resumer.get(SID).switchTo, undefined);
  h.r.live(SID)?.close();
});
