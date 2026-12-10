/*
 * Project leads and the per-user 'Hide agents' setting (src/claude-groups.ts).
 * Live shape behind it (2026-12-10): six Suite projects on workpc, each with its
 * own top-level manager and nothing linking the five parts to "Suite".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { ClaudeHub, ClaudeStore, parseRunners, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import { leadProblem, projectLeads } from '../dist/claude-groups.js';
import { setProjectHidden as hide } from '../dist/claude-archive.js';

function setup(user = 'devon') {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-groups-')));
  const { entries } = parseRunners(`workpc:work:${secretHash('w'.repeat(48))}`);
  const audit = [];
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: (e) => audit.push(e) }, log: () => {}, signingSecret: 's' });
  const app = Fastify();
  let who = user;
  app.addHook('preHandler', async (req) => { req.principal = { user: who, role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: (e) => audit.push(e) }, signingSecret: 's' });
  const call = (method, url, payload) => app.inject({ method, url, ...(payload !== undefined ? { payload } : {}) });
  return { store, hub, app, call, audit, as: (u) => { who = u; } };
}

test('leads: set, listed in the overview, cleared; other settings untouched', async () => {
  const h = setup();
  hide(h.store.db, 'workpc', 'Suite Files', true, 'devon');
  for (const p of ['Suite Files', 'Suite Lists']) {
    const r = await h.call('PUT', `/api/v1/claude/projects/workpc/${encodeURIComponent(p)}/lead`, { lead: 'Suite' });
    assert.equal(r.statusCode, 200, r.body);
  }
  assert.deepEqual(h.hub.overview().project_leads, [{ runner: 'workpc', project: 'Suite Files', lead: 'Suite' }, { runner: 'workpc', project: 'Suite Lists', lead: 'Suite' }]);
  assert.equal(h.hub.overview().hidden_projects.length, 1, 'setting a lead keeps the hidden flag');
  assert.equal((await h.call('PUT', '/api/v1/claude/projects/workpc/Suite%20Lists/lead', { lead: null })).statusCode, 200);
  assert.deepEqual(projectLeads(h.store.db).map((l) => l.project), ['Suite Files']);
  // agents may set it, audited under their name
  assert.equal((await h.call('PUT', '/api/v1/claude/projects/workpc/Suite%20Lists/lead', { lead: 'Suite', from: 'agent', as: 'casa-manager' })).statusCode, 200);
  assert.ok(h.audit.some((e) => e.user === 'casa-manager' && e.target === 'workpc/Suite Lists'));
});

test('leads: refused for itself, a cycle, bad bodies and an unknown runner', async () => {
  const h = setup();
  assert.equal((await h.call('PUT', '/api/v1/claude/projects/workpc/A/lead', { lead: 'A' })).statusCode, 400);
  assert.equal((await h.call('PUT', '/api/v1/claude/projects/workpc/A/lead', { lead: 'B' })).statusCode, 200);
  assert.equal((await h.call('PUT', '/api/v1/claude/projects/workpc/B/lead', { lead: 'C' })).statusCode, 200);
  const cyc = await h.call('PUT', '/api/v1/claude/projects/workpc/C/lead', { lead: 'A' });
  assert.equal(cyc.statusCode, 400);
  assert.match(cyc.json().detail, /reports to/);
  assert.equal((await h.call('PUT', '/api/v1/claude/projects/workpc/A/lead', { lead: 5 })).statusCode, 400);
  assert.equal((await h.call('PUT', '/api/v1/claude/projects/workpc/A/lead', { lead: '  ' })).statusCode, 400);
  assert.equal((await h.call('PUT', '/api/v1/claude/projects/nosuch/A/lead', { lead: 'B' })).statusCode, 404);
  assert.equal(leadProblem(h.store.db, 'workpc', 'A', null), null);
});

test('view prefs: per user, unset until chosen, validated', async () => {
  const h = setup();
  assert.deepEqual((await h.call('GET', '/api/v1/claude/view-prefs')).json(), { hide_agents: null });
  const put = await h.call('PUT', '/api/v1/claude/view-prefs', { hide_agents: { on: false, scope: 'selected', projects: ['Suite', 7] } });
  assert.equal(put.statusCode, 200);
  assert.deepEqual((await h.call('GET', '/api/v1/claude/view-prefs')).json().hide_agents, { on: false, scope: 'selected', projects: ['Suite'] });
  assert.equal((await h.call('PUT', '/api/v1/claude/view-prefs', { hide_agents: { on: 'yes' } })).statusCode, 400);
  assert.equal((await h.call('PUT', '/api/v1/claude/view-prefs', {})).statusCode, 400);
  h.as('vida');
  assert.deepEqual((await h.call('GET', '/api/v1/claude/view-prefs')).json(), { hide_agents: null }, 'another person has their own');
});
