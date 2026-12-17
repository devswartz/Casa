/*
 * "Switching the TV to the box": the input script is retried when HA reports the
 * transient Roku refusal (TV still waking / back in standby), never for other
 * errors, and a final failure carries every attempt's reason. Fake HA + box.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TvControl, tvControlConfigFromEnv } from '../dist/tv-control.js';

const env = {
  CASA_TV_LAUNCHER_URL: 'http://tv.lan:8765', CASA_TV_LAUNCHER_TOKEN: 'launcher-secret-token',
  CASA_HA_URL: 'http://ha.lan', CASA_HA_TOKEN: 'ha-secret-token',
};
const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const ROKU = 'Invalid response from Roku API';

/** failures: queue of [status, body] for successive tv_select_input calls; then it succeeds. */
function rig(failures, { tvAfter = 'on', source = 'HDMI 2' } = {}) {
  const calls = [], sleeps = [];
  let tv = 'off', src = '';
  const q = [...failures];
  const f = async (url, init = {}) => {
    const u = String(url), method = init.method ?? 'GET';
    calls.push(`${method} ${u.replace(/^https?:\/\/[^/]+/, '')}`);
    if (/\/api\/states\//.test(u)) return json({ state: tv, attributes: src ? { source: src } : {} });
    if (/script\/tv_power_on_safe/.test(u)) { tv = 'on'; return json([]); }
    if (/script\/tv_select_input/.test(u)) {
      const x = q.shift();
      if (x) { tv = tvAfter; return new Response(x[1], { status: x[0] }); }
      src = source; return json([]);
    }
    if (u.endsWith('/v1/health')) return json({ ok: true });
    if (u.endsWith('/v1/status')) return json({ activity: 'launcher' });
    return json({ error: 'no route' }, 404);
  };
  let t = 1_000_000;
  const sleep = (ms) => { sleeps.push(ms); t += ms; return Promise.resolve(); };
  const c = new TvControl(tvControlConfigFromEnv(env), f, sleep, () => t, async () => 0, null);
  return { c, calls, sleeps, scripts: () => calls.filter((x) => /script/.test(x)).map((x) => x.split('/').pop()) };
}
const run = async (r) => {
  const { job } = r.c.startJob('devon', 'on');
  while (r.c.running.size) await Promise.all([...r.c.running.values()]);
  return job;
};

test('fails twice with the Roku refusal, then succeeds: backoff 3 s then 6 s, TV re-woken only while it reads off', async () => {
  const r = rig([[500, ROKU], [500, ROKU]], { tvAfter: 'off' });
  const job = await run(r);
  assert.equal(job.state, 'done', job.error?.reason);
  assert.equal(r.scripts().filter((s) => s === 'tv_select_input').length, 3);
  assert.deepEqual(r.sleeps.filter((s) => s === 3000 || s === 6000), [3000, 6000]);
  assert.ok(r.scripts().filter((s) => s === 'tv_power_on_safe').length >= 2, 'power-on re-run while the TV read off');
  assert.ok(job.notes.some((n) => /worked on try 3/.test(n)));
});

test('a refusal while the TV already reads on does not re-run the power-on', async () => {
  const r = rig([[500, ROKU]], { tvAfter: 'on' });
  const job = await run(r);
  assert.equal(job.state, 'done');
  assert.equal(r.scripts().filter((s) => s === 'tv_power_on_safe').length, 1);
});

test('always refused: 4 tries, backoff 3/6/10 s, a failure listing every attempt', async () => {
  const r = rig([[500, ROKU], [500, ROKU], [500, `${ROKU} again`], [500, 'Roku request timed out']]);
  const job = await run(r);
  assert.equal(job.state, 'failed');
  assert.equal(job.error.step, 'tv_input');
  assert.equal(r.scripts().filter((s) => s === 'tv_select_input').length, 4);
  assert.deepEqual(r.sleeps.filter((s) => [3000, 6000, 10000].includes(s)), [3000, 6000, 10000]);
  for (const k of ['try 1', 'try 2', 'try 3', 'try 4', 'again', 'timed out']) assert.match(job.error.reason, new RegExp(k));
  assert.doesNotMatch(job.error.reason, /secret/);
});

test('a non-transient error is not retried', async () => {
  const r = rig([[500, 'Script not found']]);
  const job = await run(r);
  assert.equal(job.state, 'failed');
  assert.equal(r.scripts().filter((s) => s === 'tv_select_input').length, 1);
  assert.match(job.error.reason, /HTTP 500/);
});

test('a transient error followed by a non-transient one stops at once, with both reasons', async () => {
  const r = rig([[500, ROKU], [401, 'unauthorized']]);
  const job = await run(r);
  assert.equal(job.state, 'failed');
  assert.equal(r.scripts().filter((s) => s === 'tv_select_input').length, 2);
  assert.match(job.error.reason, /try 1.*Roku.*try 2.*401/);
});

test('HA accepts but the TV shows another input: a visible failure, not success', async () => {
  const r = rig([], { source: 'HDMI 1' });
  const job = await run(r);
  assert.equal(job.state, 'failed');
  assert.match(job.error.reason, /shows "HDMI 1"/);
});
