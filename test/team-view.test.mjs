/*
 * The team pieces of the Claude page: the pinned manager card and its folded
 * workers, the team panel, a worker's read-only view, the new-session toggle,
 * and the Usage page's workers-by-model card. Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WORKER_LOCK, defaultsHtml, workerBarHtml, stateOf, summarize, summaryLine, teamCardHtml, teamEventHtml, teamPanelHtml, teamToolLine, teamsOf, treeOrder, workerHeadHtml,
} from '../web/assets/team-view.js';
import { composerHtml, listHtml, logHtml, mergeSessions, newHtml, sessionHeadHtml, teamToggle } from '../web/assets/claude-view.js';
import { workersByModelHtml } from '../web/assets/usage-view.js';
import { sessionSheetHtml } from '../web/assets/session-sheet.js';

const NOW = Date.now();
const base = { runner: 'ct105', account: 'personal', machine: 'HomeLab', project: 'proj', cwd: '/p', status: 'idle', mode: 'default', model: null, owner: 'devon', created_at: NOW - 60_000, last_activity: NOW - 30_000, pending: 0, archived: 0, team_wait: 0, ask_deploy: 0, depth: 0 };
const MGR = { ...base, id: 'm-1', title: 'Ship the thing', role: 'manager', root_id: 'm-1', parent_id: null, team_state: 'working' };
const w = (id, o = {}) => ({ ...base, id, title: `Worker ${id}`, role: 'worker', parent_id: 'm-1', root_id: 'm-1', depth: 1, mode: 'bypassPermissions', model: 'haiku', team_state: 'working', scope: '["src"]', branch: `casa/${id}`, created_at: NOW - 50_000, ...o });
const SESSIONS = [
  MGR,
  w('w-1'), w('w-2'), w('w-3', { team_wait: 1, team_state: 'asking' }), w('w-4', { team_state: 'done' }), w('w-5', { team_state: 'merged' }),
  { ...base, id: 'plain', title: 'A quick fix', role: null, parent_id: null, root_id: null },
];
const OV = { runners: [{ id: 'ct105', account: 'personal', online: true, machine: 'HomeLab', projects: [{ name: 'proj', path: '/p' }, { name: 'other', path: '/o' }], models: [], features: ['team1'] }], sessions: SESSIONS, rejected: [], projects: [] };

test('the summary: working, waiting on manager, done', () => {
  const c = summarize(SESSIONS.filter((s) => s.parent_id));
  assert.deepEqual(c, { working: 2, waiting: 1, done: 2, failed: 0, stopped: 0 });
  assert.equal(summaryLine(c), '2 working · 1 waiting on manager · 2 done');
  assert.equal(summaryLine(summarize([])), 'No workers yet');
  assert.equal(stateOf({ state: 'working', waiting: 2 }), 'asking');
});

test('the list: workers never appear in the main list; the manager is a pinned card with its summary', () => {
  const items = mergeSessions(OV, {}, NOW);
  assert.deepEqual(items.map((i) => i.id), ['plain'], 'workers and the live manager are not ordinary rows');
  const html = listHtml(OV, {}, NOW, {}, { filter: 'all' });
  assert.match(html, /class="cteams"/);
  assert.match(html, /Ship the thing/);
  assert.match(html, /2 working · 1 waiting on manager · 2 done/);
  assert.match(html, /data-team-fold="m-1" aria-expanded="false">Show the team<s>5<\/s>/);
  assert.doesNotMatch(html, /Worker w-1/, 'folded by default');
  const open = listHtml(OV, {}, NOW, {}, { filter: 'all', teams: { 'm-1': true } });
  for (const id of ['w-1', 'w-2', 'w-3', 'w-4', 'w-5']) assert.match(open, new RegExp(`data-sid="${id}"`));
  assert.match(open, /Waiting on manager/);
  // The header verdict ignores workers: their running is the manager's business.
  const busy = { ...OV, sessions: SESSIONS.map((s) => (s.parent_id ? { ...s, status: 'running' } : s)) };
  assert.match(listHtml(busy, {}, NOW, {}, {}), /<b>Ready/);
  // The "Started in casa" filter does not hide teams.
  assert.match(listHtml(OV, {}, NOW, {}, { filter: 'casa' }), /Ship the thing/);
});

test('a rotated-away manager is history in the list; its successor is the pinned one', () => {
  const ov = { ...OV, sessions: [{ ...MGR, rotated_to: 'm-2' }, { ...MGR, id: 'm-2', root_id: 'm-2', title: 'Ship the thing (2)' }, w('w-1', { parent_id: 'm-2', root_id: 'm-2' })] };
  assert.deepEqual(teamsOf(ov.sessions).map((t) => [t.manager.id, t.members.length]), [['m-2', 1]]);
  assert.deepEqual(mergeSessions(ov, {}, NOW).map((i) => i.id), ['m-1']);
});

test('tree order nests sub-workers under their sub-manager', () => {
  const ms = [{ id: 'a', parent: 'r', created_at: 1 }, { id: 'b', parent: 'a', created_at: 2 }, { id: 'c', parent: 'r', created_at: 3 }, { id: 'orphan', parent: 'gone' }];
  assert.deepEqual(treeOrder('r', ms).map((x) => [x.m.id, x.d]), [['a', 1], ['b', 2], ['c', 1], ['orphan', 1]]);
});

const TEAM = {
  root: { id: 'm-1', title: 'Ship the thing', ask_deploy: true, ctx: 42_000, weighted: 30, model: 'opus', state: 'working' },
  members: [
    { id: 'w-1', parent: 'm-1', depth: 1, role: 'manager', title: 'Lead the API', state: 'working', waiting: 0, model: 'sonnet', model_reason: 'ordinary work', scope: ['api'], branch: 'casa/w-1-api', ctx: 120_000, cache: 'warm', weighted: 50, created_at: 1 },
    { id: 'w-2', parent: 'w-1', depth: 2, role: 'worker', title: 'Endpoint tests', state: 'asking', waiting: 1, model: 'haiku', model_reason: 'mechanical', scope: ['api/tests'], branch: 'casa/w-2-tests', ctx: 30_000, cache: 'cold', weighted: 20, created_at: 2, report: null },
    { id: 'w-3', parent: 'm-1', depth: 1, role: 'deploy', title: 'Deploy', state: 'done', waiting: 0, model: 'haiku', scope: [''], branch: null, ctx: null, cache: null, weighted: null, report: { status: 'done', summary: 'Deployed and verified' }, created_at: 3 },
  ],
  summary: { working: 1, waiting: 1, done: 1, stopped: 0, failed: 0 },
  totals: { weighted: 100, members: 3 },
};

test('the manager\'s team panel: tree, state, model and why, scope, branch, context, use, the deploy toggle, the total', () => {
  const html = teamPanelHtml(TEAM, { self: 'm-1', open: true, isManager: true, defaults: { runner: 'ct105', project: 'proj', manager_default: true, ask_deploy: false, models: { light: 'haiku', standard: 'sonnet', heavy: 'opus' } } });
  assert.match(html, /1 working · 1 waiting on manager · 1 done/);
  assert.match(html, /data-askdeploy checked/);
  assert.match(html, /A deploy waits for your OK/);
  assert.match(html, /data-sid="w-2" style="--d:1"/, 'the sub-worker is indented under its sub-manager');
  assert.match(html, /Sub-manager/);
  assert.match(html, /<span class="cmodel">haiku<\/span><span class="cscope">api\/tests<\/span><span class="cbranch">casa\/w-2-tests<\/span>/);
  assert.match(html, /120K context · warm · 50\.0 wu/);
  assert.match(teamPanelHtml({ ...TEAM, members: [{ ...TEAM.members[0], weighted: 0.004 }] }, { self: 'm-1', open: true }), /&lt;0\.01 wu/, 'small is not zero');
  assert.match(html, /30K context · cold/);
  assert.match(html, /no usage yet/);
  assert.match(html, /mechanical/);
  assert.match(html, /Deployed and verified/);
  assert.match(html, /everything/, 'a whole-tree scope says so');
  assert.match(html, /Team use <b>100 wu<\/b> · manager 30% · manager context 42K/);
  assert.match(html, /Defaults for proj/);
  assert.doesNotMatch(teamPanelHtml(TEAM, { self: 'm-1', open: false, isManager: true }), /cmems/, 'collapsed: the header only');
  assert.match(teamPanelHtml(TEAM, { self: 'm-1', open: false }), /class="cpanel shut"/);
});

test('a worker\'s view: the same tree without the toggle, its manager linked, Stop while it runs, no composer', () => {
  const html = teamPanelHtml(TEAM, { self: 'w-2', open: true, isManager: false });
  assert.doesNotMatch(html, /data-askdeploy/);
  assert.match(html, /class="cmem mgr"[^>]*data-sid="m-1"/);
  assert.match(html, /cmem asking self/);
  const s = { ...base, id: 'w-2', title: 'Endpoint tests', role: 'worker', parent_id: 'w-1', root_id: 'm-1', team_state: 'asking', team_wait: 1, model: 'haiku', model_reason: 'mechanical', scope: '["api/tests"]', branch: 'casa/w-2-tests', task: 'Write the endpoint tests' };
  const head = workerHeadHtml(s, TEAM);
  assert.match(head, /Worker for <a href="#claude\/w-1" data-sid="w-1">Lead the API<\/a>/);
  assert.match(head, /data-wstop/);
  assert.match(head, /Write the endpoint tests/);
  assert.doesNotMatch(workerHeadHtml({ ...s, team_state: 'done', team_wait: 0, report: '{"status":"done","summary":"All green","tests":"npm test: 12 pass"}' }, null), /data-wstop/, 'no Stop once settled');
  assert.match(workerHeadHtml({ ...s, team_state: 'done', team_wait: 0, report: '{"status":"done","summary":"All green","tests":"npm test: 12 pass"}' }, null), /All green[\s\S]*12 pass/);
  const sh = sessionHeadHtml({ ...s, status: 'running' }, OV, true);
  assert.doesNotMatch(sh, /data-ctl/, 'no mode or model controls on a worker');
  assert.doesNotMatch(sh, /data-rename/);
  const comp = composerHtml({ online: true, status: 'running', lock: WORKER_LOCK });
  assert.match(comp, /textarea[^>]*disabled/);
  assert.match(comp, /answer only to their manager/);
  assert.doesNotMatch(comp, /data-stop/, 'no interrupt for a worker either');
  const bar = workerBarHtml();
  assert.doesNotMatch(bar, /textarea|data-send|data-attach/, 'a worker\'s view has no input at all');
  assert.match(bar, /answer only to their manager/);
  // A manager keeps its controls.
  assert.match(sessionHeadHtml({ ...MGR, status: 'idle' }, OV, true), /data-ssheet/);
  assert.match(sessionSheetHtml({ s: { ...MGR, status: 'idle' }, ov: OV, online: true }), /data-ss-set="mode"/);
  assert.doesNotMatch(sessionHeadHtml({ ...MGR, parent_id: 'm', status: 'idle' }, OV, true), /data-ssheet/, 'a worker has no options sheet');
});

test('the transcript draws a worker\'s question, the manager\'s answer, and team state changes', () => {
  const html = logHtml([
    { seq: 1, ts: 0, e: { k: 'wask', qid: 'q', tool: 'AskUserQuestion', text: 'Which colour? (options: Red / Blue)' } },
    { seq: 2, ts: 0, e: { k: 'wanswer', qid: 'q', text: 'Blue', by: 'manager' } },
    { seq: 3, ts: 0, e: { k: 'wanswer', qid: 'q2', by: 'stopped' } },
    { seq: 4, ts: 0, e: { k: 'team', state: 'stopped', detail: 'over its usage budget' } },
    { seq: 5, ts: 0, e: { k: 'tool', id: 't', name: 'mcp__casa__start_worker', input: { task: 'Fix the login page\nmore', model: 'haiku' } } },
    { seq: 6, ts: 0, e: { k: 'note', text: 'Started worker abcd1234', link: 'w-9' } },
  ]);
  assert.match(html, /Asked its manager<\/b>Which colour\?/);
  assert.match(html, /Manager answered<\/b>Blue/);
  assert.match(html, /Stopped · over its usage budget/);
  assert.match(html, /<s>Fix the login page · haiku<\/s>/);
  assert.match(html, /<a href="#claude\/w-9" data-sid="w-9">Started worker abcd1234<\/a>/);
  assert.equal(teamEventHtml({ k: 'text' }), null);
  assert.equal(teamToolLine('mcp__casa__message_worker', { id: 'ab12', text: 'go' }), 'ab12: go');
});

test('new session: the Manager switch, its project default, and a project that already has one', () => {
  const r = OV.runners[0];
  assert.match(teamToggle(r, 'other', OV, {}), /name="manager">/, 'off by default');
  const ov2 = { ...OV, projects: [{ runner: 'ct105', project: 'other', manager_default: true }] };
  assert.match(teamToggle(r, 'other', ov2, {}), /name="manager" checked/);
  assert.match(teamToggle(r, 'other', ov2, { manager: false }), /name="manager">/, 'Devon\'s own choice wins over the default');
  assert.match(teamToggle(r, 'proj', OV, {}), /proj has a manager: <a href="#claude\/m-1"/);
  assert.equal(teamToggle({ ...r, features: [] }, 'other', OV, {}), '', 'an old runner offers no manager mode');
  assert.match(newHtml({ ...OV, projects: [] }, { project: 'other' }), /name="manager"/);
});

test('team markup escapes everything Claude or a runner wrote', () => {
  const evil = '"><img src=x onerror=alert(1)>';
  const t = { ...TEAM, root: { ...TEAM.root, title: evil }, members: TEAM.members.map((m) => ({ ...m, title: evil, model: evil, model_reason: evil, scope: [evil], branch: evil, report: { status: evil, summary: evil } })) };
  assert.doesNotMatch(teamPanelHtml(t, { self: 'x', open: true, isManager: true, defaults: { runner: evil, project: evil, models: { light: evil } } }), /<img src=x/);
  assert.doesNotMatch(teamCardHtml({ manager: { ...MGR, title: evil, project: evil }, members: [w(evil, { title: evil, scope: JSON.stringify([evil]) })] }, { open: true }), /<img src=x/);
  assert.doesNotMatch(workerHeadHtml({ ...w('x'), title: evil, task: evil, model_reason: evil, report: JSON.stringify({ status: evil, summary: evil }) }, t), /<img src=x/);
  assert.doesNotMatch(teamEventHtml({ k: 'wask', text: evil }), /<img src=x/);
  assert.doesNotMatch(defaultsHtml({ runner: evil, project: evil, models: { heavy: evil } }), /<img src=x/);
});

test('usage: workers by model, with the managers\' reasons', () => {
  const html = workersByModelHtml([
    { model: 'opus', workers: 2, weighted: 80, avg_weighted: 40, done: 1, failed: 1, reasons: ['hard design'] },
    { model: 'haiku', workers: 4, weighted: 8, avg_weighted: 2, done: 4, failed: 0, reasons: ['search', 'mechanical'] },
  ]);
  assert.match(html, /Workers by model/);
  assert.match(html, /<span>opus<\/span>[\s\S]*<b>40\.0<\/b><s>2 · 1 done · 1 failed<\/s>/);
  assert.match(html, /<b>haiku<\/b>: search · mechanical/);
  assert.match(workersByModelHtml([]), /No manager has started a worker/);
  assert.equal(workersByModelHtml(undefined), '');
});

test('manager card: project name as title, no chip, no seed prompt; needs-you first, else summary', () => {
  const seed = 'You are this project\'s manager. Read docs';
  const m = { ...MGR, title: 'proj' };
  const html = teamCardHtml({ manager: m, members: [w('w-1', { team_state: 'done' }), w('w-2', { team_state: 'stopped' })] }, {});
  assert.match(html, /<b class="cmgr-n">proj<\/b>/);
  assert.doesNotMatch(html, /cproj/);
  assert.doesNotMatch(html, new RegExp(seed.slice(0, 20)));
  assert.match(html, /1 done · 1 stopped/);
  assert.doesNotMatch(html, /cneed/);
  assert.equal(teamCardHtml({ manager: m, members: [] }, {}).includes('No workers yet'), true);
  const need = teamCardHtml({ manager: { ...m, pending: 1 }, members: [w('w-1')] }, {});
  assert.match(need, /class="cneed">Needs your answer/);
  assert.match(need, /class="cteam wait"/);
  assert.doesNotMatch(need, /csum/);
  assert.match(teamCardHtml({ manager: m, members: [] }, { suffix: '· 2' }), /proj<s>· 2<\/s>/);
});

test('two live managers on one project: the newer is numbered', () => {
  const ov = { ...OV, sessions: [MGR, { ...MGR, id: 'm-9', root_id: 'm-9', created_at: NOW - 1000 }] };
  const html = listHtml(ov, {}, NOW, {}, {});
  assert.match(html, /Ship the thing<s>· 2<\/s>/);
  assert.equal((html.match(/<s>· 2<\/s>/g) || []).length, 1);
});
