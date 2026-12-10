/** "Hide agents that report to a manager": a per-device view setting; never hides what needs Devon. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadAgentPrefs, saveAgentPrefs, appliesTo, needsDevon, splitAgents, agentsBlockHtml, agentPrefsHtml, KEY } from '../web/assets/agent-visibility.js';
import { listHtml } from '../web/assets/claude-view.js';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const mgr = (id, project, extra = {}) => ({ id, role: 'manager', project, runner: 'workpc', title: `${project} manager`, status: 'idle', created_at: NOW - 1e6, last_activity: NOW - 60_000, seen_at: NOW - 3e6, ...extra });
const wk = (id, root, extra = {}) => ({ id, parent_id: root, root_id: root, role: 'worker', project: 'Unified', runner: 'workpc', title: `agent ${id}`, status: 'running', team_state: 'working', created_at: NOW - 5e5, last_activity: NOW - 30_000, ...extra });
const store = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };
const ov = (sessions, needs = []) => ({ runners: [{ id: 'workpc', online: true, name: 'Work PC' }], sessions, needs });

test('default is OFF; garbage storage falls back to off', () => {
  assert.deepEqual(loadAgentPrefs(store()), { on: false, scope: 'all', projects: [] });
  const s = store(); s.setItem(KEY, '{nope');
  assert.equal(loadAgentPrefs(s).on, false);
  assert.equal(loadAgentPrefs({ getItem() { throw new Error('private'); } }).on, false);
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

test('what needs Devon is never hidden', () => {
  const m = mgr('m', 'Unified');
  const keep = [
    wk('a', 'm', { pending: 1 }), wk('b', 'm', { status: 'fault' }), wk('c', 'm', { team_state: 'failed', status: 'done' }),
    wk('d', 'm', { team_state: 'blocked', status: 'done' }), wk('e', 'm', { status: 'lost' }), wk('f', 'm', { team_state: 'done', status: 'done' }),
  ];
  const quiet = [wk('g', 'm'), wk('h', 'm', { team_state: 'done', status: 'done' }), wk('i', 'm', { team_state: 'asking' })];
  const { shown, hidden } = splitAgents([...keep, ...quiet], m, { on: true, scope: 'all', projects: [] }, [{ sid: 'f' }]);
  assert.deepEqual(shown.map((x) => x.id).sort(), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(hidden.map((x) => x.id).sort(), ['g', 'h', 'i']);
  // asking its manager is hidden only while the manager can answer
  assert.equal(needsDevon(wk('i', 'm', { team_state: 'asking' }), mgr('m', 'U', { status: 'lost' })), true);
  assert.equal(needsDevon(wk('i', 'm', { team_state: 'asking' }), mgr('m', 'U', { runner_offline: true })), true);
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
