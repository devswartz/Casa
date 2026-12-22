/** "Hide agents that report to a manager": a per-device view setting; never hides what needs Devon. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadAgentPrefs, saveAgentPrefs, localAgentPrefs, pickAgentPrefs, foldLeads, hideSwitchHtml, leadPickerHtml, appliesTo, needsDevon, keepShown, splitAgents, agentsBlockHtml, agentPrefsHtml, normalisePrefs, KEY } from '../web/assets/agent-visibility.js';
import { listHtml } from '../web/assets/claude-view.js';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const mgr = (id, project, extra = {}) => ({ id, role: 'manager', project, runner: 'workpc', title: `${project} manager`, status: 'idle', created_at: NOW - 1e6, last_activity: NOW - 60_000, seen_at: NOW - 3e6, ...extra });
const wk = (id, root, extra = {}) => ({ id, parent_id: root, root_id: root, role: 'worker', project: 'Unified', runner: 'workpc', title: `agent ${id}`, status: 'running', team_state: 'working', created_at: NOW - 5e5, last_activity: NOW - 30_000, ...extra });
const store = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };
const ov = (sessions, needs = []) => ({ runners: [{ id: 'workpc', online: true, name: 'Work PC' }], sessions, needs });

test('default is ON (it was off per device and Devon never saw it work); garbage storage falls back to the default', () => {
  assert.deepEqual(loadAgentPrefs(store()), { on: true, scope: 'all', projects: [] });
  assert.equal(localAgentPrefs(store()), null);
  const s = store(); s.setItem(KEY, '{nope');
  assert.equal(loadAgentPrefs(s).on, true);
  assert.equal(loadAgentPrefs({ getItem() { throw new Error('private'); } }).on, true);
  const off = store(); saveAgentPrefs({ on: false, scope: 'all', projects: [] }, off);
  assert.equal(loadAgentPrefs(off).on, false, 'an explicit off is kept');
});

test('the account choice wins; a device choice migrates up once; else the default', () => {
  assert.deepEqual(pickAgentPrefs({ on: false, scope: 'all', projects: [] }, { on: true }), { prefs: { on: false, scope: 'all', projects: [] }, push: false });
  assert.deepEqual(pickAgentPrefs(null, { on: false, scope: 'selected', projects: ['A'] }), { prefs: { on: false, scope: 'selected', projects: ['A'] }, push: true });
  assert.deepEqual(pickAgentPrefs(null, null), { prefs: { on: true, scope: 'all', projects: [] }, push: false });
  assert.deepEqual(pickAgentPrefs({ on: 'x' }, null).prefs.on, true);
});

test('prefs round-trip per device', () => {
  const s = store();
  saveAgentPrefs({ on: true, scope: 'selected', projects: ['Unified'] }, s);
  assert.deepEqual(loadAgentPrefs(s), { on: true, scope: 'selected', projects: ['Unified'] });
});

test('scope: all projects, or only the selected ones', () => {
  assert.equal(appliesTo({ on: false, scope: 'all', projects: [] }, mgr('m', 'A')), false);
  assert.equal(appliesTo({ on: true, scope: 'all', projects: [] }, mgr('m', 'A')), true);
  const sel = { on: true, scope: 'selected', projects: ['A'] };
  assert.equal(appliesTo(sel, mgr('m', 'A')), true);
  assert.equal(appliesTo(sel, mgr('m', 'B')), false);
});

test('what needs Devon, or is in trouble, is never hidden', () => {
  const m = mgr('m', 'Unified');
  const keep = [
    wk('a', 'm', { pending: 1 }), wk('b', 'm', { status: 'fault' }), wk('c', 'm', { team_state: 'failed', status: 'done' }),
    wk('d', 'm', { team_state: 'blocked', status: 'done' }), wk('e', 'm', { status: 'lost' }), wk('f', 'm', { team_state: 'done', status: 'done' }),
  ];
  const quiet = [wk('g', 'm'), wk('h', 'm', { team_state: 'done', status: 'done' }), wk('i', 'm', { team_state: 'asking' })];
  const { shown, hidden } = splitAgents([...keep, ...quiet], m, { on: true, scope: 'all', projects: [] }, [{ sid: 'f' }], NOW);
  assert.deepEqual(shown.map((x) => x.id).sort(), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(hidden.map((x) => x.id).sort(), ['g', 'h', 'i']);
  // asking its manager is hidden only while the manager can answer
  assert.equal(keepShown(wk('i', 'm', { team_state: 'asking' }), mgr('m', 'U', { status: 'lost' })), true);
  assert.equal(keepShown(wk('i', 'm', { team_state: 'asking' }), mgr('m', 'U', { runner_offline: true })), true);
  // ...but shown is not "Needs you": nothing there is Devon's to answer
  assert.equal(needsDevon(wk('i', 'm', { team_state: 'asking' })), false);
  assert.equal(needsDevon(wk('c', 'm', { team_state: 'failed', status: 'done' })), false);
});

test('a stale failure folds away: seen since, or over a day old (Suite › Presentations, 2026-12-17)', () => {
  const m = mgr('m', 'U', { seen_at: NOW - 60_000 });   // he opened the manager a minute ago
  const old = { team_state: 'failed', status: 'done', last_activity: NOW - 3_600_000 };
  assert.equal(keepShown(wk('a', 'm', old), m, new Set(), NOW), false, 'failed before he last looked');
  assert.equal(keepShown(wk('b', 'm', { ...old, team_state: 'blocked' }), m, new Set(), NOW), false);
  assert.equal(keepShown(wk('c', 'm', { ...old, status: 'lost' }), m, new Set(), NOW), false, 'a lost session that reported failed');
  assert.equal(keepShown(wk('d', 'm', { ...old, last_activity: NOW - 30_000 }), m, new Set(), NOW), true, 'failed after he looked: still news');
  const never = mgr('m', 'U', { seen_at: null });
  assert.equal(keepShown(wk('e', 'm', { ...old, last_activity: NOW - 25 * 3_600_000 }), never, new Set(), NOW), false, 'over a day old');
  // what is really waiting on him never ages out
  assert.equal(keepShown(wk('f', 'm', { ...old, pending: 1 }), m, new Set(), NOW), true);
  assert.equal(keepShown(wk('g', 'm', old), m, new Set(['g']), NOW), true, 'an item in Needs-you');
  // a stale failure folds into the peek instead of standing on the row
  const { shown, hidden } = splitAgents([wk('a', 'm', old)], m, { on: true, scope: 'all', projects: [] }, [], NOW);
  assert.deepEqual([shown.length, hidden.map((x) => x.id)], [0, ['a']]);
});

test('setting off: nothing is hidden', () => {
  const m = mgr('m', 'U');
  const members = [wk('g', 'm'), wk('h', 'm')];
  assert.equal(splitAgents(members, m, { on: false }, []).hidden.length, 0);
});

test('the N agents button and its peek list', () => {
  const m = mgr('m', 'U');
  const closed = agentsBlockHtml(m, [wk('g', 'm'), wk('h', 'm')], false, NOW);
  assert.match(closed, /2 agents · 2 working/);
  assert.match(closed, /aria-expanded="false"/);
  assert.doesNotMatch(closed, /pagpeek/);
  const open = agentsBlockHtml(m, [wk('g', 'm')], true, NOW);
  assert.match(open, /1 agent\b/);
  assert.match(open, /data-sid="g"/);
  assert.equal(agentsBlockHtml(m, [], true), '');
});

test('settings panel: label, help, project checklist only when scoped', () => {
  const all = agentPrefsHtml({ on: true, scope: 'all', projects: [] }, ['A', 'B']);
  assert.match(all, /Hide agents that report to a manager/);
  assert.doesNotMatch(all, /value="A"/);
  const sel = agentPrefsHtml({ on: true, scope: 'selected', projects: ['B'] }, ['A', 'B']);
  assert.match(sel, /value="B" checked/);
  assert.doesNotMatch(sel, /value="A" checked/);
});

test('home list: hidden agents fold under the manager; needs-you agents stay; off changes nothing', () => {
  const sessions = [mgr('m', 'Unified'), wk('g', 'm'), wk('h', 'm', { team_state: 'done', status: 'done' }), wk('x', 'm', { team_state: 'failed', status: 'done', last_activity: NOW - 1000 })];
  const base = listHtml(ov(sessions), {}, NOW, {}, {});
  assert.match(base, /pcrew/);
  assert.doesNotMatch(base, /pagbtn/);
  const on = listHtml(ov(sessions), {}, NOW, {}, { agents: { on: true, scope: 'all', projects: [] } });
  assert.match(on, /2 agents/);
  assert.match(on, /1 failed/);                 // the failed one still shows in the crew bar
  assert.doesNotMatch(on, /data-sid="g"/);      // peek is closed
  const open = listHtml(ov(sessions), {}, NOW, {}, { agents: { on: true, scope: 'all', projects: [] }, agentsOpen: { m: true } });
  assert.match(open, /data-sid="g"/);
  const other = listHtml(ov(sessions), {}, NOW, {}, { agents: { on: true, scope: 'selected', projects: ['Other'] } });
  assert.doesNotMatch(other, /pagbtn/);
  // Needs-you cards are untouched by the setting
  const needs = [{ id: 'q1', kind: 'question', sid: 'g', project: 'Unified', title: 'agent g', at: NOW, ask: { input: { questions: [] } } }];
  assert.match(listHtml(ov(sessions, needs), {}, NOW, {}, { agents: { on: true, scope: 'all', projects: [] } }), /agent g/);
});

// The live shape (2026-12-10): one top-level manager per Suite project, workers under each.
const SUITE = ['Suite', 'Suite Files', 'Suite Lists', 'Suite Documents', 'Suite Spreadsheets', 'Suite Presentations'];
const suiteSessions = (extra = {}) => SUITE.flatMap((p, i) => [
  mgr(`m${i}`, p, { title: p, last_activity: NOW - (i + 1) * 60_000, ...(extra[p] || {}) }),
  wk(`m${i}w1`, `m${i}`, { project: p }), wk(`m${i}w2`, `m${i}`, { project: p, team_state: 'done', status: 'done' }),
]);
const LEADS = SUITE.slice(1).map((p) => ({ runner: 'workpc', project: p, lead: 'Suite' }));
const rowsOf = (html) => [...html.matchAll(/class="prow[^"]*" type="button" data-sid="([^"]+)"/g)].map((m) => m[1]);

test('Suite: parts fold into Suite whatever Hide agents says; by stored lead or by name; flat keeps the list', () => {
  const stored = { ...ov(suiteSessions()), project_leads: LEADS };
  const byName = ov(suiteSessions());   // no stored leads: "Suite Files" -> "Suite" by its name
  for (const o of [stored, byName]) for (const agents of [{ on: true, scope: 'all', projects: [] }, { on: false }, { on: true, scope: 'selected', projects: ['Other'] }]) {
    assert.deepEqual(rowsOf(listHtml(o, {}, NOW, {}, { agents })), ['m0']);
  }
  const html = listHtml(stored, {}, NOW, {}, { agents: { on: false } });
  assert.match(html, /5 sub-managers · 5 working/);
  const open = listHtml(stored, {}, NOW, {}, { agents: { on: false }, agentsOpen: { m0: true } });
  for (const id of ['m1', 'm2', 'm3', 'm4', 'm5']) assert.match(open, new RegExp(`data-sid="${id}"`));
  assert.match(open, /Suite Files<\/b><span class="tw run">Working<\/span>.*2 agents · 1 working · 1 done/);
  // show all: the flat list
  assert.equal(rowsOf(listHtml(stored, {}, NOW, {}, { agents: { on: false, flat: true } })).length, 6);
  assert.match(listHtml(stored, {}, NOW, {}, { agents: { on: false, flat: true }, agentsPanel: true }), /data-agpref="flat" checked/);
  // a stored lead beats the name: "Suite Files" reports to "Suite Lists" when told so
  const to = ov(suiteSessions());
  assert.deepEqual(rowsOf(listHtml({ ...to, project_leads: [{ runner: 'workpc', project: 'Suite Files', lead: 'Suite Lists' }] }, {}, NOW, {}, { agents: { on: false } })).sort(), ['m0']);
});

test('Suite: a part that needs Devon folds too and says so on the lead; no live lead manager, a cycle or another machine fold nothing', () => {
  const on = { on: true, scope: 'all', projects: [] };
  const teams = (sessions) => SUITE.map((p, i) => ({ manager: sessions.find((s) => s.id === `m${i}`), members: sessions.filter((s) => s.root_id === `m${i}` && s.parent_id) }));
  const asked = suiteSessions({ 'Suite Lists': { pending: 1 } });
  assert.deepEqual(foldLeads(teams(asked), LEADS, on).map((t) => t.manager.id), ['m0']);
  const html = listHtml({ ...ov(asked), project_leads: LEADS }, {}, NOW, {}, { agents: on, agentsOpen: { m0: true } });
  assert.match(html, /5 sub-managers · 2 agents · 6 working · 1 needs you/);
  assert.match(html, /Suite Lists<\/b><span class="tw wait">Needs you/);
  const failed = suiteSessions().map((s) => (s.id === 'm3w2' ? { ...s, team_state: 'failed' } : s));
  const fh = listHtml({ ...ov(failed), project_leads: LEADS }, {}, NOW, {}, { agents: on, agentsOpen: { m0: true } });
  assert.doesNotMatch(fh, /needs? you|Needs you/, 'a failed worker is its manager\'s to handle');
  assert.match(fh, /<span class="tw bad">Worker trouble/);
  // a sub-manager whose worker asks it, and one whose team just finished, ask nothing of Devon; a notify card does
  const asking = suiteSessions().map((s) => (s.id === 'm2w1' ? { ...s, team_state: 'asking', team_wait: 1 } : s));
  const card = (kind) => [{ id: kind, kind, sid: 'm2', project: 'Suite Lists', title: 't', at: NOW, headline: 'h', body: '' }];
  for (const needs of [[], card('team')]) assert.doesNotMatch(listHtml({ ...ov(asking, needs), project_leads: LEADS }, {}, NOW, {}, { agents: on }), /needs you/);
  assert.match(listHtml({ ...ov(asking, card('notify')), project_leads: LEADS }, {}, NOW, {}, { agents: on }), /1 needs you/);
  // The live case (2026-12-17): Presentations' "CI and push" worker failed yesterday, the manager retried it
  // and Devon has opened Presentations since. Nothing waits on him: neither the lead's button nor the sub-row says so.
  const settled = suiteSessions({ 'Suite Presentations': { seen_at: NOW - 60_000 } })
    .map((s) => (s.id === 'm5w2' ? { ...s, team_state: 'failed', last_activity: NOW - 21 * 3_600_000 } : s));
  const sh = listHtml({ ...ov(settled), project_leads: LEADS }, {}, NOW, {}, { agents: on, agentsOpen: { m0: true } });
  assert.doesNotMatch(sh, /needs? you/);
  assert.doesNotMatch(sh, /Suite Presentations<\/b><span class="tw wait">/);
  assert.deepEqual(rowsOf(listHtml({ ...ov(failed), project_leads: LEADS }, {}, NOW, {}, { agents: on })), ['m0']);
  const t = teams(suiteSessions());
  assert.equal(foldLeads(t.slice(1), [], on).length, 5, 'Suite archived: the parts show as before');
  assert.equal(foldLeads(t, [{ runner: 'workpc', project: 'Suite', lead: 'Suite Files' }, { runner: 'workpc', project: 'Suite Files', lead: 'Suite' }], on).length, 6, 'a cycle folds nothing (the server refuses to store one)');
  assert.equal(foldLeads(t.map((x) => ({ ...x, manager: { ...x.manager, runner: x.manager.id === 'm0' ? 'ct105' : 'workpc' } })), LEADS, on).length, 6, 'a lead is per machine');
  // a busy part keeps its lead's row in the last-24h list
  const quiet = suiteSessions({ Suite: { last_activity: NOW - 3 * 86_400_000 } });
  const f = foldLeads(teams(quiet), LEADS, on);
  assert.equal(f.length, 1);
  assert.equal(f[0].at, NOW - 2 * 60_000);
});

test('flat survives normalisation only when true', () => {
  assert.deepEqual(normalisePrefs({ on: false, flat: true }), { on: false, scope: 'all', projects: [], flat: true });
  assert.deepEqual(normalisePrefs({ on: false, flat: 'yes' }), { on: false, scope: 'all', projects: [] });
});

test('the Hide agents switch is on the home without opening anything; Edit offers Reports to', () => {
  const o = { ...ov(suiteSessions()), project_leads: LEADS };
  const html = listHtml(o, {}, NOW, {}, { agents: { on: true, scope: 'all', projects: [] } });
  assert.match(html, /role="switch" aria-checked="true" data-agents-quick/);
  assert.match(listHtml(o, {}, NOW, {}, { agents: { on: false } }), /aria-checked="false" data-agents-quick/);
  assert.match(hideSwitchHtml({ on: true }, true), /aria-pressed="true"/);
  const runners = [{ id: 'workpc', online: true, projects: SUITE.map((name) => ({ name })) }];
  const ed = listHtml({ ...o, runners }, {}, NOW, {}, { agents: { on: false }, edit: true });
  assert.match(ed, /data-proj-lead data-runner="workpc" data-project="Suite Files"><option value="">nobody<\/option>.*<option value="Suite" selected>/s, 'a folded part is still editable under its lead');
  assert.equal(leadPickerHtml(wk('w', 'm'), ['A']), '', 'workers have no picker');
});
