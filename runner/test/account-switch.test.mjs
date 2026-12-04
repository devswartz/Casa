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
const R_PERSONAL = T0 / 1000 + 3 * 86_400;   // both weeks reset days away (no use-it-or-lose-it)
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
  b.note('personal', win(0.20, R_PERSONAL));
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
