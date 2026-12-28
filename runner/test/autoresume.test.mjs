/*
 * Auto-resume after a usage limit (src/autoresume.mjs): the scheduler on a
 * fake clock, then end to end through a real Runner and the scripted SDK.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoResume, CONTINUE_TEXT, RESUME_CAP, RESUME_JITTER_MS, RESUME_MARGIN_MS, RESUME_WINDOW_MS } from '../src/autoresume.mjs';
import { Runner } from '../src/runner.mjs';
import { parseConfig } from '../src/config.mjs';
import { TOKEN, defaultScript, fakeSdk, fakeZ, limitTurn } from './fake-sdk.mjs';

const SID = '44444444-4444-4444-8444-444444444444';
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const RESET_S = T0 / 1000 + 2 * 3600;   // two hours after T0
const CTX = { cwd: '/p', mode: 'bypassPermissions', model: 'm', account: 'personal', bare: false, team: false };

function book({ check = async () => ({ go: true }), resume = () => {}, statePath = null, cap, random = () => 0 } = {}) {
  const clock = { t: T0 };
  const events = [];
  const resumed = [];
  const ar = new AutoResume({
    statePath, cap, now: () => clock.t, random,
    emit: (sid, e) => events.push({ sid, ...e }),
    check: (e) => check(e),
    resume: (e) => { resume(e); resumed.push(e.sid); },
  });
  return { ar, clock, events, resumed };
}

test('a limit with a reset time is scheduled for the reset plus margin and jitter, and fires once then', async () => {
  const b = book({ random: () => 0.5 });
  const e = b.ar.limited(SID, { resetsAt: RESET_S, type: 'five_hour' }, CTX);
  assert.equal(e.state, 'scheduled');
  assert.equal(e.due, RESET_S * 1000 + RESUME_MARGIN_MS + RESUME_JITTER_MS / 2);
  assert.deepEqual(b.events.at(-1), { sid: SID, k: 'autoresume', state: 'scheduled', at: RESET_S * 1000, due: e.due, type: 'five_hour', count: 0, cap: RESUME_CAP });
  b.clock.t = RESET_S * 1000 + RESUME_MARGIN_MS;     // reset passed, jitter not yet
  assert.deepEqual(await b.ar.tick(), []);
  b.clock.t = e.due;
  assert.deepEqual(await b.ar.tick(), [SID]);
  assert.equal(b.events.at(-1).state, 'resumed');
  assert.equal(b.events.at(-1).count, 1);
  assert.equal(b.ar.has(SID), false);
  assert.deepEqual(await b.ar.tick(), [], 'once');
});

test('no reset time: shown as unknown, never scheduled, never guessed', async () => {
  const b = book();
  const e = b.ar.limited(SID, { resetsAt: null, type: null }, CTX);
  assert.equal(e.state, 'unknown');
  assert.equal(b.events.at(-1).state, 'unknown');
  assert.equal(b.events.at(-1).at, null);
  assert.match(b.events.at(-1).why, /no reset time/);
  b.clock.t += 30 * 86_400_000;
  assert.deepEqual(await b.ar.tick(), []);
  assert.equal(b.resumed.length, 0);
});

test('the cap: after N auto-resumes in 24 h the next limit is shown as capped, not scheduled; a day later it schedules again', async () => {
  const b = book({ cap: 2 });
  for (let i = 0; i < 2; i += 1) {
    const e = b.ar.limited(SID, { resetsAt: b.clock.t / 1000 + 60 }, CTX);
    b.clock.t = e.due;
    assert.deepEqual(await b.ar.tick(), [SID]);
  }
  const e = b.ar.limited(SID, { resetsAt: b.clock.t / 1000 + 60 }, CTX);
  assert.equal(e.state, 'capped');
  assert.equal(b.events.at(-1).state, 'capped');
  assert.match(b.events.at(-1).why, /2 times in 24 hours/);
  b.clock.t += 3600_000;
  assert.deepEqual(await b.ar.tick(), [], 'a capped session is not resumed');
  b.clock.t = T0 + RESUME_WINDOW_MS + 3 * 3600_000;
  assert.equal(b.ar.limited(SID, { resetsAt: b.clock.t / 1000 + 60 }, CTX).state, 'scheduled');
});

test('a resume that hits the limit again is rescheduled to the new reset (counted, not looped)', async () => {
  const b = book();
  let e = b.ar.limited(SID, { resetsAt: RESET_S }, CTX);
  b.clock.t = e.due;
  await b.ar.tick();
  // The resumed turn was refused again: the session reports the next reset.
  e = b.ar.limited(SID, { resetsAt: RESET_S + 5 * 3600 }, CTX);
  assert.equal(e.state, 'scheduled');
  assert.equal(b.events.at(-1).count, 1);
  b.clock.t = e.due - 1;
  assert.deepEqual(await b.ar.tick(), []);
  b.clock.t = e.due;
  assert.deepEqual(await b.ar.tick(), [SID]);
  assert.equal(b.events.at(-1).count, 2);
});

test('the check: skip clears visibly; later moves the due time; wait leaves it; a failed resume is an error on the stream', async () => {
  let answer = { skip: 'it was archived' };
  const b = book({ check: async () => answer });
  let e = b.ar.limited(SID, { resetsAt: RESET_S }, CTX);
  b.clock.t = e.due;
  assert.deepEqual(await b.ar.tick(), []);
  assert.deepEqual([b.events.at(-1).state, b.events.at(-1).why], ['off', 'it was archived']);
  assert.equal(b.ar.has(SID), false);

  answer = { later: RESET_S * 1000 + 7 * 86_400_000, why: 'week used' };
  e = b.ar.limited(SID, { resetsAt: RESET_S }, CTX);
  b.clock.t = e.due;
  assert.deepEqual(await b.ar.tick(), []);
  assert.equal(b.ar.get(SID).due, answer.later + RESUME_MARGIN_MS);
  assert.deepEqual([b.events.at(-1).state, b.events.at(-1).why], ['scheduled', 'week used']);

  answer = { wait: 'updating' };
  b.clock.t = b.ar.get(SID).due;
  const n = b.events.length;
  assert.deepEqual(await b.ar.tick(), []);
  assert.equal(b.ar.get(SID).state, 'scheduled');
  assert.equal(b.events.length, n, 'a wait says nothing; the next tick tries again');

  answer = { go: true };
  const bad = book({ resume: () => { throw new Error('session already running'); } });
  e = bad.ar.limited(SID, { resetsAt: RESET_S }, CTX);
  bad.clock.t = e.due;
  assert.deepEqual(await bad.ar.tick(), []);
  assert.equal(bad.events.at(-2).k, 'note');
  assert.equal(bad.events.at(-2).level, 'error');
  assert.equal(bad.events.at(-1).state, 'off');
});

test('state survives a restart: the schedule and the 24 h count', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-resume-'));
  const statePath = join(dir, 'resume-state.json');
  const a = book({ statePath, cap: 2 });
  let e = a.ar.limited(SID, { resetsAt: RESET_S }, CTX);
  a.clock.t = e.due;
  await a.ar.tick();
  e = a.ar.limited(SID, { resetsAt: RESET_S + 3600 }, CTX);
  const b = book({ statePath, cap: 2 });
  assert.deepEqual(b.ar.get(SID), e);
  b.clock.t = e.due;
  assert.deepEqual(await b.ar.tick(), [SID]);
  assert.equal(b.ar.limited(SID, { resetsAt: RESET_S + 7200 }, CTX).state, 'capped', 'the count came through the restart');
});

// ------------------------------------------------------- through a Runner ---

function makeRunner({ now }) {
  const root = mkdtempSync(join(tmpdir(), 'casa-runner-ar-'));
  const proj = join(root, 'proj');
  mkdirSync(proj);
  const config = parseConfig(JSON.stringify({
    runner: 'ct105', account: 'personal', machine: 'TEST', casa: 'wss://example.invalid/api/v1/claude/runner',
    secretFile: '/dev/null', tokenFile: '/dev/null', configDir: join(root, 'cfg'), teams: false,
    projects: [{ name: 'proj', path: proj }],
  }));
  let limitNext = true;
  const sdk = fakeSdk({
    script: async function* (msg, options, interrupted) {
      if (limitNext) { limitNext = false; yield* limitTurn(RESET_S); return; }
      yield* defaultScript(msg, options, interrupted);
    },
  });
  const link = new EventEmitter();
  link.durable = []; link.sent = [];
  link.sendDurable = (f) => link.durable.push(f);
  link.send = (f) => link.sent.push(f);
  const r = new Runner({ config, sdk, z: fakeZ, link, readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: () => {}, now, random: () => 0 });
  const req = async (op, args) => {
    const rid = Math.random().toString(36).slice(2);
    link.emit('frame', { type: 'req', rid, op, args });
    await until(() => link.sent.find((f) => f.rid === rid));
    return link.sent.find((f) => f.rid === rid);
  };
  const events = (k) => link.durable.filter((f) => f.type === 'ev' && f.sid === SID && f.e.k === k).map((f) => f.e);
  const prompts = () => sdk.calls.prompts.map((p) => JSON.stringify(p.message.content));
  return { r, req, events, prompts, proj, sdk, again: () => { limitNext = true; } };
}

const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 5)); } };
const start = (h) => h.req('start', { sid: SID, project: 'proj', mode: 'acceptEdits', content: [{ type: 'text', text: 'work' }] });

test('runner: a phone session that hits the limit resumes itself after the reset, even after its process closed', async () => {
  let clock = T0;
  const h = makeRunner({ now: () => clock });
  assert.ok(h.r.hello().features.includes('resume1'));
  assert.equal((await start(h)).ok, true);
  await until(() => h.events('autoresume').length === 1);
  assert.equal(h.events('autoresume')[0].state, 'scheduled');
  assert.equal(h.events('autoresume')[0].at, RESET_S * 1000);
  h.r.live(SID).close('idle');
  await until(() => !h.r.sessions.has(SID));
  clock = RESET_S * 1000 + RESUME_MARGIN_MS;
  assert.deepEqual(await h.r.resumer.tick(), [SID]);
  await until(() => h.r.live(SID)?.status === 'idle');
  const q = h.sdk.calls.queries.at(-1).options;
  assert.equal(q.resume, SID, 'the same transcript, resumed');
  assert.equal(q.permissionMode, 'acceptEdits', 'in the mode it ran in');
  assert.ok(h.prompts().at(-1).includes('[auto-resume]'));
  assert.equal(h.events('user').at(-1).text, CONTINUE_TEXT);
  assert.equal(h.events('autoresume').at(-1).state, 'resumed');
  // The cut-off turn says so (casa does not push it as finished); the one after does not.
  assert.deepEqual(h.events('turn').map((e) => e.limited === true), [true, false]);
  h.r.live(SID)?.close();
});

test('runner: still at the limit by its own readings → moved to that reset; a message from Devon or a cancel turns it off', async () => {
  let clock = T0;
  const h = makeRunner({ now: () => clock });
  await start(h);
  await until(() => h.events('autoresume').length === 1);
  // The account's own reading says the week is used up until much later.
  const week = RESET_S + 3 * 86_400;
  h.r.book.usage.set('personal', { at: clock, windows: { seven_day: { utilization: 1, resetsAt: week, status: 'rejected' } } });
  clock = RESET_S * 1000 + RESUME_MARGIN_MS;
  assert.deepEqual(await h.r.resumer.tick(), []);
  assert.equal(h.r.resumer.get(SID).due, week * 1000 + RESUME_MARGIN_MS);
  assert.match(h.events('autoresume').at(-1).why, /seven-day window is still at its limit/);
  // Devon cancels from the phone.
  const c = await h.req('autoresume_cancel', { sid: SID });
  assert.deepEqual(c.data, { cancelled: true });
  assert.equal(h.events('autoresume').at(-1).state, 'off');
  assert.equal(h.events('autoresume').at(-1).by, 'devon');
  clock = week * 1000 + 10 * RESUME_MARGIN_MS;
  assert.deepEqual(await h.r.resumer.tick(), []);
  // Hit again, then Devon writes himself: his message wins, no auto-resume after it.
  h.again();
  h.r.live(SID).push([{ type: 'text', text: 'again' }]);
  await until(() => h.r.resumer.get(SID)?.state === 'scheduled');
  await h.req('send', { sid: SID, cwd: h.proj, mode: 'acceptEdits', content: [{ type: 'text', text: 'hi' }], from: 'devon' });
  assert.equal(h.r.resumer.has(SID), false);
  assert.equal(h.events('autoresume').at(-1).why, 'Devon wrote to it');
  h.r.live(SID)?.close();
});

test('runner: closing a session from the phone cancels its auto-resume', async () => {
  let clock = T0;
  const h = makeRunner({ now: () => clock });
  await start(h);
  await until(() => h.r.resumer.has(SID));
  await h.req('close', { sid: SID });
  assert.equal(h.r.resumer.has(SID), false);
  clock = RESET_S * 1000 + 10 * RESUME_MARGIN_MS;
  assert.deepEqual(await h.r.resumer.tick(), []);
});
