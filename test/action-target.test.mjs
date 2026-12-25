/*
 * What a service call is aimed at is what was checked. Policy, step-up, the
 * assistant's never-list and the audit log all look at `entity_id`; Home
 * Assistant acts on whatever is in the data. The real server is started here on
 * the invented fixture house (temp data dir, no upstream), because
 * /api/v1/action lives in server.ts and has no other test.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { SignJWT } from 'jose';
import { Chat } from '../dist/chat.js';
import { loadPolicy } from '../dist/config.js';
import { tmpDir } from './tmp.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const cfg = (f) => join(ROOT, 'config', f);
const SECRET = 'dev-secret-for-tests-only-000000';
let srv, base, log = '';

before(async () => {
  const port = await new Promise((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const data = tmpDir('casa-action-');
  base = `http://127.0.0.1:${port}`;
  srv = spawn(process.execPath, [join(ROOT, 'dist/server.js')], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // A fresh environment, never the caller's: no real config or credential can leak in.
    env: {
      PATH: process.env.PATH, HOME: data, CASA_HOST: '127.0.0.1', CASA_PORT: String(port), CASA_DATA: data,
      CASA_ARCHIVE_DIR: join(data, 'archive'), CASA_WEB_ROOT: join(ROOT, 'web'), CASA_DOCS_DIR: '/nonexistent',
      CASA_POLICY: cfg('policy.example.yaml'), CASA_USERS: cfg('users.example.yaml'), CASA_HOME: cfg('home.example.yaml'),
      CASA_LAB: cfg('lab.example.yaml'), CASA_HOUSE: cfg('critical.example.yaml'), CASA_PEOPLE_PATH: cfg('people.example.yaml'),
      CASA_FIXTURE_FILE: cfg('fixture-states.json'), CASA_DEV_SECRET: SECRET, CASA_LOCATION_BACKFILL_DAYS: '0', CASA_TILE_WARM: 'off',
      // Money's upstream is a closed port on this machine: it refuses at once.
      CASA_SURE_URL: 'http://127.0.0.1:1', CASA_SURE_KEY: 'test',
    },
  });
  for (const s of [srv.stdout, srv.stderr]) s.on('data', (d) => { log += d; });
  for (let i = 0; !/casa-api listening/.test(log); i++) {
    if (i > 300 || srv.exitCode !== null) throw new Error(`the server did not start:\n${log.slice(-2000)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
});
after(async () => {
  if (!srv || srv.exitCode !== null) return;
  const gone = new Promise((r) => srv.once('exit', r));
  srv.kill('SIGKILL');
  await gone;
});

async function as(user) {
  const token = await new SignJWT({ user }).setProtectedHeader({ alg: 'HS256' }).setAudience('casa').setIssuedAt().setExpirationTime('5m')
    .sign(new TextEncoder().encode(SECRET));
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-casa-client': 'test' };
  return {
    act: async (entity_id, service, data) => {
      const r = await fetch(`${base}/api/v1/action`, { method: 'POST', headers, body: JSON.stringify({ entity_id, service, data }) });
      return { status: r.status, body: await r.json() };
    },
    state: async (id) => (await (await fetch(`${base}/api/v1/states/${id}`, { headers })).json()).state,
    get: async (path) => { const r = await fetch(base + path, { headers }); return { status: r.status, body: await r.json() }; },
    audit: async () => (await fetch(`${base}/api/v1/audit?limit=5`, { headers })).json(),
  };
}

test('an ordinary action still works, with its data, and is audited', async () => {
  const a = await as('admin_example');
  assert.equal((await a.act('light.kitchen', 'turn_off')).status, 200);
  assert.equal(await a.state('light.kitchen'), 'off');
  const r = await a.act('light.kitchen', 'light.turn_on', { brightness_pct: 40, entity_id: 'light.kitchen' });
  assert.deepEqual([r.status, r.body.ok], [200, true]);
  assert.equal(await a.state('light.kitchen'), 'on');
  const [last] = await a.audit();
  assert.deepEqual([last.target, last.decision], ['light.kitchen', 'allow']);
});

test('data cannot send an allowed action to an entity that was not checked', async () => {
  const [admin, member] = [await as('admin_example'), await as('member_example')];
  const was = await admin.state('cover.garage_door');
  assert.ok(was, 'the garage is in the fixture house');
  assert.equal((await member.act('cover.garage_door', 'open_cover')).status, 404, 'this person may not touch it');
  await admin.act('light.kitchen', 'turn_off');
  for (const data of [{ entity_id: 'cover.garage_door' }, { entity_id: ['light.kitchen', 'cover.garage_door'] }, { area_id: 'garage' }, { device_id: 'x' }, { label_id: 'x' }, { floor_id: 'x' }]) {
    const r = await member.act('light.kitchen', 'turn_on', data);
    assert.equal(r.status, 400, JSON.stringify(data));
    assert.match(r.body.error, /only .*light\.kitchen/);
  }
  assert.equal(await admin.state('cover.garage_door'), was);
  assert.equal(await admin.state('light.kitchen'), 'off', 'a refused call does nothing at all');
  assert.equal((await admin.audit())[0].decision, 'deny');
});

test('an unknown entity is a 404 even though its domain is allowed', async () => {
  assert.equal((await (await as('admin_example')).act('light.not_here', 'turn_on')).status, 404);
});

// ------------------------------------------------------------ the assistant ---

function assistant(callService) {
  const calls = [], audited = [];
  const states = new Map(['light.kitchen', 'cover.blind', 'cover.garage_door', 'climate.hall'].map((id) => [id, { entity_id: id, state: 'on', attributes: {} }]));
  const ha = { isFixture: true, states, callService: async (...a) => { calls.push(a); return callService ? callService() : { status: 200, body: [] }; } };
  const deps = { policy: loadPolicy(cfg('policy.example.yaml')), audit: { log: (e) => audited.push(e) }, ha };
  const chat = new Chat(tmpDir('casa-chat-'));
  const p = { sub: 's', user: 'devon', role: 'admin', device: null, stepUpAt: null, amr: [], via: 'dev' };
  return { calls, audited, call: (input) => chat.runTool('call_service', input, p, deps, 't1') };
}

test('assistant: an allowed call reaches the entity it named', async () => {
  const c = assistant();
  assert.deepEqual(await c.call({ entity_id: 'light.kitchen', service: 'light.turn_on', data: { brightness_pct: 30 } }), { ok: true, upstream_status: 200 });
  assert.deepEqual(c.calls, [['light', 'turn_on', { brightness_pct: 30, entity_id: 'light.kitchen' }]]);
});

test('assistant: the garage is refused, directly and through another cover\'s data', async () => {
  const c = assistant();
  assert.equal((await c.call({ entity_id: 'cover.garage_door', service: 'open_cover' })).error, 'confirmation_required');
  for (const data of [{ entity_id: 'cover.garage_door' }, { area_id: 'garage' }]) {
    const r = await c.call({ entity_id: 'cover.blind', service: 'open_cover', data });
    assert.ok(r.error && !r.ok, JSON.stringify(r));
    assert.equal(c.audited.at(-1).decision, 'deny');
  }
  assert.deepEqual(c.calls, []);
});

test('assistant: an entity that does not exist is not reported as done', async () => {
  const c = assistant();
  assert.deepEqual(await c.call({ entity_id: 'light.invented', service: 'turn_on' }), { error: 'not_found' });
  assert.deepEqual([c.calls.length, c.audited.at(-1).decision], [0, 'deny']);
});

test('assistant: Home Assistant refusing or not answering is an error, and is audited', async () => {
  const no = assistant(() => ({ status: 400, body: { message: 'bad temperature' } }));
  const r = await no.call({ entity_id: 'climate.hall', service: 'set_temperature', data: { temperature: 900 } });
  assert.deepEqual([r.ok, r.upstream_status], [false, 400]);
  assert.match(r.error, /bad temperature/);
  const down = assistant(() => { throw new Error('connect ECONNREFUSED'); });
  const d = await down.call({ entity_id: 'climate.hall', service: 'set_temperature', data: { temperature: 70 } });
  assert.deepEqual([d.ok, d.upstream_status], [false, null]);
  assert.match(d.error, /did not answer: connect ECONNREFUSED/);
  assert.match(down.audited.at(-1).reason, /ECONNREFUSED/);
});

test('Money says why when Sure cannot be reached, instead of a page of zeroes', async () => {
  const r = await (await as('admin_example')).get('/api/v1/finance/overview');
  assert.equal(r.status, 502, JSON.stringify(r.body));
  assert.match(r.body.error, /^Money could not be read: /);
});
