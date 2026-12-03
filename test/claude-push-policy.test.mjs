// The Claude push policy: only what needs Devon reaches his phone
// (src/claude-push-policy.ts). Finished turns, replies and errors are quiet
// unless he opted in ("Also notify when a chat finishes", default off).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { claudePushAllowed } from '../dist/claude-push-policy.js';
import { ClaudeHub, ClaudeStore } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';

test('policy: ask, notify and fault always push; done, reply, error only when opted in', () => {
  for (const k of ['ask', 'notify', 'fault']) { assert.equal(claudePushAllowed(k, false), true, k); assert.equal(claudePushAllowed(k, true), true, k); }
  for (const k of ['done', 'reply', 'error']) { assert.equal(claudePushAllowed(k, false), false, k); assert.equal(claudePushAllowed(k, true), true, k); }
});

function hubWith(optIn) {
  const sent = [];
  const push = { configured: () => true, devicesFor: () => ['t'], forget: () => true, chatDonePref: () => optIn, send: async (t, p) => { sent.push(p.aps.alert.title); return { status: 200, body: '' }; } };
  const hub = new ClaudeHub(new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-pp-'))), [], { push, audit: null, log: () => {}, signingSecret: '' });
  return { hub, sent };
}
const row = { id: 'x', owner: 'devon', title: 'T', role: null, parent_id: null, kind: 'session' };

test('hub: done/error are quiet by default, ask and fault push', async () => {
  const { hub, sent } = hubWith(false);
  await hub.notify(row, 'done', {});
  await hub.notify(row, 'error', {});
  assert.deepEqual(sent, []);
  await hub.notify(row, 'waiting', { tool: 'Bash', input: {} });
  await hub.notify(row, 'fault', {});
  assert.equal(sent.length, 2);
});

test('hub: opted in, finished and error push too', async () => {
  const { hub, sent } = hubWith(true);
  await hub.notify(row, 'done', {});
  await hub.notify(row, 'error', {});
  assert.deepEqual(sent, ['Claude finished', 'Claude session stopped']);
});

test('hub: a manager reply push and notify_devon go through the policy', async () => {
  for (const [optIn, expect] of [[false, ['Urgent: M']], [true, ['M', 'Urgent: M']]]) {
    const { hub, sent } = hubWith(optIn);
    const r = { ...row, role: 'manager', title: 'M' };
    await hub.pushAll(r, 'M', 'reply', 'reply');
    await hub.pushAll(r, 'Urgent: M', 'help', 'notify');
    assert.deepEqual(sent, expect);
  }
});

test('route: push-prefs defaults off and toggles per user', async () => {
  const prefs = new Map();
  const push = { chatDonePref: (u) => prefs.get(u) === true, setChatDonePref: (u, v) => prefs.set(u, v) };
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  const hub = hubWith(false).hub;
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: () => {} }, signingSecret: 's', push });
  const get = async () => (await app.inject({ method: 'GET', url: '/api/v1/claude/push-prefs' })).json();
  const first = await app.inject({ method: 'GET', url: '/api/v1/claude/push-prefs' });
  if (first.statusCode !== 200) { await app.close(); assert.fail(`gate answered ${first.statusCode}: adapt the principal stub to chat-stale.test.mjs`); }
  assert.deepEqual(first.json(), { chat_done: false });
  const put = await app.inject({ method: 'PUT', url: '/api/v1/claude/push-prefs', payload: { chat_done: true } });
  assert.equal(put.statusCode, 200);
  assert.deepEqual(await get(), { chat_done: true });
  assert.equal((await app.inject({ method: 'PUT', url: '/api/v1/claude/push-prefs', payload: { chat_done: 'yes' } })).statusCode, 400);
  await app.close();
});
