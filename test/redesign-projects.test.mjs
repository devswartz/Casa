/*
 * Redesign chunks 4, 5 and 8: project rows, account usage cards, the Machines
 * section, the team strip and the team page. Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityLine, crewBarHtml, currentCrew, hueOf, projectRowHtml, teamPageHtml, teamStripHtml, toneOf, workerLine } from '../web/assets/team-view.js';
import { accountUsageCardsHtml, newWorkersLine, runsOutLine, usageHtml } from '../web/assets/usage-view.js';
import { machinesSectionHtml } from '../web/assets/machines-view.js';

const NOW = Date.parse('2026-12-01T16:00:00Z');
const mgr = { id: 'm1', title: 'Notivelo', project: 'Notivelo', role: 'manager', status: 'running', pending: 0, runner: 'workpc', seen_at: NOW - 3_600_000 };   // pinned: the default 'since' is the real clock
const w = (id, state, o = {}) => ({ id, title: `W ${id}`, team_state: state, created_at: NOW - 100_000 + 1000 * Number(id.slice(1)), last_activity: NOW - 120_000, ...o });

test('hue: stable per name, in range, differs between projects', () => {
  assert.equal(hueOf('Notivelo'), hueOf('Notivelo'));
  assert.notEqual(hueOf('Notivelo'), hueOf('Home Assistant'));
  for (const n of ['', 'x', 'Petersen app', '🦊']) assert.ok(hueOf(n) >= 0 && hueOf(n) < 360);
});

test('project row: tile letter, name, one activity line, one crew segment per worker coloured by state', () => {
  const members = [w('w1', 'working'), w('w2', 'working'), w('w3', 'merged'), w('w4', 'done'), w('w5', 'failed'), w('w6', 'stopped')];
  const html = projectRowHtml({ manager: mgr, members }, { where: 'Work PC', now: NOW });
  assert.match(html, /data-sid="m1"/);
  assert.match(html, /class="ptile"[^>]*>N</);
  assert.match(html, new RegExp(`--h:${hueOf('Notivelo')}`));
  assert.match(html, /1 worker failed/, 'a failure outranks running workers');
  assert.match(html, /· Work PC/);
  assert.match(projectRowHtml({ manager: mgr, members: members.slice(0, 3) }), /W w1 and 1 more/);
  assert.equal((html.match(/<i class="(run|wait|ok|bad|idle)"/g) || []).length, 5, 'the stopped worker is not on the home row');
  assert.equal((html.match(/<i class="run"/g) || []).length, 2);
  assert.equal((html.match(/<i class="ok"/g) || []).length, 2);
  assert.equal((html.match(/<i class="bad"/g) || []).length, 1);
  assert.match(html, /2 working · 2 done · 1 failed"/);
});

test('activity line: a question beats everything, then a fault, then running workers, then ready', () => {
  assert.deepEqual(activityLine({ ...mgr, pending: 1 }, [w('w1', 'working')]), ['Needs your answer', 'wait']);
  assert.equal(activityLine({ ...mgr, pending: 2 }, [])[0], '2 need your answer');
  assert.equal(activityLine({ ...mgr, status: 'fault', pending: 0 }, [])[1], 'bad');
  assert.deepEqual(activityLine({ ...mgr, status: 'idle' }, [w('w1', 'asking')]), ['1 worker waiting on the manager', 'held']);
  assert.deepEqual(activityLine(mgr, [w('w1', 'working')], '', { notify: true }), ['Asked you to do something', 'wait']);
  assert.deepEqual(activityLine({ ...mgr, status: 'idle' }, [w('w1', 'done')]), ['Team finished: 1 worker done', 'ok']);
  assert.deepEqual(activityLine({ ...mgr, status: 'idle' }, []), ['Ready for you', '']);
  assert.deepEqual(activityLine({ ...mgr, activity: 'Drafting brief' }, []), ['Drafting brief', 'run']);
});

test('amber "Needs you" only when Devon must act: a worker asking its manager is neutral', () => {
  const idle = { ...mgr, status: 'idle' };
  const held = projectRowHtml({ manager: idle, members: [w('w1', 'asking'), w('w2', 'working', { team_wait: 1 })] }, { now: NOW, when: '2m' });
  assert.doesNotMatch(held, /Needs you|\bwait\b/);
  assert.match(held, /2 workers waiting on the manager/);
  assert.match(held, /<i class="held"/);
  for (const [m, o] of [[{ ...idle, pending: 1 }, {}], [idle, { notify: true }]]) {
    const html = projectRowHtml({ manager: m, members: [w('w1', 'asking')] }, { ...o, now: NOW });
    assert.match(html, /class="prow wait"/);
    assert.match(html, /Needs you/);
  }
});

test('project row: no workers draws no crew bar, and text is escaped', () => {
  const html = projectRowHtml({ manager: { ...mgr, title: '<img src=x onerror=1>', project: 'p' }, members: [] });
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /pcrew/);
  assert.equal(crewBarHtml([]), '');
  assert.match(crewBarHtml(Array.from({ length: 15 }, (_, i) => w(`w${i}`, 'working'))), /<em>\+7<\/em>/);
});

test('toneOf maps every state to one tone (lost: calm amber, its own group)', () => {
  const t = (s) => toneOf({ team_state: s });
  assert.deepEqual(['working', 'done', 'merged', 'failed', 'blocked', 'lost', 'stopped', 'rotated'].map(t), ['run', 'ok', 'ok', 'bad', 'bad', 'warn', 'idle', 'idle']);
  assert.equal(toneOf({ waiting: 1, state: 'working' }), 'held');
});

// ------------------------------------------------------------ team strip ---
const TEAM = { root: { ...mgr }, members: ['working', 'done', 'asking', 'stopped', 'working', 'merged'].map((s, i) => ({ ...w(`w${i + 1}`, s), state: s })) };

test('team strip: needs-you and working first, capped, "+N" opens the team page; empty without a team', () => {
  const html = teamStripHtml(TEAM, { self: 'm1' });
  assert.match(html, /class="tstrip"/);
  const chips = [...html.matchAll(/data-sid="(w\d)"/g)].map((x) => x[1]);
  assert.equal(chips.length, 2);
  assert.deepEqual(chips, ['w1', 'w5'], 'working first');
  assert.deepEqual([...teamStripHtml(TEAM, { self: 'm1', max: 4 }).matchAll(/data-sid="(w\d)"/g)].map((x) => x[1]), ['w1', 'w5', 'w3', 'w2'], 'then asking, then done');
  assert.match(html, /data-team-page="m1">\+4</);
  assert.doesNotMatch(html, />Manager</, 'the manager does not list itself');
  assert.equal(teamStripHtml({ root: mgr, members: [] }), '');
  assert.equal(teamStripHtml(null), '');
  const fromWorker = teamStripHtml(TEAM, { self: 'w1' });
  assert.match(fromWorker, /tchip mgr[^>]*data-sid="m1"|data-sid="m1"[^>]*>.*Manager/s);
  assert.match(fromWorker, /tchip run self/);
  assert.match(teamStripHtml({ root: mgr, members: [TEAM.members[0]] }), /data-team-page="m1">Team</);
});

test('team page: grouped Working / Done / Stopped with each worker\'s latest line', () => {
  const t = { ...TEAM, members: [
    { ...TEAM.members[0], report: null },
    { ...TEAM.members[1], report: { summary: 'Merged the Tuya fix.\nTests green.' } },
    { ...TEAM.members[2] },
    { ...TEAM.members[3], state: 'failed', team_state: 'failed' },
    { ...TEAM.members[4], latest: 'Reading the config' },
  ] };
  const html = teamPageHtml(t, { now: NOW });
  const order = [...html.matchAll(/<h3>(Working|Done|Stopped)</g)].map((x) => x[1]);
  assert.deepEqual(order, ['Working', 'Done', 'Stopped']);
  assert.match(html, /Merged the Tuya fix\./);
  assert.doesNotMatch(html, /Tests green/, 'first line only');
  assert.match(html, /Reading the config/);
  assert.match(html, /Active 2 min ago|Active 2m ago|Active/);
  assert.match(html, /Waiting for the manager to answer/);
  assert.match(html, /<span class="tw bad">Failed/);
  assert.match(html, /data-sid="w4"/);
  assert.match(html, /data-back/);
  assert.match(teamPageHtml({ root: mgr, members: [] }), /No workers yet/);
  assert.doesNotMatch(teamPageHtml({ root: mgr, members: [{ ...w('w1', 'working'), title: '<b onclick=1>' }] }), /<b onclick/);
  assert.equal(workerLine({ team_state: 'stopped' }, NOW), '');
});

// --------------------------------------------------------- account cards ---
const win = (util, f, resets = (NOW + 86_400_000) / 1000) => ({ util, resets, as_of: NOW - 60_000, forecast: f });
const OV = {
  account_stale_ms: 1_800_000,
  runners: [
    { id: 'ct105', machine: 'HomeLab', online: true, account: 'personal', worker_account: 'auto', accounts: [{ name: 'personal', default: true }, { name: 'work' }], projects: [{ name: 'home' }], features: ['accounts1'] },
    { id: 'workpc', machine: 'Work PC', online: true, account: 'work', accounts: [{ name: 'work', default: true }], projects: [] },
  ],
  accounts: [
    { name: 'personal', online: true, as_of: NOW - 60_000, problems: [], machines: [{ runner: 'ct105', machine: 'HomeLab', online: true, multi: true }],
      limits: { five_hour: win(0.05, { judged: true, early: 0, tone: 'neutral' }), seven_day: win(0.84, { judged: true, early: 1, early_ms: 3600_000, runout: NOW + 3600_000, tone: 'red' }) } },
    { name: 'work', online: true, as_of: NOW - 60_000, problems: [], machines: [{ runner: 'ct105', machine: 'HomeLab', online: true, multi: true }, { runner: 'workpc', machine: 'Work PC', online: true, multi: false }],
      limits: { five_hour: win(0.16, { judged: false }), seven_day: win(0.23, { judged: false }) } },
  ],
};

test('account cards: Personal and Work, both bars, a plain forecast, never a stale reading passed off as fresh', () => {
  const html = accountUsageCardsHtml(OV, NOW);
  assert.equal((html.match(/class="uhcard /g) || []).length, 2);
  assert.match(html, /<h4><i><\/i>Personal/);
  assert.match(html, /<h4><i><\/i>Work/);
  assert.match(html, /<b>84%<\/b>/);
  assert.match(html, /uhbar bad/, 'a red forecast makes that bar red');
  assert.match(html, /Runs out /);
  assert.doesNotMatch(html, /New sessions/);
  assert.match(html, /data-usage/);
  const stale = accountUsageCardsHtml({ ...OV, accounts: [{ ...OV.accounts[0], as_of: NOW - 3 * 3600_000 }] }, NOW);
  assert.match(stale, /<em class="uhage"[^>]*>3h<\/em>/);
  assert.match(stale, /class="uhcard on stale"/);
  // Machines live in the Usage heading now, not inside each card.
  assert.doesNotMatch(stale, /HomeLab|machines/);
  assert.doesNotMatch(stale, /Runs out/);
  const none = accountUsageCardsHtml({ ...OV, accounts: [{ ...OV.accounts[1], as_of: null, limits: { five_hour: null, seven_day: null } }] }, NOW);
  assert.match(none, /No reading yet/);
  assert.match(none, /<b>—<\/b>/);
  assert.doesNotMatch(none, />0%</);
  assert.equal(accountUsageCardsHtml({ accounts: [] }, NOW), '');
});

test('account cards: pinned sessions read "Pinned for new sessions"; a problem is stated', () => {
  const pinned = { ...OV, runners: [{ ...OV.runners[0], worker_account: 'work' }, OV.runners[1]] };
  assert.equal(newWorkersLine(OV.accounts[1], pinned.runners), 'Pinned for new sessions');
  assert.equal(newWorkersLine(OV.accounts[0], pinned.runners), '');
  assert.equal(runsOutLine(OV.accounts[1].limits.five_hour, NOW), '');
  const bad = accountUsageCardsHtml({ ...OV, accounts: [{ ...OV.accounts[0], problems: ['HomeLab: token expired'] }] }, NOW);
  assert.match(bad, /uhcard bad/);
  assert.match(bad, /Needs a look/);
});

// -------------------------------------------------------------- machines ---
test('machines section: per machine, plain words, no developer copy, a problem only when there is one', () => {
  const html = machinesSectionHtml({ ...OV, rejected: [] }, {}, NOW);
  assert.match(html, /<h2 class="msec">Machines<\/h2>/);
  assert.equal((html.match(/<section class="mcard /g) || []).length, 2);
  assert.match(html, /HomeLab/);
  assert.match(html, /data-wacct="auto"/, 'the Auto/Personal/Work control moved here');
  assert.match(html, /unused week must be used fastest before its own reset \(use it or lose it\)/);
  assert.doesNotMatch(html, /Last error|<dt>Problem/);
  assert.doesNotMatch(html, /Managers stay on|projected use/);
  const faulty = machinesSectionHtml({ ...OV, rejected: [], runners: [{ ...OV.runners[1], fault: { code: 'billing', detail: 'API key in env' } }] }, {}, NOW);
  assert.match(faulty, /mcard bad/);
  assert.match(faulty, /billing: API key in env/);
  assert.equal(machinesSectionHtml({ runners: [] }, {}, NOW), '');
  const many = machinesSectionHtml({ ...OV, rejected: [], runners: [{ ...OV.runners[1], projects: Array.from({ length: 11 }, (_, i) => ({ name: `p${i}` })) }] }, {}, NOW);
  assert.match(many, /\+3/);
});

test('usage page: no developer copy, faults stay visible, notes fold', () => {
  const d = {
    days: 7, tz: 'UTC', generated: NOW, scans: [], settings: {}, session_count: 0,
    problems: [{ level: 'error', text: 'HomeLab has never sent usage' }, { level: 'warn', text: '4 responses on model x have no relative weight' }],
    totals: { responses: 0, weighted: { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0 }, tokens: {} },
    efficiency: { cap: 150000, score: null, by_day: [] },
    accounts: [{ account: 'personal', machines: ['HomeLab'], online: true, five_hour: { util: 0.1 }, seven_day: { util: 0.2 }, weighted_today: 0, weighted_week: 0, weighted_last_hour: 0, efficiency: { score: null } }],
    sessions: [], projects: [], sources: [], models: [], tools: [], agent_types: [], heatmap: Array.from({ length: 7 }, () => Array(24).fill(0)),
  };
  const html = usageHtml(d, NOW);
  assert.doesNotMatch(html, /rate_limit_event/);
  assert.match(html, /<b>Missing data<\/b> HomeLab has never sent usage/);
  assert.match(html, /<details class="unotes"><summary>1 note<\/summary>/);
});

test('Usage heading: one dot per machine and online/total, compact', async () => {
  const { machinesDotsHtml } = await import('../web/assets/usage-view.js');
  const h = machinesDotsHtml([{ id: 'ct105', machine: 'HomeLab', online: true }, { id: 'workpc', machine: 'Work PC', online: false }]);
  assert.match(h, /<i class="on"><\/i><i class="off"><\/i><b>1\/2<\/b>/);
  assert.match(h, /HomeLab: online, Work PC: offline/);
  assert.equal(machinesDotsHtml([]), '');
});

test('home row: only the current crew, so a long-running project does not grow a bar of every worker it ever ran', () => {
  const T = Date.now();
  const old = (id, state) => ({ id, title: id, state, last_activity: T - 5 * 3600_000, created_at: T - 6 * 3600_000 });
  const fresh = (id, state) => ({ id, title: id, state, last_activity: T - 60_000, created_at: T - 120_000 });
  const members = [...Array.from({ length: 9 }, (_, i) => old(`s${i}`, 'stopped')), old('d0', 'done'), fresh('run', 'working'), fresh('new', 'done')];
  const seen = T - 3600_000; // Devon opened the project an hour ago
  assert.deepEqual(currentCrew(members, seen).map((m) => m.id), ['run', 'new'], 'running + finished since he looked');
  assert.equal(currentCrew(members, null).length, 12, 'no mark = everything (the team page)');
  const row = projectRowHtml({ manager: { id: 'm', project: 'Notivelo', title: 'Notivelo', status: 'idle', seen_at: seen }, members });
  assert.match(row, /aria-label="1 working · 1 done"/);
  assert.doesNotMatch(row, /stopped/);
  // Nothing current: no bar at all, and the row says it is ready rather than "9 stopped".
  const quiet = projectRowHtml({ manager: { id: 'm', project: 'Notivelo', title: 'Notivelo', status: 'idle', seen_at: seen }, members: members.filter((m) => m.last_activity < seen) });
  assert.doesNotMatch(quiet, /pcrew/);
  assert.match(quiet, /Ready for you/);
});

test('home crew: stopped and lost workers never show; live ones lead even past the cap', () => {
  const T = Date.now();
  const m = (id, state, ago = 60_000) => ({ id, title: id, state, last_activity: T - ago, created_at: T - 3600_000 + Number(id.replace(/\D/g, '') || 0) });
  const members = [...Array.from({ length: 12 }, (_, i) => m(`s${i}`, 'stopped')), m('l1', 'lost'), m('w1', 'working'), m('w2', 'working'), m('w3', 'working')];
  const seen = T - 6 * 3600_000;
  assert.deepEqual(currentCrew(members, seen).map((x) => x.id), ['w1', 'w2', 'w3'], 'the 12 recent stops are not news');
  const row = projectRowHtml({ manager: { id: 'm', project: 'Notivelo', title: 'Notivelo', status: 'running', seen_at: seen }, members });
  assert.match(row, /aria-label="3 working"/);
  assert.doesNotMatch(row, /stopped|\+\d/);
  // Past the cap, live work comes first: 10 done + 2 working shows the working ones in the first segments.
  const many = [...Array.from({ length: 10 }, (_, i) => m(`d${i}`, 'done')), m('w8', 'working'), m('w9', 'working')];
  const bar = crewBarHtml(many);
  assert.match(bar, /^<span class="pcrew"[^>]*><i class="run"[^>]*><\/i><i class="run"/);
});

test('stale workers: a reported "working" on a lost session or an offline runner is never "running"', async () => {
  const { stateOf, summarize, staleCrewLine, idleCrewLine } = await import('../web/assets/team-view.js');
  const m = { id: 'm1', title: 'Product Encyclopedia', project: 'PE', role: 'manager', status: 'idle', runner: 'workpc', seen_at: NOW - 3_600_000 };
  const lost = w('w1', 'working', { status: 'lost' });
  const merged = w('w2', 'merged', { status: 'lost' });   // finished work stays finished
  assert.equal(stateOf(lost), 'lost');
  assert.equal(stateOf(merged), 'merged');
  assert.equal(stateOf(w('w3', 'working', { status: 'running', runner_offline: true })), 'offline');
  assert.equal(stateOf(w('w4', 'working', { status: 'running' })), 'working');
  assert.equal(summarize([lost, merged]).working, 0);
  const row = projectRowHtml({ manager: m, members: [lost, merged] }, { machine: 'Work PC', now: NOW });
  assert.doesNotMatch(row, /running/);
  assert.match(row, /Idle · 1 worker lost \(needs resume\)/);
  const off = [w('w5', 'working', { status: 'running', runner_offline: true }), w('w6', 'working', { status: 'running', runner_offline: true })];
  const row2 = projectRowHtml({ manager: { ...m, runner_offline: true }, members: off }, { machine: 'Work PC', now: NOW });
  assert.match(row2, /Idle · Work PC offline, 2 workers stopped/);
  assert.doesNotMatch(row2, /workers running|Working/);
  assert.equal(idleCrewLine(m, off), null);
  assert.equal(staleCrewLine(m, [w('w4', 'working')]), null);
});

test('lost and offline workers read as calm "stopped", never failed or red; real failures still do', async () => {
  const { summarize, summaryLine, activityLine, currentCrew, STALE_CREW_MS, FAILED_CREW_MS } = await import('../web/assets/team-view.js');
  const m = { id: 'm1', title: 'PE', project: 'PE', role: 'manager', status: 'idle', runner: 'workpc', seen_at: NOW - 3_600_000 };
  const lost = [w('w1', 'working', { status: 'lost' }), w('w2', 'asking', { status: 'error' })];
  const c = summarize(lost);
  assert.equal(c.failed, 0);
  assert.equal(c.lost, 2);
  assert.equal(summaryLine(c), '2 lost (needs resume)');
  const off = [w('w3', 'working', { status: 'running', runner_offline: true })];
  assert.equal(summaryLine(summarize(off)), '1 stopped (runner offline)');
  const [line, tone] = activityLine(m, lost, 'Work PC');
  assert.equal(tone, 'warn');
  assert.doesNotMatch(line, /fail|fault/i);
  const row = projectRowHtml({ manager: m, members: lost }, { now: NOW });
  assert.doesNotMatch(row, /Fault|failed|prow bad/);
  assert.equal(activityLine(m, [w('w5', 'failed')])[1], 'bad', 'a reported failure is still red');
  // Ages out by itself: a lost worker is current for STALE_CREW_MS, a failed one for FAILED_CREW_MS.
  const old = (st, o) => w('w9', st, { last_activity: NOW - STALE_CREW_MS - 1000, ...o });
  assert.equal(currentCrew([old('working', { status: 'lost' })], NOW - 1e9, NOW).length, 0);
  assert.equal(currentCrew([w('w1', 'working', { status: 'lost' })], NOW - 1e9, NOW).length, 1);
  assert.equal(currentCrew([w('w8', 'failed', { last_activity: NOW - FAILED_CREW_MS - 1000 })], NOW - 1e9, NOW).length, 0);
  assert.equal(currentCrew([w('w8', 'failed')], NOW - 1e9, NOW).length, 1);
  // The runner coming back clears it at once.
  assert.equal(currentCrew([w('w3', 'working', { status: 'running' })], NOW - 1e9, NOW).length, 1);
  assert.equal(activityLine(m, [w('w3', 'working', { status: 'running' })])[1], 'run');
});

test('balanced router: the account cards say each account\'s pace for its week; the machine card the demand level (read-only)', async () => {
  const { machineCardHtml, demandWords } = await import('../web/assets/machines-view.js');
  const ov = { ...OV, accounts: OV.accounts.map((a, i) => ({ ...a, pace: { word: i ? 'ahead' : 'behind', pace: i ? 2.2 : 0.4 } })) };
  const html = accountUsageCardsHtml(ov, NOW);
  assert.match(html, /<p class="uhl">Behind its week · 0\.4<\/p>/);
  assert.match(html, /<p class="uhl">Ahead of its week · 2\.2<\/p>/);
  // Devon later asked for the factor beside the words (same number, one decimal).
  assert.doesNotMatch(accountUsageCardsHtml(OV, NOW), /Behind its week|Ahead of its week|On pace for its week/, 'no pace from an older runner');
  const r = { ...OV.runners[0], accounts: [{ name: 'work' }, { name: 'personal' }], worker_account: 'auto',
    routing: { level: 'heavy', accounts: [{ name: 'work', pace: 2.2, word: 'ahead', busy: 3 }, { name: 'personal', pace: 1.02, word: 'on pace', busy: 2 }] } };
  assert.equal(demandWords(r), 'Demand now: heavy · Work ahead of its week · Personal on pace for its week');
  assert.match(machineCardHtml(r, { runners: [r] }, {}, NOW), /<p class="mdemand">Demand now: heavy/);
  assert.equal(demandWords({ ...r, routing: null }), '');
  assert.doesNotMatch(machineCardHtml({ ...r, routing: null }, { runners: [r] }, {}, NOW), /mdemand/);
});
